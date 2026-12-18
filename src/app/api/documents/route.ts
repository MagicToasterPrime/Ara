import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { canManageUE, getCurrentUser } from "@/lib/auth";
import { extractDocumentContentFromDisk } from "@/lib/document-extractor";
import {
  ensureDocumentStatusSchema,
  setDocumentProcessingStatus,
  type DocumentProcessingStatus,
} from "@/lib/document-status";
import {
  cleanTitleFromFileName,
  inferMimeType,
  isBlockedExecutable,
} from "@/lib/file-types";
import { storeDocumentChunksUnindexed } from "@/lib/ollama";
import {
  ensureUploadDir,
  invalidateStorageStatsCache,
  sanitizeFileName,
} from "@/lib/storage";
import { runNightlyOffPeakStudyGeneration } from "@/lib/studio";
import { getSystemSettings } from "@/lib/system-settings";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const MAX_FORM_UPLOAD_BYTES = 500 * 1024 * 1024; // 500 Mo
const MAX_SINGLE_FILE_BYTES = 2 * 1024 * 1024 * 1024; // 2 Go

interface PerFileUploadResult {
  index: number;
  fileName: string;
  fileSize: number;
  ok: boolean;
  status: "queued" | "ready" | "error";
  processingStatus?: DocumentProcessingStatus;
  error?: string;
  document?: Record<string, unknown>;
  indexing?: {
    indexed: boolean;
    chunkCount: number;
    scheduledNightly: boolean;
  };
  scheduledNightly?: boolean;
}

async function ingestStoredFile(params: {
  index: number;
  absolutePath: string;
  rawFileName: string;
  sanitizedFileName: string;
  customTitle?: string;
  clientMimeType?: string;
  byteLength: number;
  chapterId: string;
  authorId: string;
  category: "OFFICIAL_COURSE" | "STUDENT_NOTE";
}): Promise<PerFileUploadResult> {
  const {
    index,
    absolutePath,
    rawFileName,
    sanitizedFileName,
    customTitle,
    clientMimeType,
    byteLength,
    chapterId,
    authorId,
    category,
  } = params;

  if (byteLength <= 0) {
    await fsp.unlink(absolutePath).catch(() => null);
    return {
      index,
      fileName: rawFileName,
      fileSize: 0,
      ok: false,
      status: "error",
      error: "Fichier vide (0 octet).",
    };
  }

  if (isBlockedExecutable(rawFileName)) {
    await fsp.unlink(absolutePath).catch(() => null);
    return {
      index,
      fileName: rawFileName,
      fileSize: byteLength,
      ok: false,
      status: "error",
      error: "Format exécutable refusé par sécurité.",
    };
  }

  const resolvedMime = inferMimeType(sanitizedFileName, clientMimeType);
  // Skip slow OCR during the HTTP upload so large/scanned PDFs return immediately;
  // scanned PDFs are queued as PENDING and OCR'd asynchronously by the background indexer.
  const extracted = await extractDocumentContentFromDisk(
    absolutePath,
    sanitizedFileName,
    resolvedMime,
    { skipOcr: true }
  );

  if (extracted.fatalError) {
    await fsp.unlink(absolutePath).catch(() => null);
    return {
      index,
      fileName: rawFileName,
      fileSize: byteLength,
      ok: false,
      status: "error",
      error: extracted.fatalError,
    };
  }

  const relativePath = path.relative(process.cwd(), absolutePath);
  const docTitle =
    (customTitle && customTitle.trim()) ||
    cleanTitleFromFileName(rawFileName) ||
    sanitizedFileName;

  const doc = await prisma.document.create({
    data: {
      chapterId,
      authorId,
      title: docTitle,
      fileName: sanitizedFileName,
      localPath: relativePath,
      mimeType: resolvedMime,
      fileSize: byteLength,
      category,
      isPinned: false,
      isIndexed: false,
      pageCount: Math.max(1, extracted.pageCount),
    },
    include: {
      author: {
        select: { id: true, name: true, email: true, globalRole: true },
      },
    },
  });

  invalidateStorageStatsCache();

  if (extracted.isTextExtractable && extracted.hasExtractableText) {
    const stored = await storeDocumentChunksUnindexed(doc.id, extracted.pages);
    if (stored.hasUsableText && stored.chunkCount > 0) {
      return {
        index,
        fileName: rawFileName,
        fileSize: byteLength,
        ok: true,
        status: "queued",
        processingStatus: "PENDING",
        document: {
          ...doc,
          processingStatus: "PENDING" as DocumentProcessingStatus,
          processingError: null,
          upvoteCount: 0,
          hasUpvoted: false,
        },
        indexing: {
          indexed: false,
          chunkCount: stored.chunkCount,
          scheduledNightly: true,
        },
        scheduledNightly: true,
      };
    }
  }

  // Scanned PDF without text layer: enqueue for async background OCR + indexing
  if (extracted.needsOcr) {
    const ocrNote = "PDF scanné — OCR automatique en file d'attente";
    await setDocumentProcessingStatus(doc.id, "PENDING", ocrNote);
    return {
      index,
      fileName: rawFileName,
      fileSize: byteLength,
      ok: true,
      status: "queued",
      processingStatus: "PENDING",
      document: {
        ...doc,
        processingStatus: "PENDING" as DocumentProcessingStatus,
        processingError: ocrNote,
        upvoteCount: 0,
        hasUpvoted: false,
      },
      indexing: {
        indexed: false,
        chunkCount: 0,
        scheduledNightly: true,
      },
      scheduledNightly: true,
    };
  }

  // Non-text media (video, audio, image, legacy Office) or unreadable document:
  // Stored cleanly with status MEDIA so it stays viewable online and never clogs the AI queue.
  const mediaNote = extracted.isTextExtractable
    ? "Lecture seule (sans texte extractible)"
    : null;
  await setDocumentProcessingStatus(doc.id, "MEDIA", mediaNote);

  return {
    index,
    fileName: rawFileName,
    fileSize: byteLength,
    ok: true,
    status: "ready",
    processingStatus: "MEDIA",
    document: {
      ...doc,
      processingStatus: "MEDIA" as DocumentProcessingStatus,
      processingError: mediaNote,
      upvoteCount: 0,
      hasUpvoted: false,
    },
    indexing: {
      indexed: false,
      chunkCount: 0,
      scheduledNightly: false,
    },
    scheduledNightly: false,
  };
}

