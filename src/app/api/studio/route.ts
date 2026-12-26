import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { canManageUE, getCurrentUser } from "@/lib/auth";
import {
  extractCourseImagesForDocuments,
  saveClientRenderedPageImage,
  type ExtractedCourseImage,
} from "@/lib/course-images";
import { setDocumentProcessingStatus } from "@/lib/document-status";
import {
  ensureStudioSchema,
  findValidPublicArtifactId,
  gatherStudioSourceChunks,
  generateStudioArtifact,
  hasExistingPublicArtifact,
  hasUsableChunksText,
  invalidateStudioArtifactCache,
  isStalePublicArtifact,
  type PageImageInput,
  type StudioArtifactKind,
} from "@/lib/studio";
import { runWithUserGeminiKey } from "@/lib/gemini-free";
import { synthesizeImageFallbackChunks } from "@/lib/visual-quiz-generator";
import {
  getSystemSettings,
  hydrateAdminGeminiKeys,
} from "@/lib/system-settings";

export async function GET(req: Request) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Non authentifié" }, { status: 401 });
  }

  await ensureStudioSchema();

  const { searchParams } = new URL(req.url);
  const ueId = searchParams.get("ueId");
  const documentId = searchParams.get("documentId");

  const [rawArtifacts, publicRows, settings, canEditPublic] = await Promise.all([
    prisma.studyArtifact.findMany({
      where: {
        ...(ueId ? { ueId } : {}),
        ...(documentId ? { documentId } : {}),
        OR: [{ userId: user.id }, { isPublic: true }],
      },
      orderBy: { createdAt: "desc" },
      take: 60,
      include: {
        user: { select: { id: true, name: true } },
        ue: { select: { id: true, code: true, title: true } },
      },
    }),
    prisma.studyArtifact.findMany({
      where: {
        ...(ueId ? { ueId } : {}),
        ...(documentId ? { documentId } : {}),
        documentId: { not: null },
        isPublic: true,
      },
      select: {
        documentId: true,
        kind: true,
        contentJson: true,
      },
    }),
    getSystemSettings(),
    ueId
      ? canManageUE(user.id, user.globalRole, ueId)
      : Promise.resolve(user.globalRole === "YEAR_ADMIN"),
  ]);

  const artifacts = rawArtifacts.filter(
    (a) => !(a.isPublic && isStalePublicArtifact(a.kind, a.contentJson))
  );

  const publicCoverage = publicRows
    .filter(
      (r): r is { documentId: string; kind: string; contentJson: string } =>
        Boolean(r.documentId) && !isStalePublicArtifact(r.kind, r.contentJson)
    )
    .map((r) => ({ documentId: r.documentId, kind: r.kind }));

  return NextResponse.json({
    artifacts,
    publicCoverage,
    userAiAndSpixEnabled: settings.userAiAndSpixEnabled,
    canEditPublic,
  });
}

interface StudioPostBody {
  kind?: StudioArtifactKind;
  ueId?: string;
  documentIds?: string[];
  pageNumber?: number;
  title?: string;
  prompt?: string;
  visualMode?: "AUTO" | "VISUAL_PRIORITY";
  isPublic?: boolean;
  replaceArtifactId?: string;
  pageImagesBase64?: PageImageInput[];
  streamProgress?: boolean;
}

async function executeStudioGeneration(params: {
  user: NonNullable<Awaited<ReturnType<typeof getCurrentUser>>>;
  body: StudioPostBody;
  onProgress?: (percent: number, label: string) => void;
}): Promise<
  | {
      ok: true;
      status: number;
      artifact: unknown;
      autoPublishedFirst: boolean;
      usedAi: boolean;
      replaced: boolean;
    }
  | {
      ok: false;
      status: number;
      error: string;
      code?: string;
    }
