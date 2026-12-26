import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getCurrentUser } from "@/lib/auth";
import {
  extractCourseImagesFromDocument,
  readExtractedImageBuffer,
} from "@/lib/course-images";
import {
  isGeminiFreeEnabled,
  isGeminiOnlyMode,
  runWithUserGeminiKey,
  streamGeminiFreeChat,
} from "@/lib/gemini-free";
import {
  checkOllamaHealth,
  describeImageWithOllama,
  formatVectorLiteral,
  generateEmbedding,
  getOllamaConfig,
  getOllamaInferenceOptions,
  OLLAMA_KEEP_ALIVE,
  OLLAMA_STRICT_SYSTEM_RULE,
  OLLAMA_TIMEOUT_MS,
  ollamaPostStream,
  resolveOllamaVisionModel,
  withOllamaLock,
} from "@/lib/ollama";
import {
  getSystemSettings,
  hydrateAdminGeminiKeys,
} from "@/lib/system-settings";

export const dynamic = "force-dynamic";

interface RagChunkRow {
  id: string;
  documentId: string;
  content: string;
  pageNumber: number;
  documentTitle: string;
  fileName: string;
  ueId: string;
  ueCode: string;
  similarity?: number;
}

export interface SpixRequestContext {
  mode?: "DOCUMENT" | "UE" | "GLOBAL";
  ueId?: string;
  ueCode?: string;
  ueTitle?: string;
  chapterId?: string;
  chapterTitle?: string;
  documentId?: string;
  documentTitle?: string;
  fileName?: string;
  currentPage?: number;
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
        error: "SPIX_DISABLED",
        message:
          "L'assistant Spix et la génération IA par les utilisateurs sont temporairement désactivés par l'administration.",
      },
      { status: 403 }
    );
  }

  const rawByokHeader = settings.geminiByokEnabled
    ? (req.headers.get("x-ara-gemini-key") || "").trim()
    : "";
  const userByokKey = rawByokHeader.length >= 10 ? rawByokHeader : null;

  return runWithUserGeminiKey(userByokKey, async () => {
  const geminiOnly = isGeminiOnlyMode(settings);
  const geminiReady = isGeminiFreeEnabled(settings);
  const health = geminiOnly
    ? {
        online: false,
        host: "gemini-only",
        models: [] as string[],
        configuredModel: "gemini",
        embedModel: "",
      }
    : await checkOllamaHealth();

  if (geminiOnly && !geminiReady) {
    return NextResponse.json(
      {
        error: "GEMINI_NOT_CONFIGURED",
        message:
          "Mode Gemini Only actif mais aucune clé API Gemini n'est configurée (ni serveur ni BYOK).",
      },
      { status: 503 }
    );
  }

  if (!health.online && !geminiReady) {
    return NextResponse.json(
      {
        error: "OLLAMA_OFFLINE",
        message: `Serveur Ollama hors-ligne (${health.host.replace(/^https?:\/\//, "")}) et fallback Gemini non configuré.`,
      },
      { status: 503 }
    );
  }

  try {
    const body = (await req.json()) as {
      question?: string;
      ueId?: string;
      scope?: "AUTO" | "DOCUMENT" | "UE" | "GLOBAL";
      context?: SpixRequestContext;
      history?: Array<{ role: string; content: string }>;
      pageImagesBase64?: Array<{ pageNumber: number; base64: string }>;
    };

    const question = body.question?.trim() || "";
    const ctx = body.context || {};
    const requestedScope = body.scope || "AUTO";
    const history = Array.isArray(body.history) ? body.history.slice(-6) : [];

    if (!question) {
      return NextResponse.json(
        { error: "La question est requise." },
        { status: 400 }
      );
    }

    const ueId = ctx.ueId?.trim() || body.ueId?.trim() || undefined;
    const documentId = ctx.documentId?.trim() || undefined;
    const currentPage =
      typeof ctx.currentPage === "number" && ctx.currentPage > 0
        ? ctx.currentPage
        : undefined;

    let effectiveScope: "DOCUMENT" | "UE" | "GLOBAL" = "GLOBAL";
    if (requestedScope === "DOCUMENT" && documentId) {
      effectiveScope = "DOCUMENT";
    } else if (requestedScope === "UE" && ueId) {
      effectiveScope = "UE";
    } else if (requestedScope === "GLOBAL") {
      effectiveScope = "GLOBAL";
    } else {
      if (ctx.mode === "DOCUMENT" && documentId) {
        effectiveScope = "DOCUMENT";
      } else if (ueId) {
        effectiveScope = "UE";
      }
    }

    const combinedChunks: RagChunkRow[] = [];
    const seenChunkIds = new Set<string>();

    const pushChunks = (rows: RagChunkRow[]) => {
      for (const row of rows) {
        if (!seenChunkIds.has(row.id)) {
          seenChunkIds.add(row.id);
          combinedChunks.push(row);
        }
      }
    };

    // 1. In DOCUMENT mode, always inject the chunks of the exact page currently being read
    if (effectiveScope === "DOCUMENT" && documentId && currentPage) {
      const activePageRows = await prisma.documentChunk.findMany({
        where: {
          documentId,
          pageNumber: currentPage,
        },
        take: 4,
        include: {
          document: {
            select: {
              id: true,
              title: true,
              fileName: true,
              chapter: {
                select: {
                  ue: { select: { id: true, code: true } },
                },
              },
            },
          },
        },
      });

      pushChunks(
        activePageRows.map((c) => ({
          id: c.id,
          documentId: c.documentId,
          content: c.content,
          pageNumber: c.pageNumber,
          documentTitle: c.document.title,
          fileName: c.document.fileName,
          ueId: c.document.chapter.ue.id,
          ueCode: c.document.chapter.ue.code,
        }))
      );
    }

    // 2. Vector similarity search via pgvector scoped appropriately (only when Ollama is online)
    const embedding = health.online ? await generateEmbedding(question) : null;

    if (embedding) {
      const vectorLiteral = formatVectorLiteral(embedding);
      if (effectiveScope === "DOCUMENT" && documentId) {
        const docVectorRows = await prisma.$queryRaw<RagChunkRow[]>`
          SELECT
            dc."id",
            dc."documentId",
            dc."content",
            dc."pageNumber",
            d."title" AS "documentTitle",
            d."fileName",
            u."id" AS "ueId",
            u."code" AS "ueCode",
            1 - (dc."embedding" <=> CAST(${vectorLiteral} AS vector(768))) AS "similarity"
          FROM "DocumentChunk" dc
          JOIN "Document" d ON d."id" = dc."documentId"
          JOIN "Chapter" c ON c."id" = d."chapterId"
          JOIN "UE" u ON u."id" = c."ueId"
          WHERE dc."embedding" IS NOT NULL
            AND dc."documentId" = ${documentId}
          ORDER BY dc."embedding" <=> CAST(${vectorLiteral} AS vector(768)) ASC
          LIMIT 5
        `;
        pushChunks(docVectorRows);
      } else if (effectiveScope === "UE" && ueId) {
        const ueVectorRows = await prisma.$queryRaw<RagChunkRow[]>`
          SELECT
            dc."id",
            dc."documentId",
            dc."content",
            dc."pageNumber",
            d."title" AS "documentTitle",
            d."fileName",
            u."id" AS "ueId",
            u."code" AS "ueCode",
            1 - (dc."embedding" <=> CAST(${vectorLiteral} AS vector(768))) AS "similarity"
          FROM "DocumentChunk" dc
          JOIN "Document" d ON d."id" = dc."documentId"
          JOIN "Chapter" c ON c."id" = d."chapterId"
          JOIN "UE" u ON u."id" = c."ueId"
          WHERE dc."embedding" IS NOT NULL
            AND u."id" = ${ueId}
          ORDER BY dc."embedding" <=> CAST(${vectorLiteral} AS vector(768)) ASC
          LIMIT 6
        `;
        pushChunks(ueVectorRows);
      } else {
        const globalVectorRows = await prisma.$queryRaw<RagChunkRow[]>`
          SELECT
            dc."id",
            dc."documentId",
            dc."content",
            dc."pageNumber",
            d."title" AS "documentTitle",
            d."fileName",
            u."id" AS "ueId",
            u."code" AS "ueCode",
            1 - (dc."embedding" <=> CAST(${vectorLiteral} AS vector(768))) AS "similarity"
          FROM "DocumentChunk" dc
          JOIN "Document" d ON d."id" = dc."documentId"
          JOIN "Chapter" c ON c."id" = d."chapterId"
          JOIN "UE" u ON u."id" = c."ueId"
          WHERE dc."embedding" IS NOT NULL
          ORDER BY dc."embedding" <=> CAST(${vectorLiteral} AS vector(768)) ASC
          LIMIT 6
        `;
        pushChunks(globalVectorRows);
      }
    }

    // 3. Keyword fallback if vector search returned no extra chunks
    if (combinedChunks.length === 0) {
      const keywords = question
        .split(/\s+/)
        .map((w) => w.replace(/[^a-zA-Z0-9À-ÿ]/g, ""))
        .filter((w) => w.length >= 3)
        .slice(0, 5);

      const fallbackChunks = await prisma.documentChunk.findMany({
        where: {
          ...(effectiveScope === "DOCUMENT" && documentId
            ? { documentId }
            : effectiveScope === "UE" && ueId
            ? { document: { chapter: { ueId } } }
            : {}),
          ...(keywords.length > 0
            ? {
                OR: keywords.map((kw) => ({
                  content: { contains: kw, mode: "insensitive" },
                })),
              }
            : {}),
        },
        take: 6,
        include: {
          document: {
            select: {
              id: true,
              title: true,
              fileName: true,
              chapter: {
                select: {
                  ue: { select: { id: true, code: true } },
                },
              },
            },
          },
        },
      });

      pushChunks(
        fallbackChunks.map((c) => ({
          id: c.id,
          documentId: c.documentId,
          content: c.content,
          pageNumber: c.pageNumber,
          documentTitle: c.document.title,
          fileName: c.document.fileName,
          ueId: c.document.chapter.ue.id,
          ueCode: c.document.chapter.ue.code,
        }))
      );
    }

    const finalChunks = combinedChunks.slice(0, 8);

    const uniqueSourcesMap = new Map<
      string,
      {
        documentId: string;
        documentTitle: string;
        fileName: string;
        pageNumber: number;
        ueId: string;
        ueCode: string;
        label: string;
      }
    >();

    for (const chunk of finalChunks) {
      const key = `${chunk.documentId}:${chunk.pageNumber}`;
      if (!uniqueSourcesMap.has(key)) {
        uniqueSourcesMap.set(key, {
          documentId: chunk.documentId,
          documentTitle: chunk.documentTitle,
          fileName: chunk.fileName,
          pageNumber: chunk.pageNumber,
          ueId: chunk.ueId,
          ueCode: chunk.ueCode,
          label: `[${chunk.fileName.toUpperCase()} · P.${chunk.pageNumber}]`,
        });
      }
    }

    const sources = Array.from(uniqueSourcesMap.values());

    let contextAwarenessLine =
      "L'étudiant consulte actuellement la vue générale de la promotion (toutes les UE).";
    if (effectiveScope === "DOCUMENT" && ctx.documentTitle) {
      contextAwarenessLine = `L'étudiant lit actuellement le cours PDF « ${ctx.documentTitle} » (${ctx.fileName || "document.pdf"})${
        currentPage ? `, à la PAGE ${currentPage}` : ""
      }${ctx.ueCode ? ` dans l'UE ${ctx.ueCode}` : ""}. Réponds en priorité par rapport à ce document et à la page ouverte.`;
    } else if (effectiveScope === "UE" && (ctx.ueCode || ctx.ueTitle)) {
      contextAwarenessLine = `L'étudiant travaille actuellement dans l'UE ${ctx.ueCode || ""} — ${ctx.ueTitle || ""}. Réponds en t'appuyant sur l'ensemble des cours officiels et notes de cette UE.`;
    }

    const { model } = getOllamaConfig();
    const visionModel = resolveOllamaVisionModel(health);

    let attachedImageBase64: string | null = null;
    let attachedImageLabel = "";

    if (Array.isArray(body.pageImagesBase64) && body.pageImagesBase64.length > 0) {
      attachedImageBase64 = body.pageImagesBase64[0].base64.replace(
        /^data:image\/[^;]+;base64,/,
        ""
      );
      attachedImageLabel = `PAGE ${body.pageImagesBase64[0].pageNumber}`;
    } else {
      const targetDocId = documentId || finalChunks[0]?.documentId;
      const targetPage = currentPage || finalChunks[0]?.pageNumber;
      if (targetDocId) {
        try {
          const docRow = await prisma.document.findUnique({
            where: { id: targetDocId },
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
          });
          if (docRow) {
            const imgs = await extractCourseImagesFromDocument({
              id: docRow.id,
              title: docRow.title,
              fileName: docRow.fileName,
              mimeType: docRow.mimeType,
              localPath: docRow.localPath,
              chapterTitle: docRow.chapter.title,
              ueId: docRow.chapter.ue.id,
              ueCode: docRow.chapter.ue.code,
              ueTitle: docRow.chapter.ue.title,
            });
            const picked =
              (targetPage
                ? imgs.find((i) => i.pageNumber === targetPage)
                : undefined) || imgs[0];
            if (picked) {
              const disk = await readExtractedImageBuffer(
                picked.documentId,
                picked.imageFileName
              );
              if (disk) {
                attachedImageBase64 = disk.buffer.toString("base64");
                attachedImageLabel = `${picked.fileName} · P.${picked.pageNumber}`;
              }
            }
          }
        } catch {
          // Non-fatal image attach miss
        }
      }
    }

    const preferGemini =
      geminiReady &&
      (geminiOnly ||
        !health.online ||
        Boolean(userByokKey) ||
        settings.geminiFallbackMode === "GEMINI_PRIMARY");

    const useNativeMultimodal = Boolean(
      attachedImageBase64 && visionModel && visionModel === model && health.online
    );

    let visualNote = "";
    if (attachedImageBase64 && !useNativeMultimodal && !preferGemini) {
      const desc = await describeImageWithOllama(attachedImageBase64, question);
      if (desc) {
        visualNote = `ANALYSE VISUELLE (${attachedImageLabel || "FIGURE"}) :\n${desc}\n\n---\n\n`;
      }
    }

    const rawContextBlock =
      visualNote +
      (finalChunks.length > 0
        ? finalChunks
            .map(
              (c, idx) =>
                `Source ${idx + 1}: [${c.fileName.toUpperCase()} · P.${c.pageNumber}] (UE ${c.ueCode} - ${c.documentTitle})\n${c.content}`
            )
            .join("\n\n---\n\n")
        : "Aucun extrait de document PDF indexé trouvé pour ce périmètre.");

    // Keep context well inside num_ctx (8192)
    const contextBlock =
      rawContextBlock.length > 14000
        ? rawContextBlock.slice(0, 14000)
        : rawContextBlock;

    const systemPrompt = `Tu es Spix, l'assistant académique intelligent local de la plateforme Ara.
CONTEXTE UTILISATEUR ACTUEL :
${contextAwarenessLine}

CONSIGNES :
- Réponds en français de manière claire, structurée, scientifique et concise.
- Base-toi prioritairement sur les extraits fournis ci-dessous.
- Cite chaque source utilisée exactement au format [NOM_FICHIER.PDF · P.X].
- Si les extraits ne contiennent pas l'information demandée, indique-le honnêtement.
- ${OLLAMA_STRICT_SYSTEM_RULE}

EXTRAITS DOCUMENTAIRES :
${contextBlock}`;

    const buildGeminiNdjsonResponse = async (): Promise<Response | null> => {
      if (!geminiReady) return null;
      const gemStream = await streamGeminiFreeChat({
        systemPrompt,
        messages: [
          ...history.map((m) => ({
            role: (m.role === "assistant" ? "assistant" : "user") as
              | "user"
              | "assistant",
            content: m.content,
          })),
          { role: "user", content: question },
        ],
        imageBase64: attachedImageBase64 || undefined,
        signal: req.signal,
      });
      if (!gemStream) return null;

      const encoder = new TextEncoder();
      const reader = gemStream.stream.getReader();
      const stream = new ReadableStream({
        async start(controller) {
          controller.enqueue(
            encoder.encode(`${JSON.stringify({ type: "sources", sources })}\n`)
          );
          try {
            while (true) {
              const { value, done } = await reader.read();
              if (done) break;
              if (value) {
                controller.enqueue(
                  encoder.encode(
                    `${JSON.stringify({ type: "token", content: value })}\n`
                  )
                );
              }
            }
            controller.enqueue(
              encoder.encode(`${JSON.stringify({ type: "done" })}\n`)
            );
          } catch (err) {
            controller.enqueue(
              encoder.encode(
                `${JSON.stringify({
                  type: "error",
                  message:
                    err instanceof Error ? err.message : "Erreur stream Gemini",
                })}\n`
              )
            );
          } finally {
            controller.close();
          }
        },
        cancel() {
          void reader.cancel().catch(() => null);
        },
      });
      return new Response(stream, {
        headers: {
          "Content-Type": "application/x-ndjson; charset=utf-8",
          "Cache-Control": "no-cache",
          "X-Ara-Provider": `gemini-free:${gemStream.model}`,
        },
      });
    };

    if (preferGemini) {
      const gemResp = await buildGeminiNdjsonResponse();
      if (gemResp) return gemResp;
      if (geminiOnly || !health.online) {
        return NextResponse.json(
          {
            error: "AI_UNAVAILABLE",
            message: geminiOnly
              ? "Mode Gemini Only actif, mais les modèles Gemini sont temporairement indisponibles (quota/clé)."
              : "Ollama est hors-ligne et le fallback Gemini est temporairement indisponible (quota ou erreur réseau).",
          },
          { status: 503 }
        );
      }
    }

    // Acquire global bounded Ollama slot for the lifetime of this stream
    let releaseLock: () => void = () => {};
    let lockReleased = false;
    const safeReleaseLock = () => {
      if (lockReleased) return;
      lockReleased = true;
      releaseLock();
    };

    const lockAcquired = new Promise<void>((resolve) => {
      void withOllamaLock(
        () =>
          new Promise<void>((done) => {
            releaseLock = done;
            resolve();
          })
      );
    });
    await lockAcquired;

    let ollamaRes;
    try {
      ollamaRes = await ollamaPostStream(
        "/api/chat",
        {
          model,
          keep_alive: OLLAMA_KEEP_ALIVE,
          stream: true,
          options: getOllamaInferenceOptions(),
          messages: [
            { role: "system", content: systemPrompt },
            ...history.map((m) => ({
              role: m.role === "assistant" ? "assistant" : "user",
              content: m.content,
            })),
            {
              role: "user",
              content: question,
              ...(useNativeMultimodal && attachedImageBase64
                ? { images: [attachedImageBase64] }
                : {}),
            },
          ],
        },
        OLLAMA_TIMEOUT_MS,
        req.signal
      );
    } catch (streamInitErr) {
      safeReleaseLock();
      const gemResp = await buildGeminiNdjsonResponse();
      if (gemResp) return gemResp;
      throw streamInitErr;
    }

    if (!ollamaRes.ok || !ollamaRes.stream) {
      safeReleaseLock();
      const gemResp = await buildGeminiNdjsonResponse();
      if (gemResp) return gemResp;
      return NextResponse.json(
        {
          error: "OLLAMA_ERROR",
          message:
            ollamaRes.errorText ||
            `Erreur Ollama (HTTP ${ollamaRes.status}) pour le modèle ${model}.`,
        },
        { status: 502 }
      );
    }

    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const reader = ollamaRes.stream.getReader();

    const stream = new ReadableStream({
      async start(controller) {
        controller.enqueue(
          encoder.encode(`${JSON.stringify({ type: "sources", sources })}\n`)
        );

        let buffer = "";
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? "";

            for (const line of lines) {
              const trimmed = line.trim();
              if (!trimmed) continue;
              try {
                const parsed = JSON.parse(trimmed) as {
                  message?: { content?: string };
                };
                if (parsed.message?.content) {
                  controller.enqueue(
                    encoder.encode(
                      `${JSON.stringify({
                        type: "token",
                        content: parsed.message.content,
                      })}\n`
                    )
                  );
                }
              } catch {
                // Skip partial JSON line
              }
            }
          }
          controller.enqueue(
            encoder.encode(`${JSON.stringify({ type: "done" })}\n`)
          );
        } catch (err) {
          controller.enqueue(
            encoder.encode(
              `${JSON.stringify({
                type: "error",
                message: err instanceof Error ? err.message : "Erreur stream",
              })}\n`
            )
          );
        } finally {
          safeReleaseLock();
          controller.close();
        }
      },
      cancel() {
        ollamaRes.abort();
        safeReleaseLock();
      },
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "application/x-ndjson; charset=utf-8",
        "Cache-Control": "no-cache",
      },
    });
  } catch (error) {
    console.error("[Spix Chat] Error:", error);
    return NextResponse.json(
      { error: "Erreur lors de la requête Spix." },
      { status: 500 }
    );
  }
  });
}