async function streamWebBodyToFile(
  body: ReadableStream<Uint8Array>,
  targetPath: string,
  maxBytes: number
): Promise<number> {
  const reader = body.getReader();
  const ws = fs.createWriteStream(targetPath);
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        throw new Error("LIMIT_EXCEEDED");
      }

      if (!ws.write(value)) {
        await new Promise<void>((resolve, reject) => {
          ws.once("drain", resolve);
          ws.once("error", reject);
        });
      }
    }

    await new Promise<void>((resolve, reject) => {
      ws.end(() => resolve());
      ws.once("error", reject);
    });

    return totalBytes;
  } catch (err) {
    ws.destroy();
    await fsp.unlink(targetPath).catch(() => null);
    throw err;
  }
}

export async function GET() {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Non authentifié" }, { status: 401 });
  }

  const documents = await prisma.document.findMany({
    orderBy: { createdAt: "desc" },
    take: 100,
    select: {
      id: true,
      title: true,
      fileName: true,
      mimeType: true,
      category: true,
      isPinned: true,
      isIndexed: true,
      pageCount: true,
      chapter: {
        select: {
          id: true,
          title: true,
          ue: {
            select: {
              id: true,
              code: true,
              title: true,
            },
          },
        },
      },
    },
  });

  return NextResponse.json({ documents });
}

function safeDecodeHeaderValue(raw: string | null, fallback = ""): string {
  if (!raw) return fallback;
  try {
    return decodeURIComponent(raw).trim();
  } catch {
    return raw.trim();
  }
}

