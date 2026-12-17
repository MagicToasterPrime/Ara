import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getCurrentUser } from "@/lib/auth";
import { extractDocumentContentFromDisk } from "@/lib/document-extractor";
import {
  ensureDocumentStatusSchema,
  setDocumentProcessingStatus,
} from "@/lib/document-status";
import { isTextExtractableFile } from "@/lib/file-types";
import { checkOllamaHealth, indexDocumentPages } from "@/lib/ollama";
import { resolveDocumentFilePath } from "@/lib/storage";

export const dynamic = "force-dynamic";

export async function POST() {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Non authentifié" }, { status: 401 });
  }
  if (user.globalRole !== "YEAR_ADMIN") {
    return NextResponse.json(
      { error: "Réservé au Responsable d'Année" },
      { status: 403 }
    );
  }

  const health = await checkOllamaHealth();
  if (!health.online) {
    return NextResponse.json(
      {
        error: "OLLAMA_OFFLINE",
        message: `Serveur Ollama hors-ligne (${health.host.replace(/^https?:\/\//, "")})`,
      },
      { status: 503 }
    );
  }

  await ensureDocumentStatusSchema();

  const documents = await prisma.document.findMany({
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      title: true,
      fileName: true,
      mimeType: true,
      localPath: true,
    },
  });

  let indexedCount = 0;
  let failedCount = 0;

  // Strictly sequential processing (concurrency = 1)
  for (const doc of documents) {
    try {
      if (!isTextExtractableFile(doc.fileName, doc.mimeType)) {
        await setDocumentProcessingStatus(doc.id, "MEDIA", null);
        continue;
      }

      const resolvedPath = resolveDocumentFilePath(doc.localPath);
      const extracted = await extractDocumentContentFromDisk(
        resolvedPath,
        doc.fileName,
        doc.mimeType
      );

      if (extracted.fatalError) {
        console.error(
          `[Reindex] Document "${doc.title}" (${doc.id}) ignoré : ${extracted.fatalError}.`
        );
        await prisma.document.update({
          where: { id: doc.id },
          data: {
            isIndexed: false,
            ...(extracted.pageCount > 0 ? { pageCount: extracted.pageCount } : {}),
          },
        });
        await setDocumentProcessingStatus(doc.id, "ERROR", extracted.fatalError);
        failedCount += 1;
        continue;
      }

      if (!extracted.hasExtractableText) {
        await prisma.document.update({
          where: { id: doc.id },
          data: {
            isIndexed: false,
            ...(extracted.pageCount > 0 ? { pageCount: extracted.pageCount } : {}),
          },
        });
        await setDocumentProcessingStatus(
          doc.id,
          "MEDIA",
          "Lecture seule (sans texte extractible)"
        );
        continue;
      }

      await prisma.document.update({
        where: { id: doc.id },
        data: { pageCount: extracted.pageCount },
      });

      const result = await indexDocumentPages(doc.id, extracted.pages);
      if (result.indexed) {
        indexedCount += 1;
      } else {
        failedCount += 1;
      }
    } catch (err) {
      console.error(`[Reindex] Failed for doc ${doc.id}:`, err);
      failedCount += 1;
    }
  }

  return NextResponse.json({
    totalCount: documents.length,
    indexedCount,
    failedCount,
    ollamaOnline: true,
  });
}