> {
  const { user, body, onProgress } = params;
  const replaceArtifactId = body.replaceArtifactId?.trim() || "";
  const existingToReplace = replaceArtifactId
    ? await prisma.studyArtifact.findUnique({
        where: { id: replaceArtifactId },
      })
    : null;

  if (replaceArtifactId) {
    if (!existingToReplace) {
      return {
        ok: false,
        status: 404,
        error: "Production à regénérer introuvable.",
      };
    }
    const canManageReplaceUe = existingToReplace.ueId
      ? await canManageUE(user.id, user.globalRole, existingToReplace.ueId)
      : false;
    if (existingToReplace.userId !== user.id && !canManageReplaceUe) {
      return { ok: false, status: 403, error: "Accès refusé." };
    }
  }

  const validKinds: StudioArtifactKind[] = [
    "SVG_DIAGRAM",
    "FLASHCARDS",
    "QUIZ",
    "SUMMARY",
  ];
  const requestedKind = existingToReplace
    ? (existingToReplace.kind as StudioArtifactKind)
    : body.kind;
  const kind = validKinds.includes(requestedKind as StudioArtifactKind)
    ? (requestedKind as StudioArtifactKind)
    : "SUMMARY";

  const effectiveDocIds =
    Array.isArray(body.documentIds) && body.documentIds.length > 0
      ? body.documentIds
      : existingToReplace?.documentId
      ? [existingToReplace.documentId]
      : undefined;

  const effectiveUeId = body.ueId || existingToReplace?.ueId || undefined;
  const effectivePrompt =
    body.prompt !== undefined
      ? body.prompt
      : existingToReplace?.prompt || undefined;

  let primaryDocId: string | null =
    effectiveDocIds && effectiveDocIds.length > 0 ? effectiveDocIds[0] : null;

  let alreadyHasPublic = false;
  if (effectiveDocIds && effectiveDocIds.length > 0 && !existingToReplace) {
    let uncoveredDocId: string | null = null;
    for (const docId of effectiveDocIds) {
      const hasPub = await hasExistingPublicArtifact(docId, kind);
      if (!hasPub) {
        uncoveredDocId = docId;
        break;
      }
    }
    if (uncoveredDocId) {
      primaryDocId = uncoveredDocId;
      alreadyHasPublic = false;
    } else {
      primaryDocId = effectiveDocIds[0];
      alreadyHasPublic = true;
    }
  }

  onProgress?.(5, "Extraction et préparation des pages et images du cours...");

  const [chunks, dbDocsForImages] = await Promise.all([
    gatherStudioSourceChunks({
      ueId: effectiveUeId,
      documentIds: effectiveDocIds,
      pageNumber: body.pageNumber,
      prompt: effectivePrompt,
      fullDocument: true,
    }),
    effectiveDocIds || effectiveUeId
      ? prisma.document.findMany({
          where:
            effectiveDocIds && effectiveDocIds.length > 0
              ? { id: { in: effectiveDocIds } }
              : { chapter: { ueId: effectiveUeId } },
          orderBy: { createdAt: "asc" },
          take: 15,
          select: {
            id: true,
            title: true,
            fileName: true,
            mimeType: true,
            localPath: true,
            chapter: {
              select: {
                title: true,
                ue: { select: { id: true, code: true, title: true } },
              },
            },
          },
        })
      : Promise.resolve([]),
  ]);

  const courseImages: ExtractedCourseImage[] =
    dbDocsForImages.length > 0
      ? await extractCourseImagesForDocuments(
          dbDocsForImages.map((d) => ({
            id: d.id,
            title: d.title,
            fileName: d.fileName,
            mimeType: d.mimeType,
            localPath: d.localPath,
            chapterTitle: d.chapter.title,
            ueId: d.chapter.ue.id,
            ueCode: d.chapter.ue.code,
            ueTitle: d.chapter.ue.title,
          }))
        )
      : [];

  if (
    Array.isArray(body.pageImagesBase64) &&
    body.pageImagesBase64.length > 0 &&
    dbDocsForImages.length > 0
  ) {
    for (const pImg of body.pageImagesBase64.slice(0, 8)) {
      const targetDoc =
        dbDocsForImages.find((d) => d.id === pImg.documentId) ||
        dbDocsForImages[0];
      if (!targetDoc) continue;
      const existingIdx = courseImages.findIndex(
        (ci) =>
          ci.documentId === targetDoc.id && ci.pageNumber === pImg.pageNumber
      );
      if (existingIdx >= 0) {
        if (
          pImg.pdfTextBoxes &&
          pImg.pdfTextBoxes.length >= 2 &&
          !courseImages[existingIdx].overlayBoxes
        ) {
          courseImages[existingIdx] = {
            ...courseImages[existingIdx],
            overlayBoxes: pImg.pdfTextBoxes,
          };
        }
        continue;
      }
      const pageChunkText = chunks
        .filter(
          (c) =>
            c.documentId === targetDoc.id && c.pageNumber === pImg.pageNumber
        )
        .map((c) => c.content)
        .join("\n");
      const saved = await saveClientRenderedPageImage(
        {
          id: targetDoc.id,
          title: targetDoc.title,
          fileName: targetDoc.fileName,
          mimeType: targetDoc.mimeType,
          localPath: targetDoc.localPath,
          chapterTitle: targetDoc.chapter.title,
          ueId: targetDoc.chapter.ue.id,
          ueCode: targetDoc.chapter.ue.code,
          ueTitle: targetDoc.chapter.ue.title,
        },
        {
          pageNumber: pImg.pageNumber,
          base64: pImg.base64,
          contextText: pageChunkText,
          overlayBoxes: pImg.pdfTextBoxes,
        }
      );
      if (saved) courseImages.push(saved);
    }
  }

  let effectiveChunks = chunks;
  if (
    (effectiveChunks.length === 0 || !hasUsableChunksText(effectiveChunks)) &&
    courseImages.length > 0
  ) {
    onProgress?.(8, "Analyse visuelle et OCR des images du cours...");
    const synthesized = await synthesizeImageFallbackChunks(courseImages);
    if (synthesized.length > 0) {
      effectiveChunks = synthesized;
    }
  }

  if (
    (effectiveChunks.length === 0 || !hasUsableChunksText(effectiveChunks)) &&
    courseImages.length === 0
  ) {
    if (effectiveDocIds && effectiveDocIds.length === 1) {
      console.error(
        `[Studio POST] Document ${effectiveDocIds[0]} sans texte ni image exploitable : marquage en ERROR.`
      );
      await setDocumentProcessingStatus(
        effectiveDocIds[0],
        "ERROR",
        "Document sans texte ni image exploitable"
      ).catch(() => null);
    }
    return {
      ok: false,
      status: 400,
      error:
        "Aucun texte ni image exploitable pour cette sélection (fichier vide ou protégé).",
    };
  }

  if (!primaryDocId && (effectiveChunks[0]?.documentId || courseImages[0]?.documentId)) {
    primaryDocId =
      effectiveChunks[0]?.documentId || courseImages[0]?.documentId || null;
    if (!existingToReplace && primaryDocId) {
      alreadyHasPublic = await hasExistingPublicArtifact(primaryDocId, kind);
    }
  }

  const autoPublishedFirst = existingToReplace
    ? false
    : Boolean(primaryDocId && !alreadyHasPublic);
  const resolvedIsPublic = existingToReplace
    ? Boolean(existingToReplace.isPublic || body.isPublic)
    : autoPublishedFirst
    ? true
    : Boolean(body.isPublic);

  const generated = await generateStudioArtifact({
    kind,
    chunks: effectiveChunks,
    title: body.title,
    prompt: effectivePrompt,
    visualMode: body.visualMode,
    courseImages,
    isPublic: resolvedIsPublic,
    pageImagesBase64: body.pageImagesBase64,
    onProgress: (percent, detailLabel) => {
      onProgress?.(Math.max(8, Math.min(98, percent)), detailLabel);
    },
  });

  const resolvedUeId =
    effectiveUeId || effectiveChunks[0]?.ueId || courseImages[0]?.ueId || null;

  let staleUpdateId: string | null = null;
  if (!existingToReplace && resolvedIsPublic && primaryDocId) {
    const { staleId } = await findValidPublicArtifactId(primaryDocId, kind);
    if (staleId) {
      staleUpdateId = staleId;
    }
  }

  const updateTargetId = existingToReplace?.id || staleUpdateId;

  const artifact = updateTargetId
    ? await prisma.studyArtifact.update({
        where: { id: updateTargetId },
        data: {
          title: generated.title,
          prompt: effectivePrompt?.trim() || null,
          contentJson: JSON.stringify(generated.content),
          isPublic: resolvedIsPublic,
          createdAt: new Date(),
        },
        include: {
          user: { select: { id: true, name: true } },
          ue: { select: { id: true, code: true, title: true } },
        },
      })
    : await prisma.studyArtifact.create({
        data: {
          userId: user.id,
          ueId: resolvedUeId,
          documentId: primaryDocId,
          kind,
          title: generated.title,
          prompt: effectivePrompt?.trim() || null,
          contentJson: JSON.stringify(generated.content),
          isPublic: resolvedIsPublic,
        },
        include: {
          user: { select: { id: true, name: true } },
          ue: { select: { id: true, code: true, title: true } },
        },
      });

  invalidateStudioArtifactCache(artifact.id);
  return {
    ok: true,
    status: existingToReplace ? 200 : 201,
    artifact,
    autoPublishedFirst,
    usedAi: generated.usedAi,
    replaced: Boolean(existingToReplace),
  };
}