export async function POST(req: Request) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Non authentifié" }, { status: 401 });
  }

  try {
    await ensureDocumentStatusSchema();

    // Mode 1: Direct binary stream upload (zero RAM buffering, supports up to 2 GB per file)
    if (req.headers.get("x-upload-mode") === "stream") {
      const chapterId = (req.headers.get("x-chapter-id") || "").trim();
      const rawFileName = safeDecodeHeaderValue(
        req.headers.get("x-file-name"),
        "fichier"
      );
      const customTitle = safeDecodeHeaderValue(
        req.headers.get("x-file-title"),
        ""
      );
      const categoryRaw = (req.headers.get("x-category") || "STUDENT_NOTE").trim();
      const clientMimeType = (req.headers.get("x-mime-type") || "").trim();
      const skipWorker = req.headers.get("x-skip-worker") === "1";

      if (!chapterId || !rawFileName || !req.body) {
        return NextResponse.json(
          { error: "Paramètres d'upload manquants." },
          { status: 400 }
        );
      }

      if (isBlockedExecutable(rawFileName)) {
        return NextResponse.json(
          { error: "Format exécutable refusé par sécurité." },
          { status: 400 }
        );
      }

      const category =
        categoryRaw === "OFFICIAL_COURSE" ? "OFFICIAL_COURSE" : "STUDENT_NOTE";

      const chapter = await prisma.chapter.findUnique({
        where: { id: chapterId },
        select: { id: true, ueId: true },
      });

      if (!chapter) {
        return NextResponse.json(
          { error: "Dossier introuvable." },
          { status: 404 }
        );
      }

      if (category === "OFFICIAL_COURSE") {
        const allowed = await canManageUE(
          user.id,
          user.globalRole,
          chapter.ueId
        );
        if (!allowed) {
          return NextResponse.json(
            {
              error:
                "Réservé aux responsables d'UE ou d'année pour les cours officiels.",
            },
            { status: 403 }
          );
        }
      }

      const uploadDir = await ensureUploadDir();
      const sanitized = sanitizeFileName(rawFileName);
      const absoluteTarget = path.join(
        uploadDir,
        `${crypto.randomUUID()}_${sanitized}`
      );

      let byteLength = 0;
      try {
        byteLength = await streamWebBodyToFile(
          req.body,
          absoluteTarget,
          MAX_SINGLE_FILE_BYTES
        );
      } catch (err) {
        if (err instanceof Error && err.message === "LIMIT_EXCEEDED") {
          return NextResponse.json(
            { error: "Fichier trop volumineux (max 2 Go)." },
            { status: 413 }
          );
        }
        throw err;
      }

      const result = await ingestStoredFile({
        index: 0,
        absolutePath: absoluteTarget,
        rawFileName,
        sanitizedFileName: sanitized,
        customTitle,
        clientMimeType,
        byteLength,
        chapterId: chapter.id,
        authorId: user.id,
        category,
      });

      if (!result.ok) {
        return NextResponse.json(
          { error: result.error || "Erreur lors de l'import." },
          { status: 400 }
        );
      }

      const settings = await getSystemSettings();
      if (settings.continuousGeneration24h && !skipWorker && result.status === "queued") {
        void runNightlyOffPeakStudyGeneration({ mode: "CONTINUOUS_24H" }).catch(
          () => null
        );
      }

      return NextResponse.json(
        {
          document: result.document,
          indexing: result.indexing,
          scheduledNightly:
            Boolean(result.scheduledNightly) && !settings.continuousGeneration24h,
          continuousGeneration24h: settings.continuousGeneration24h,
          results: [result],
          summary: { total: 1, succeeded: 1, failed: 0 },
        },
        { status: 201 }
      );
    }

    // Mode 2: Standard FormData (backward compatible, supports all formats)
    const formData = await req.formData();
    const chapterId = String(formData.get("chapterId") || "").trim();
    const titleInput = String(formData.get("title") || "").trim();
    const categoryRaw = String(formData.get("category") || "STUDENT_NOTE").trim();

    const rawEntries = [
      ...formData.getAll("files"),
      ...formData.getAll("files[]"),
      ...formData.getAll("file"),
    ];
    const files = rawEntries.filter(
      (entry): entry is File => entry instanceof File
    );

    if (!chapterId || files.length === 0) {
      return NextResponse.json(
        { error: "Dossier et au moins un fichier requis." },
        { status: 400 }
      );
    }

    const totalBatchBytes = files.reduce((sum, f) => sum + (f.size || 0), 0);
    if (totalBatchBytes > MAX_FORM_UPLOAD_BYTES) {
      return NextResponse.json(
        {
          error:
            "Lot supérieur à 500 Mo. Utilisez le sélecteur de dossier / upload streamé.",
        },
        { status: 413 }
      );
    }

    const category =
      categoryRaw === "OFFICIAL_COURSE" ? "OFFICIAL_COURSE" : "STUDENT_NOTE";

    const chapter = await prisma.chapter.findUnique({
      where: { id: chapterId },
      select: { id: true, ueId: true },
    });

    if (!chapter) {
      return NextResponse.json(
        { error: "Chapitre introuvable." },
        { status: 404 }
      );
    }

    if (category === "OFFICIAL_COURSE") {
      const allowed = await canManageUE(
        user.id,
        user.globalRole,
        chapter.ueId
      );
      if (!allowed) {
        return NextResponse.json(
          {
            error:
              "Seuls les responsables d'UE ou d'année peuvent publier un cours officiel.",
          },
          { status: 403 }
        );
      }
    }

    const customTitlesRaw = formData.getAll("titles").map((t) => String(t).trim());
    const uploadDir = await ensureUploadDir();
    const results: PerFileUploadResult[] = [];

    for (let idx = 0; idx < files.length; idx += 1) {
      const file = files[idx];
      const rawName = file.name || `fichier_${idx + 1}`;
      const sanitized = sanitizeFileName(rawName);
      let writtenAbsolutePath: string | null = null;

      try {
        if (isBlockedExecutable(rawName)) {
          results.push({
            index: idx,
            fileName: rawName,
            fileSize: file.size || 0,
            ok: false,
            status: "error",
            error: "Format exécutable refusé par sécurité.",
          });
          continue;
        }

        const storedName = `${crypto.randomUUID()}_${sanitized}`;
        const absoluteTarget = path.join(uploadDir, storedName);
        await streamWebBodyToFile(
          file.stream() as unknown as ReadableStream<Uint8Array>,
          absoluteTarget,
          MAX_SINGLE_FILE_BYTES
        );
        writtenAbsolutePath = absoluteTarget;
        const stat = await fsp.stat(absoluteTarget);

        const perFileTitle =
          customTitlesRaw[idx] || (files.length === 1 ? titleInput : "");

        const resItem = await ingestStoredFile({
          index: idx,
          absolutePath: absoluteTarget,
          rawFileName: rawName,
          sanitizedFileName: sanitized,
          customTitle: perFileTitle,
          clientMimeType: file.type,
          byteLength: stat.size,
          chapterId: chapter.id,
          authorId: user.id,
          category,
        });
        results.push(resItem);
      } catch (fileErr) {
        console.error(`[Documents POST] Erreur sur "${rawName}":`, fileErr);
        if (writtenAbsolutePath) {
          await fsp.unlink(writtenAbsolutePath).catch(() => null);
        }
        results.push({
          index: idx,
          fileName: rawName,
          fileSize: file.size || 0,
          ok: false,
          status: "error",
          error: "Erreur lors de l'enregistrement du fichier.",
        });
      }
    }

    const succeededResults = results.filter((r) => r.ok);
    const failedResults = results.filter((r) => !r.ok);
    const firstSucceeded = succeededResults[0];

    const summary = {
      total: results.length,
      succeeded: succeededResults.length,
      failed: failedResults.length,
    };

    if (succeededResults.length === 0) {
      const singleErr =
        failedResults.length === 1
          ? failedResults[0].error
          : "Aucun fichier valide n'a pu être importé.";
      return NextResponse.json(
        {
          error: singleErr,
          documents: [],
          results,
          summary,
        },
        { status: 400 }
      );
    }

    const settings = await getSystemSettings();
    const anyQueued = succeededResults.some((r) => r.status === "queued");
    if (settings.continuousGeneration24h && anyQueued) {
      void runNightlyOffPeakStudyGeneration({ mode: "CONTINUOUS_24H" }).catch(
        (err) => {
          console.warn("[Documents POST] 24/24 auto-trigger warning:", err);
        }
      );
    }

    const httpStatus = failedResults.length > 0 ? 207 : 201;

    return NextResponse.json(
      {
        document: firstSucceeded.document,
        indexing: firstSucceeded.indexing,
        scheduledNightly:
          Boolean(firstSucceeded.scheduledNightly) &&
          !settings.continuousGeneration24h,
        continuousGeneration24h: settings.continuousGeneration24h,
        documents: succeededResults
          .map((r) => r.document)
          .filter(Boolean),
        results,
        summary,
      },
      { status: httpStatus }
    );
  } catch (error) {
    console.error("[Documents POST] Error:", error);
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? String((error as { code?: unknown }).code || "")
        : "";
    let message = "Erreur lors de l'envoi des fichiers.";
    if (code === "ENOENT") {
      message = "Répertoire de stockage introuvable sur le serveur (ENOENT).";
    } else if (code === "EACCES" || code === "EPERM") {
      message = "Permissions insuffisantes sur storage/uploads (EACCES).";
    } else if (code === "ENOSPC") {
      message = "Espace disque serveur saturé (ENOSPC).";
    } else if (code === "P2003") {
      message = "Dossier cible introuvable en base de données.";
    }
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