export async function POST(req: Request) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Non authentifié" }, { status: 401 });
  }

  await hydrateAdminGeminiKeys();
  const settings = await getSystemSettings();
  if (!settings.userAiAndSpixEnabled) {
    return NextResponse.json(
      {
        error:
          "La génération de contenu IA par les utilisateurs est temporairement désactivée par l'administration. Les contenus déjà générés restent consultables.",
        code: "USER_AI_DISABLED",
      },
      { status: 403 }
    );
  }

  const rawByokHeader = settings.geminiByokEnabled
    ? (req.headers.get("x-ara-gemini-key") || "").trim()
    : "";
  const userByokKey = rawByokHeader.length >= 10 ? rawByokHeader : null;

  await ensureStudioSchema();

  try {
    const body = (await req.json()) as StudioPostBody;

    if (body.streamProgress) {
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        async start(controller) {
          const emit = (obj: Record<string, unknown>) => {
            try {
              controller.enqueue(encoder.encode(`${JSON.stringify(obj)}\n`));
            } catch {
              // Consumer disconnected
            }
          };

          try {
            const res = await runWithUserGeminiKey(userByokKey, () =>
              executeStudioGeneration({
                user,
                body,
                onProgress: (percent, label) => {
                  emit({ type: "progress", percent, label });
                },
              })
            );

            if (!res.ok) {
              emit({
                type: "error",
                error: res.error,
                code: res.code,
                status: res.status,
              });
            } else {
              emit({
                type: "done",
                artifact: res.artifact,
                autoPublishedFirst: res.autoPublishedFirst,
                usedAi: res.usedAi,
                replaced: res.replaced,
              });
            }
          } catch (err) {
            console.error("[Studio POST stream] Error:", err);
            emit({
              type: "error",
              error: "Erreur lors de la génération Studio.",
              status: 500,
            });
          } finally {
            try {
              controller.close();
            } catch {
              // Already closed
            }
          }
        },
      });

      return new Response(stream, {
        headers: {
          "Content-Type": "application/x-ndjson; charset=utf-8",
          "Cache-Control": "no-cache",
        },
      });
    }

    const res = await runWithUserGeminiKey(userByokKey, () =>
      executeStudioGeneration({ user, body })
    );
    if (!res.ok) {
      return NextResponse.json(
        { error: res.error, ...(res.code ? { code: res.code } : {}) },
        { status: res.status }
      );
    }

    return NextResponse.json(
      {
        artifact: res.artifact,
        autoPublishedFirst: res.autoPublishedFirst,
        usedAi: res.usedAi,
        replaced: res.replaced,
      },
      { status: res.status }
    );
  } catch (error) {
    console.error("[Studio POST] Error:", error);
    return NextResponse.json(
      { error: "Erreur lors de la génération Studio." },
      { status: 500 }
    );
  }
}
