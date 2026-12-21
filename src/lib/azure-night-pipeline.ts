import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  buildAndSubmitAzureBatchChunks,
  calculateAzureCostUsd,
  callAzureLunaStructured,
  downloadAzureBatchFileLines,
  getAzureFoundryConfig,
  pollAzureBatchStatus,
  type AzureBatchRequestSpec,
  type AzureSubmittedBatchChunk,
} from "@/lib/azure-foundry";
import { extractDocumentContentFromDisk } from "@/lib/document-extractor";
import { getFileKind, isTextExtractableFile } from "@/lib/file-types";
import { ensureNightBatchSchema } from "@/lib/night-batch-schema";
import { invalidateStudioArtifactCache } from "@/lib/studio";
import { prisma } from "@/lib/prisma";
import {
  reconcileMcqCorrectIndices,
  type RevisionQuestion,
} from "@/lib/revisions";
import {
  computeOcclusionMasksFromSomResult,
  extractAndFilterCourseVisualAssets,
  persistCourseOcclusionSchema,
  qualifyAndDetectSomStandard,
  readAssetBufferFromDisk,
  renderSetOfMarkOverlayBuffer,
  buildQualifyAssetRequestSpec,
  buildSetOfMarkRequestSpec,
  type SomOcclusionResponse,
  type SomQualificationResponse,
  type StoredVisualAsset,
} from "@/lib/som-visual-pipeline";
import { detectSpoilerMasksForAnswer } from "@/lib/schema-occlusion";
import { getUploadDir, resolveDocumentFilePath } from "@/lib/storage";
import {
  ensureStudioSchema,
  type FlashcardItem,
  type SummaryCallout,
  type SummarySection,
  type SummarySubSection,
} from "@/lib/studio";
import { getSystemSettings, type SystemSettings } from "@/lib/system-settings";

export const LUNA_PIPELINE_VERSION = "LUNA_V1";

export type NightAuditScope = "SAMPLE_DOCS" | "SINGLE_UE" | "ALL_UNPROCESSED";

export interface NightAuditDocSummary {
  documentId: string;
  title: string;
  fileName: string;
  ueId: string;
  ueCode: string;
  pageCount: number;
  estimatedWindows: number;
  estimatedAssets: number;
  fileSha256: string;
  alreadyProcessed: boolean;
  estStandardCostUsd: number;
  estBatchCostUsd: number;
}

export interface NightAuditReport {
  scope: NightAuditScope;
  totalCandidateDocs: number;
  pendingDocs: number;
  skippedIdempotentDocs: number;
  totalPages: number;
  totalEstimatedWindows: number;
  totalEstimatedAssets: number;
  estPromptTokens: number;
  estCompletionTokens: number;
  estStandardCostUsd: number;
  estBatchCostUsd: number;
  docs: NightAuditDocSummary[];
}

interface LunaWindowResponse {
  section_title: string;
  subsections: Array<{
    title: string;
    intro: string;
    bullets: Array<{
      lead: string;
      text: string;
      sub_items: string[];
    }>;
    callouts: Array<{
      type: "CRITICAL_DATA" | "DIFF_DIAG" | "EXAM_TRAP" | "SPECIES_NUANCE";
      title: string;
      text: string;
      items: string[];
    }>;
    table: {
      title: string;
      headers: string[];
      rows: string[][];
    };
    figure_asset_ids: string[];
    mermaid: {
      title: string;
      code: string;
    };
  }>;
  key_concepts: Array<{
    term: string;
    definition: string;
    source_page: number;
  }>;
  exam_pitfalls: string[];
  flashcards: Array<{
    format: "ATOMIC_TEXT" | "VISUAL_RECOGNITION";
    front: string;
    back: string;
    tag: string;
    source_page: number;
    asset_id: string;
  }>;
  quiz_questions: Array<{
    type: "QCU" | "QCM";
    prompt: string;
    options: string[];
    correct_indices: number[];
    option_explanations: string[];
    explanation: string;
    source_page: number;
    asset_id: string;
  }>;
  clinical_case: {
    has_case: boolean;
    vignette: string;
    steps: Array<{
      step_title: string;
      question_type: "QCU" | "QCM";
      prompt: string;
      options: string[];
      correct_indices: number[];
      option_explanations: string[];
      explanation: string;
      source_page: number;
    }>;
  };
}

const LUNA_WINDOW_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  properties: {
    section_title: { type: "string" },
    subsections: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          title: { type: "string" },
          intro: { type: "string" },
          bullets: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                lead: { type: "string" },
                text: { type: "string" },
                sub_items: { type: "array", items: { type: "string" } },
              },
              required: ["lead", "text", "sub_items"],
            },
          },
          callouts: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                type: {
                  type: "string",
                  enum: [
                    "CRITICAL_DATA",
                    "DIFF_DIAG",
                    "EXAM_TRAP",
                    "SPECIES_NUANCE",
                  ],
                },
                title: { type: "string" },
                text: { type: "string" },
                items: { type: "array", items: { type: "string" } },
              },
              required: ["type", "title", "text", "items"],
            },
          },
          table: {
            type: "object",
            additionalProperties: false,
            properties: {
              title: { type: "string" },
              headers: { type: "array", items: { type: "string" } },
              rows: {
                type: "array",
                items: { type: "array", items: { type: "string" } },
              },
            },
            required: ["title", "headers", "rows"],
          },
          figure_asset_ids: {
            type: "array",
            items: { type: "string" },
          },
          mermaid: {
            type: "object",
            additionalProperties: false,
            properties: {
              title: { type: "string" },
              code: { type: "string" },
            },
            required: ["title", "code"],
          },
        },
        required: [
          "title",
          "intro",
          "bullets",
          "callouts",
          "table",
          "figure_asset_ids",
          "mermaid",
        ],
      },
    },
    key_concepts: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          term: { type: "string" },
          definition: { type: "string" },
          source_page: { type: "integer" },
        },
        required: ["term", "definition", "source_page"],
      },
    },
    exam_pitfalls: { type: "array", items: { type: "string" } },
    flashcards: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          format: {
            type: "string",
            enum: ["ATOMIC_TEXT", "VISUAL_RECOGNITION"],
          },
          front: { type: "string" },
          back: { type: "string" },
          tag: { type: "string" },
          source_page: { type: "integer" },
          asset_id: { type: "string" },
        },
        required: [
          "format",
          "front",
          "back",
          "tag",
          "source_page",
          "asset_id",
        ],
      },
    },
    quiz_questions: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          type: { type: "string", enum: ["QCU", "QCM"] },
          prompt: { type: "string" },
          options: { type: "array", items: { type: "string" } },
          correct_indices: { type: "array", items: { type: "integer" } },
          option_explanations: { type: "array", items: { type: "string" } },
          explanation: { type: "string" },
          source_page: { type: "integer" },
          asset_id: { type: "string" },
        },
        required: [
          "type",
          "prompt",
          "options",
          "correct_indices",
          "option_explanations",
          "explanation",
          "source_page",
          "asset_id",
        ],
      },
    },
    clinical_case: {
      type: "object",
      additionalProperties: false,
      properties: {
        has_case: { type: "boolean" },
        vignette: { type: "string" },
        steps: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              step_title: { type: "string" },
              question_type: { type: "string", enum: ["QCU", "QCM"] },
              prompt: { type: "string" },
              options: { type: "array", items: { type: "string" } },
              correct_indices: { type: "array", items: { type: "integer" } },
              option_explanations: { type: "array", items: { type: "string" } },
              explanation: { type: "string" },
              source_page: { type: "integer" },
            },
            required: [
              "step_title",
              "question_type",
              "prompt",
              "options",
              "correct_indices",
              "option_explanations",
              "explanation",
              "source_page",
            ],
          },
        },
      },
      required: ["has_case", "vignette", "steps"],
    },
  },
  required: [
    "section_title",
    "subsections",
    "key_concepts",
    "exam_pitfalls",
    "flashcards",
    "quiz_questions",
    "clinical_case",
  ],
};

interface JobCheckpoint {
  assetsExtracted?: boolean;
  assetsQualified?: boolean;
  pages?: Array<{ pageNumber: number; text: string }>;
  windowResults?: Record<string, LunaWindowResponse>;
  windowSpecs?: Array<{
    windowIndex: number;
    pageRange: string;
    startPage: number;
    endPage: number;
    text: string;
  }>;
}

const globalForBatchLock = globalThis as typeof globalThis & {
  __araAzureNightPollLock?: boolean;
  __araAzureStandardRunActive?: boolean;
};

async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", reject);
  });
}

async function resolveTargetDocuments(params: {
  scope: NightAuditScope;
  ueId?: string;
  documentIds?: string[];
}) {
  const { scope, ueId, documentIds } = params;
  const whereClause =
    scope === "SAMPLE_DOCS" && documentIds && documentIds.length > 0
      ? { id: { in: documentIds } }
      : scope === "SINGLE_UE" && ueId
      ? { chapter: { ueId } }
      : undefined;

  const docs = await prisma.document.findMany({
    where: whereClause,
    orderBy: [{ createdAt: "asc" }],
    select: {
      id: true,
      title: true,
      fileName: true,
      mimeType: true,
      localPath: true,
      pageCount: true,
      authorId: true,
      chapter: {
        select: {
          title: true,
          ue: { select: { id: true, code: true, title: true } },
        },
      },
    },
  });

  return docs.filter((d) => isTextExtractableFile(d.fileName, d.mimeType));
}

async function getCompletedLunaShaSet(): Promise<Set<string>> {
  await ensureNightBatchSchema();
  const rows = await prisma.$queryRaw<
    Array<{ documentId: string; fileSha256: string }>
  >`
    SELECT "documentId", "fileSha256"
    FROM "NightDocumentJob"
    WHERE "pipelineVersion" = ${LUNA_PIPELINE_VERSION}
      AND "stage" = 'COMPLETED'
  `;
  return new Set(rows.map((r) => `${r.documentId}:${r.fileSha256}`));
}

/**
 * Free local audit (0$): counts files, pages, idempotent SHA-256 hits, windows & USD cost estimate.
 */
export async function runLocalPdfAudit(params: {
  scope: NightAuditScope;
  ueId?: string;
  documentIds?: string[];
  forceReprocess?: boolean;
}): Promise<NightAuditReport> {
  await ensureNightBatchSchema();
  const [settings, candidateDocs, completedSet] = await Promise.all([
    getSystemSettings(),
    resolveTargetDocuments(params),
    getCompletedLunaShaSet(),
  ]);

  const docsOut: NightAuditDocSummary[] = [];
  let pendingDocs = 0;
  let skippedIdempotentDocs = 0;
  let totalPages = 0;
  let totalEstimatedWindows = 0;
  let totalEstimatedAssets = 0;
  let estPromptTokens = 0;
  let estCompletionTokens = 0;

  for (const d of candidateDocs) {
    let sha = "";
    try {
      const fp = resolveDocumentFilePath(d.localPath);
      sha = await computeFileSha256(fp);
    } catch {
      sha = `missing-${d.id}`;
    }

    const pages = Math.max(1, Number(d.pageCount || 1));
    const alreadyProcessed =
      !params.forceReprocess && completedSet.has(`${d.id}:${sha}`);
    const estWindows = alreadyProcessed
      ? 0
      : Math.max(1, Math.ceil(Math.max(1, pages - 1) / 11));
    const estAssets = alreadyProcessed
      ? 0
      : Math.max(1, Math.round(pages * 0.22));

    // Empirical short-context token estimates per 12p window & per visual asset
    const docPromptTok = alreadyProcessed
      ? 0
      : estWindows * 7500 + estAssets * 1100;
    const docCompTok = alreadyProcessed
      ? 0
      : estWindows * 2600 + estAssets * 220;

    const estStandardCostUsd = calculateAzureCostUsd({
      mode: "STANDARD",
      promptTokens: docPromptTok,
      completionTokens: docCompTok,
      settings,
    });
    const estBatchCostUsd = calculateAzureCostUsd({
      mode: "BATCH",
      promptTokens: docPromptTok,
      completionTokens: docCompTok,
      settings,
    });

    if (alreadyProcessed) {
      skippedIdempotentDocs += 1;
    } else {
      pendingDocs += 1;
      totalPages += pages;
      totalEstimatedWindows += estWindows;
      totalEstimatedAssets += estAssets;
      estPromptTokens += docPromptTok;
      estCompletionTokens += docCompTok;
    }

    docsOut.push({
      documentId: d.id,
      title: d.title,
      fileName: d.fileName,
      ueId: d.chapter.ue.id,
      ueCode: d.chapter.ue.code,
      pageCount: pages,
      estimatedWindows: estWindows,
      estimatedAssets: estAssets,
      fileSha256: sha,
      alreadyProcessed,
      estStandardCostUsd,
      estBatchCostUsd,
    });
  }

  return {
    scope: params.scope,
    totalCandidateDocs: docsOut.length,
    pendingDocs,
    skippedIdempotentDocs,
    totalPages,
    totalEstimatedWindows,
    totalEstimatedAssets,
    estPromptTokens,
    estCompletionTokens,
    estStandardCostUsd: calculateAzureCostUsd({
      mode: "STANDARD",
      promptTokens: estPromptTokens,
      completionTokens: estCompletionTokens,
      settings,
    }),
    estBatchCostUsd: calculateAzureCostUsd({
      mode: "BATCH",
      promptTokens: estPromptTokens,
      completionTokens: estCompletionTokens,
      settings,
    }),
    docs: docsOut,
  };
}

/**
 * Splits a document's pages into 12-page windows (1-page overlap) strictly under short context.
 */
function buildShortContextPageWindows(
  pages: Array<{ pageNumber: number; text: string }>
): Array<{
  windowIndex: number;
  pageRange: string;
  startPage: number;
  endPage: number;
  text: string;
}> {
  const cleanPages = pages
    .filter((p) => (p.text || "").trim().length > 0)
    .sort((a, b) => a.pageNumber - b.pageNumber);
  if (cleanPages.length === 0) return [];

  const WINDOW_PAGES = 12;
  const OVERLAP_PAGES = 1;
  const MAX_WINDOW_CHARS = 26_000;

  const windows: Array<{
    windowIndex: number;
    pageRange: string;
    startPage: number;
    endPage: number;
    text: string;
  }> = [];

  let cursor = 0;
  while (cursor < cleanPages.length) {
    let sliceEnd = Math.min(cleanPages.length, cursor + WINDOW_PAGES);
    let combined = "";
    const picked: Array<{ pageNumber: number; text: string }> = [];

    for (let i = cursor; i < sliceEnd; i += 1) {
      const chunk = `[PAGE ${cleanPages[i].pageNumber}]\n${cleanPages[i].text.trim()}\n`;
      if (picked.length > 0 && combined.length + chunk.length > MAX_WINDOW_CHARS) {
        sliceEnd = i;
        break;
      }
      combined += (combined ? "\n" : "") + chunk;
      picked.push(cleanPages[i]);
    }

    if (picked.length > 0) {
      const startPage = picked[0].pageNumber;
      const endPage = picked[picked.length - 1].pageNumber;
      windows.push({
        windowIndex: windows.length,
        pageRange: startPage === endPage ? `P.${startPage}` : `P.${startPage}–${endPage}`,
        startPage,
        endPage,
        text: combined,
      });
    }

    if (sliceEnd >= cleanPages.length) break;
    cursor = Math.max(cursor + 1, sliceEnd - OVERLAP_PAGES);
  }

  return windows;
}

function buildWindowRequestSpec(params: {
  customId: string;
  docTitle: string;
  ueCode: string;
  ueTitle: string;
  win: {
    windowIndex: number;
    pageRange: string;
    startPage: number;
    endPage: number;
    text: string;
  };
  assetsInWindow: StoredVisualAsset[];
}): AzureBatchRequestSpec {
  const { customId, docTitle, ueCode, ueTitle, win, assetsInWindow } = params;

  const assetIndexText =
    assetsInWindow.length > 0
      ? `IMAGES QUALIFIÉES DISPONIBLES SUR CES PAGES (utilise UNIQUEMENT ces asset_id pour "figure_asset_ids", flashcards visuelles et QCM illustrés) :\n` +
        assetsInWindow
          .map(
            (a) =>
              `- asset_id="${a.id}" | Page ${a.pageNumber} | type=${a.assetType} | légende="${a.caption}"`
          )
          .join("\n")
      : "Aucune image extraite sur cette tranche : laisse asset_id=\"\" et figure_asset_ids=[].";

  return {
    customId,
    schemaName: "ara_vet_window_content",
    schema: LUNA_WINDOW_SCHEMA,
    maxCompletionTokens: 5500,
    temperature: 0.15,
    systemPrompt: `Tu es un professeur agrégé en médecine vétérinaire rédigeant des supports de niveau examen.
RÈGLE ANTI-HALLUCINATION ABSOLUE :
- Chaque fait médical (posologie exacte, molécule, temps d'attente, seuil biologique, espèce cible, agent pathogène, lésion) DOIT provenir strictement du texte fourni.
- N'invente JAMAIS une dose, une valeur chiffrée ou un signe absent du support.
- Zéro blabla : style télégraphique académique ultra-dense, structuré et 100 % révisable.`,
    userContent: `UE : ${ueCode} — ${ueTitle}
COURS : "${docTitle}" · TRANCHE ${win.pageRange}

${assetIndexText}

CONTENU SOURCE (${win.pageRange}) :
${win.text}

CONSIGNES DE GÉNÉRATION (JSON Schema strict) :
1. FICHE DE SYNTHÈSE ("subsections") :
   - Couvre TOUTES les notions importantes de la tranche sans sauter de détails chiffrés.
   - Utilise "callouts" avec type exact :
     * "CRITICAL_DATA" : posologies, seuils, durées, temps d'attente, molécules, agents.
     * "DIFF_DIAG" : diagnostics différentiels & critères discriminants.
     * "EXAM_TRAP" : pièges classiques de partiel.
     * "SPECIES_NUANCE" : différences chien/chat/bovin/équin/porc/volaille si mentionnées.
   - Remplis "table" quand le texte compare des entités/traitements/espèces (sinon headers=[], rows=[]).
   - Insère "figure_asset_ids" sur les sous-sections pertinentes pour intégrer les vraies images du cours.
   - Remplis "mermaid" (ex: "flowchart TD\\nA[...] --> B[...]") si le texte décrit un arbre décisionnel, cycle ou cascade (sinon code="").
2. FLASHCARDS ("flashcards") :
   - 5 à 10 cartes atomiques ("ATOMIC_TEXT") ciblant 1 fait/seuil/mécanisme précis par carte + 1 à 4 cartes "VISUAL_RECOGNITION" si des photos/radios/histo utiles sont listées ci-dessus (renseigne leur exact "asset_id").
3. QCM EXIGEANTS ("quiz_questions") :
   - 3 à 6 questions niveau partiel (4 ou 5 propositions dans "options", choix unique "QCU" ou multiple "QCM") avec distracteurs plausibles.
   - "option_explanations" DOIT contenir exactement autant d'entrées que "options", expliquant pour CHAQUE proposition pourquoi elle est vraie ou fausse.
   - Associe un "asset_id" quand la question porte sur l'interprétation d'une image/radio/lésion listée ci-dessus (sinon asset_id="").
4. MINI-CAS CLINIQUE PROGRESSIF ("clinical_case") :
   - Si cette tranche traite de pathologie, clinique, infectieux, repro ou pharmaco et fournit assez d'éléments : mets has_case=true avec une vignette réaliste tirée du cours + 2 à 3 étapes chaînées (hypothèses -> examen de choix -> diagnostic/traitement). Sinon has_case=false, vignette="", steps=[].`,
  };
}

async function getDocumentFullPagesAndAssets(doc: {
  id: string;
  title: string;
  fileName: string;
  mimeType: string;
  localPath: string;
  chapter: { title: string; ue: { id: string; code: string; title: string } };
}): Promise<{
  pages: Array<{ pageNumber: number; text: string }>;
  assets: StoredVisualAsset[];
}> {
  const visualRes = await extractAndFilterCourseVisualAssets({
    doc: {
      id: doc.id,
      title: doc.title,
      fileName: doc.fileName,
      mimeType: doc.mimeType,
      localPath: doc.localPath,
      chapterTitle: doc.chapter.title,
      ueId: doc.chapter.ue.id,
      ueCode: doc.chapter.ue.code,
      ueTitle: doc.chapter.ue.title,
    },
  });

  if (visualRes.pythonPagesText && visualRes.pythonPagesText.some((p) => p.text.length > 20)) {
    return {
      pages: visualRes.pythonPagesText,
      assets: visualRes.assets,
    };
  }

  const resolvedPath = resolveDocumentFilePath(doc.localPath);
  const extracted = await extractDocumentContentFromDisk(
    resolvedPath,
    doc.fileName,
    doc.mimeType,
    { skipOcr: false }
  );
  return {
    pages: extracted.pages.map((p) => ({
      pageNumber: p.pageNumber,
      text: p.text,
    })),
    assets: visualRes.assets,
  };
}

async function consolidateAndSaveDocumentArtifacts(params: {
  doc: {
    id: string;
    title: string;
    fileName: string;
    authorId: string;
    chapter: { ue: { id: string; code: string; title: string } };
  };
  winResults: Array<{ pageRange: string; data: LunaWindowResponse }>;
  assets: StoredVisualAsset[];
}): Promise<void> {
  await ensureStudioSchema();
  await ensureNightBatchSchema();

  const { doc, winResults, assets } = params;
  const ueId = doc.chapter.ue.id;
  const ueCode = doc.chapter.ue.code;
  const assetById = new Map<string, StoredVisualAsset>();
  for (const a of assets) {
    if (a.assetType !== "decoratif_a_ignorer") {
      assetById.set(a.id, a);
    }
  }

  // Load any Set-of-Mark occlusion schemas generated for this document
  const occSchemas = await prisma.$queryRaw<
    Array<{
      id: string;
      assetId: string;
      pageNumber: number;
      title: string;
      imageUrl: string;
      masksJson: string;
      globalExplanation: string;
    }>
  >`
    SELECT "id", "assetId", "pageNumber", "title", "imageUrl", "masksJson", "globalExplanation"
    FROM "CourseOcclusionSchema"
    WHERE "documentId" = ${doc.id}
    ORDER BY "pageNumber" ASC
  `;

  const sections: SummarySection[] = [];
  const keyConcepts: Array<{
    term: string;
    definition: string;
    sourceLabel: string;
    documentId: string;
    pageNumber: number;
    ueId: string;
  }> = [];
  const examPitfallsSet = new Set<string>();
  const cards: FlashcardItem[] = [];
  const seenCardFronts = new Set<string>();
  const questions: RevisionQuestion[] = [];
  const seenPrompts = new Set<string>();

  for (const w of winResults) {
    const res = w.data;
    const subsections: SummarySubSection[] = [];

    for (const sub of res.subsections || []) {
      const figures = (sub.figure_asset_ids || [])
        .map((aid) => assetById.get(aid))
        .filter((a): a is StoredVisualAsset => Boolean(a))
        .slice(0, 3)
        .map((a) => ({
          assetId: a.id,
          imageUrl: a.imageUrl,
          caption: a.caption || `Figure P.${a.pageNumber}`,
          pageNumber: a.pageNumber,
        }));

      const callouts: SummaryCallout[] = (sub.callouts || [])
        .filter((c) => c.title?.trim() && (c.text?.trim() || c.items?.length))
        .map((c) => ({
          type: c.type,
          icon:
            c.type === "CRITICAL_DATA"
              ? "💊"
              : c.type === "DIFF_DIAG"
              ? "🔎"
              : c.type === "SPECIES_NUANCE"
              ? "🐾"
              : "⚠️",
          title: c.title.trim(),
          text: c.text?.trim() || undefined,
          items: c.items?.filter((x) => x.trim()).length
            ? c.items.filter((x) => x.trim())
            : undefined,
        }));

      const hasTable =
        sub.table &&
        Array.isArray(sub.table.headers) &&
        sub.table.headers.length >= 2 &&
        Array.isArray(sub.table.rows) &&
        sub.table.rows.length > 0;

      const hasMermaid =
        sub.mermaid &&
        typeof sub.mermaid.code === "string" &&
        sub.mermaid.code.trim().length > 15;

      subsections.push({
        title: sub.title?.trim() || res.section_title || doc.title,
        intro: sub.intro?.trim() || undefined,
        bullets: (sub.bullets || [])
          .filter((b) => b.text?.trim())
          .map((b) => ({
            lead: b.lead?.trim() || undefined,
            text: b.text.trim(),
            subItems: b.sub_items?.filter((s) => s.trim()).length
              ? b.sub_items.filter((s) => s.trim())
              : undefined,
          })),
        callouts: callouts.length > 0 ? callouts : undefined,
        table: hasTable
          ? {
              title: sub.table.title?.trim() || undefined,
              headers: sub.table.headers,
              rows: sub.table.rows,
            }
          : null,
        figures: figures.length > 0 ? figures : undefined,
        mermaid: hasMermaid
          ? {
              title: sub.mermaid.title?.trim() || undefined,
              code: sub.mermaid.code.trim(),
            }
          : null,
      });
    }

    if (subsections.length > 0) {
      sections.push({
        title: res.section_title?.trim() || `${doc.title} (${w.pageRange})`,
        pageRange: w.pageRange,
        content: subsections[0]?.intro || "",
        keyPoints: [],
        subsections,
      });
    }

    for (const kc of res.key_concepts || []) {
      if (!kc.term?.trim() || !kc.definition?.trim()) continue;
      keyConcepts.push({
        term: kc.term.trim(),
        definition: kc.definition.trim(),
        sourceLabel: `${doc.fileName} · P.${kc.source_page || 1}`,
        documentId: doc.id,
        pageNumber: Math.max(1, Number(kc.source_page || 1)),
        ueId,
      });
    }

    for (const pf of res.exam_pitfalls || []) {
      if (pf?.trim()) examPitfallsSet.add(pf.trim());
    }

    for (const fc of res.flashcards || []) {
      if (!fc.front?.trim() || !fc.back?.trim()) continue;
      const frontKey = fc.front.trim().toLowerCase().slice(0, 80);
      if (seenCardFronts.has(frontKey)) continue;
      seenCardFronts.add(frontKey);

      const linkedAsset = fc.asset_id ? assetById.get(fc.asset_id) : undefined;
      let spoilerMasks: Array<{
        xPercent: number;
        yPercent: number;
        wPercent: number;
        hPercent: number;
      }> = [];

      if (linkedAsset) {
        const imgBuf = await readAssetBufferFromDisk(
          doc.id,
          linkedAsset.fileName
        );
        if (imgBuf) {
          spoilerMasks = await detectSpoilerMasksForAnswer(imgBuf, [
            fc.back.slice(0, 60),
            linkedAsset.caption,
          ]);
        }
      }

      cards.push({
        id: `luna-fc-${cards.length + 1}-${crypto.randomUUID().slice(0, 4)}`,
        front: fc.front.trim(),
        back: fc.back.trim(),
        tag: (fc.tag || ueCode || "VÉTO").trim().toUpperCase(),
        documentId: doc.id,
        fileName: doc.fileName,
        pageNumber: linkedAsset?.pageNumber || Math.max(1, fc.source_page || 1),
        ueId,
        cardFormat: linkedAsset ? "VISUAL_RECOGNITION" : "ATOMIC_TEXT",
        imageUrl: linkedAsset?.imageUrl,
        spoilerMasks: spoilerMasks.length > 0 ? spoilerMasks : undefined,
      });
    }

    for (const q of res.quiz_questions || []) {
      if (!q.prompt?.trim() || !Array.isArray(q.options) || q.options.length < 4) {
        continue;
      }
      const pKey = q.prompt.trim().toLowerCase().slice(0, 80);
      if (seenPrompts.has(pKey)) continue;
      seenPrompts.add(pKey);

      const trimmedOpts = q.options.slice(0, 5).map((o) => o.trim());
      const validIndices = (q.correct_indices || [])
        .map((n) => Number(n))
        .filter((n) => Number.isInteger(n) && n >= 0 && n < trimmedOpts.length);

      const finalCorrect = reconcileMcqCorrectIndices(
        trimmedOpts,
        validIndices.length > 0 ? validIndices : [0],
        q.explanation || "",
        q.type,
        q.prompt
      );
      if (finalCorrect.length === 0) continue;

      const linkedAsset = q.asset_id ? assetById.get(q.asset_id) : undefined;
      questions.push({
        id: `luna-q-${questions.length + 1}-${crypto.randomUUID().slice(0, 5)}`,
        type: q.type,
        ueId,
        ueCode,
        ueTitle: doc.chapter.ue.title,
        chapterTitle: doc.title,
        documentId: doc.id,
        documentTitle: doc.title,
        fileName: doc.fileName,
        pageNumber: linkedAsset?.pageNumber || Math.max(1, q.source_page || 1),
        prompt: q.prompt.trim(),
        options: trimmedOpts,
        correctIndices: finalCorrect,
        optionExplanations:
          Array.isArray(q.option_explanations) &&
          q.option_explanations.length === trimmedOpts.length
            ? q.option_explanations.map((x) => x.trim())
            : undefined,
        explanation: q.explanation?.trim() || "",
        generatedByAi: true,
        imageUrl: linkedAsset?.imageUrl,
        imageCaption: linkedAsset?.caption || undefined,
      });
    }

    if (res.clinical_case?.has_case && Array.isArray(res.clinical_case.steps) && res.clinical_case.steps.length > 0) {
      const caseId = `case-${crypto.randomUUID().slice(0, 6)}`;
      const totalSteps = res.clinical_case.steps.length;
      res.clinical_case.steps.forEach((step, sIdx) => {
        if (!step.prompt?.trim() || !Array.isArray(step.options) || step.options.length < 4) {
          return;
        }
        const trimmedOpts = step.options.slice(0, 5).map((o) => o.trim());
        const validIndices = (step.correct_indices || [])
          .map((n) => Number(n))
          .filter((n) => Number.isInteger(n) && n >= 0 && n < trimmedOpts.length);
        const finalCorrect = validIndices.length > 0 ? validIndices : [0];

        questions.push({
          id: `luna-cc-${questions.length + 1}-${crypto.randomUUID().slice(0, 5)}`,
          type: step.question_type,
          ueId,
          ueCode,
          ueTitle: doc.chapter.ue.title,
          chapterTitle: doc.title,
          documentId: doc.id,
          documentTitle: doc.title,
          fileName: doc.fileName,
          pageNumber: Math.max(1, Number(step.source_page || 1)),
          prompt: step.prompt.trim(),
          options: trimmedOpts,
          correctIndices: finalCorrect,
          optionExplanations:
            Array.isArray(step.option_explanations) &&
            step.option_explanations.length === trimmedOpts.length
              ? step.option_explanations.map((x) => x.trim())
              : undefined,
          explanation: step.explanation?.trim() || "",
          generatedByAi: true,
          clinicalCase: {
            caseId,
            stepIndex: sIdx + 1,
            totalSteps,
            vignette: res.clinical_case.vignette.trim(),
            stepTitle: step.step_title?.trim() || `Étape ${sIdx + 1}`,
          },
        });
      });
    }
  }

  // Inject interactive Image Occlusion items directly into BOTH Flashcards deck and Quiz
  for (const occ of occSchemas) {
    let masks: Array<{
      id: string;
      index: number;
      xPercent: number;
      yPercent: number;
      wPercent: number;
      hPercent: number;
      label: string;
      hint?: string;
      explanation?: string;
    }> = [];
    try {
      masks = JSON.parse(occ.masksJson || "[]");
    } catch {
      masks = [];
    }
    if (masks.length < 2) continue;

    cards.unshift({
      id: `luna-occ-fc-${occ.id.slice(0, 8)}`,
      front: `Schéma à légender : ${occ.title}`,
      back: `${occ.globalExplanation || occ.title} (${masks.map((m) => `#${m.index} ${m.label}`).join(" · ")})`,
      tag: "SCHÉMA À LÉGENDER",
      documentId: doc.id,
      fileName: doc.fileName,
      pageNumber: occ.pageNumber,
      ueId,
      cardFormat: "IMAGE_OCCLUSION",
      imageUrl: occ.imageUrl,
      occlusionMasks: masks,
    });

    questions.push({
      id: `luna-occ-q-${occ.id.slice(0, 8)}`,
      type: "IMAGE_OCCLUSION",
      ueId,
      ueCode,
      ueTitle: doc.chapter.ue.title,
      chapterTitle: doc.title,
      documentId: doc.id,
      documentTitle: doc.title,
      fileName: doc.fileName,
      pageNumber: occ.pageNumber,
      prompt: `Légendez ce schéma : ${occ.title} (P.${occ.pageNumber})`,
      explanation:
        occ.globalExplanation ||
        masks.map((m) => `#${m.index} : ${m.label}`).join(" · "),
      generatedByAi: true,
      imageUrl: occ.imageUrl,
      masks,
      showWordBank: true,
    });
  }

  const sources = [
    {
      documentId: doc.id,
      documentTitle: doc.title,
      fileName: doc.fileName,
      pageNumber: 1,
      ueId,
      ueCode,
      label: `${ueCode} · ${doc.title}`,
    },
  ];

  const upsertPublicArtifact = async (
    kind: "SUMMARY" | "FLASHCARDS" | "QUIZ",
    title: string,
    payload: unknown
  ) => {
    const existing = await prisma.studyArtifact.findFirst({
      where: { documentId: doc.id, kind, isPublic: true },
      orderBy: { createdAt: "desc" },
      select: { id: true },
    });
    const json = JSON.stringify(payload);
    if (existing) {
      await prisma.studyArtifact.update({
        where: { id: existing.id },
        data: { title, contentJson: json, createdAt: new Date() },
      });
      invalidateStudioArtifactCache(existing.id);
    } else {
      const created = await prisma.studyArtifact.create({
        data: {
          userId: doc.authorId,
          ueId,
          documentId: doc.id,
          kind,
          title,
          contentJson: json,
          isPublic: true,
        },
        select: { id: true },
      });
      invalidateStudioArtifactCache(created.id);
    }
  };

  if (sections.length > 0) {
    await upsertPublicArtifact("SUMMARY", `Fiche · ${doc.title}`, {
      kind: "SUMMARY",
      pipeline: LUNA_PIPELINE_VERSION,
      overview: `Synthèse vétérinaire complète (${sections.length} chapitres, ${assets.filter((a) => a.assetType !== "decoratif_a_ignorer").length} illustrations intégrées).`,
      sections,
      keyConcepts: keyConcepts.slice(0, 60),
      examPitfalls: Array.from(examPitfallsSet).slice(0, 25),
      sources,
    });
  }

  if (cards.length > 0) {
    await upsertPublicArtifact("FLASHCARDS", `Flashcards · ${doc.title}`, {
      kind: "FLASHCARDS",
      cards,
      sources,
    });
  }

  if (questions.length > 0) {
    await upsertPublicArtifact("QUIZ", `Quiz & Cas · ${doc.title}`, {
      kind: "QUIZ",
      questions,
      sources,
    });
  }

  // Mark document indexed if it isn't already so it counts as complete in ARA
  await prisma.document.update({
    where: { id: doc.id },
    data: { isIndexed: true },
  });
}

async function processSingleDocumentStandard(params: {
  jobId: string;
  runId: string;
  doc: Awaited<ReturnType<typeof resolveTargetDocuments>>[number];
  settings: SystemSettings;
}): Promise<{
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  costUsd: number;
}> {
  const { jobId, doc, settings } = params;
  const rows = await prisma.$queryRaw<
    Array<{ checkpointJson: string; promptTokens: number; cachedTokens: number; completionTokens: number; costUsd: number }>
  >`
    SELECT "checkpointJson", "promptTokens", "cachedTokens", "completionTokens", "costUsd"
    FROM "NightDocumentJob" WHERE "id" = ${jobId} LIMIT 1
  `;
  let checkpoint: JobCheckpoint = {};
  try {
    checkpoint = JSON.parse(rows[0]?.checkpointJson || "{}") as JobCheckpoint;
  } catch {
    checkpoint = {};
  }
  let pTok = Number(rows[0]?.promptTokens || 0);
  let cTok = Number(rows[0]?.cachedTokens || 0);
  let oTok = Number(rows[0]?.completionTokens || 0);
  let usd = Number(rows[0]?.costUsd || 0);

  const saveJobState = async (stage: string, lastError?: string | null) => {
    await prisma.$executeRaw`
      UPDATE "NightDocumentJob"
      SET "stage" = ${stage},
          "checkpointJson" = ${JSON.stringify(checkpoint)},
          "promptTokens" = ${pTok},
          "cachedTokens" = ${cTok},
          "completionTokens" = ${oTok},
          "costUsd" = ${usd},
          "lastError" = ${lastError ?? null},
          "updatedAt" = CURRENT_TIMESTAMP
      WHERE "id" = ${jobId}
    `;
  };

  // Stage 1: Local asset extraction & filtering (0$)
  await saveJobState("LOCAL_EXTRACT");
  const { pages, assets } = await getDocumentFullPagesAndAssets(doc);
  checkpoint.assetsExtracted = true;
  checkpoint.pages = pages;

  // Stage 2: Qualify visual assets + Set-of-Mark occlusion via gpt-6-luna
  await saveJobState("VISION_QUALIFY_SOM");
  const pageTextMap = new Map<number, string>();
  for (const p of pages) {
    pageTextMap.set(p.pageNumber, p.text);
  }

  const qualifiedAssets: StoredVisualAsset[] = [];
  for (const asset of assets) {
    if (asset.qualifiedByModel && asset.assetType !== "unqualified") {
      qualifiedAssets.push(asset);
      continue;
    }
    const res = await qualifyAndDetectSomStandard({
      docTitle: doc.title,
      ueId: doc.chapter.ue.id,
      asset,
      pageContextText: pageTextMap.get(asset.pageNumber) || "",
      settings,
    });
    pTok += res.usage.promptTokens;
    cTok += res.usage.cachedTokens;
    oTok += res.usage.completionTokens;
    usd = Number((usd + res.usage.costUsd).toFixed(6));
    qualifiedAssets.push(res.asset);
  }
  checkpoint.assetsQualified = true;

  // Stage 3: Short-context 12-page windows (checkpointed per window for safe resume)
  await saveJobState("TEXT_WINDOWS");
  const windows = buildShortContextPageWindows(pages);
  checkpoint.windowResults = checkpoint.windowResults || {};

  const orderedWinResults: Array<{ pageRange: string; data: LunaWindowResponse }> = [];
  for (const win of windows) {
    const wKey = String(win.windowIndex);
    if (checkpoint.windowResults[wKey]) {
      orderedWinResults.push({
        pageRange: win.pageRange,
        data: checkpoint.windowResults[wKey],
      });
      continue;
    }

    const assetsInWindow = qualifiedAssets.filter(
      (a) =>
        a.assetType !== "decoratif_a_ignorer" &&
        a.pageNumber >= win.startPage &&
        a.pageNumber <= win.endPage
    );

    const spec = buildWindowRequestSpec({
      customId: `win-${jobId}-${wKey}`,
      docTitle: doc.title,
      ueCode: doc.chapter.ue.code,
      ueTitle: doc.chapter.ue.title,
      win,
      assetsInWindow,
    });

    const aiRes = await callAzureLunaStructured<LunaWindowResponse>({
      systemPrompt: spec.systemPrompt,
      userContent: spec.userContent,
      schemaName: spec.schemaName,
      schema: spec.schema,
      settings,
      maxCompletionTokens: spec.maxCompletionTokens,
      temperature: spec.temperature,
    });

    pTok += aiRes.usage.promptTokens;
    cTok += aiRes.usage.cachedTokens;
    oTok += aiRes.usage.completionTokens;
    usd = Number((usd + aiRes.usage.costUsd).toFixed(6));

    checkpoint.windowResults[wKey] = aiRes.data;
    orderedWinResults.push({ pageRange: win.pageRange, data: aiRes.data });
    await saveJobState("TEXT_WINDOWS");
  }

  // Stage 4: Consolidate document into StudyArtifact + Occlusion cards/questions
  await saveJobState("CONSOLIDATE");
  await consolidateAndSaveDocumentArtifacts({
    doc,
    winResults: orderedWinResults,
    assets: qualifiedAssets,
  });

  await saveJobState("COMPLETED", null);
  return {
    promptTokens: pTok,
    cachedTokens: cTok,
    completionTokens: oTok,
    costUsd: usd,
  };
}

/**
 * Starts an Azure AI Foundry run (Standard for 2-PDF witness test / single course, or Global Batch -50%).
 * Strict double-guard: ENABLE_NIGHT_GENERATION === "true" AND settings.nightGenEnabled === true.
 */
export async function startAzureNightRun(params: {
  mode: "STANDARD" | "BATCH";
  scope: NightAuditScope;
  ueId?: string;
  documentIds?: string[];
  forceReprocess?: boolean;
}): Promise<{ runId: string; skipped: boolean; message: string }> {
  await ensureNightBatchSchema();
  const cfg = getAzureFoundryConfig();
  if (!cfg.envGuardEnabled) {
    throw new Error(
      "Accès verrouillé par l'environnement serveur (ENABLE_NIGHT_GENERATION != true)."
    );
  }
  const settings = await getSystemSettings();
  if (!settings.nightGenEnabled) {
    throw new Error(
      "Accès Génération de Nuit désactivé par le toggle administrateur."
    );
  }
  if (!cfg.endpoint || !cfg.apiKey) {
    throw new Error(
      "Variables Azure manquantes (AZURE_OPENAI_ENDPOINT / AZURE_OPENAI_API_KEY)."
    );
  }

  const audit = await runLocalPdfAudit({
    scope: params.scope,
    ueId: params.ueId,
    documentIds: params.documentIds,
    forceReprocess: params.forceReprocess,
  });

  if (audit.pendingDocs === 0) {
    return {
      runId: "",
      skipped: true,
      message: `Tous les cours ciblés (${audit.skippedIdempotentDocs}) sont déjà à jour en cache SHA-256 (0 $ dépensé).`,
    };
  }

  const runId = `nbr-${crypto.randomUUID()}`;
  const provider = params.mode === "BATCH" ? "AZURE_BATCH" : "AZURE_STANDARD";
  const targetDocIdsJson = JSON.stringify(params.documentIds || []);
  const estCost =
    params.mode === "BATCH" ? audit.estBatchCostUsd : audit.estStandardCostUsd;

  await prisma.$executeRaw`
    INSERT INTO "NightBatchRun" (
      "id", "provider", "scope", "targetUeId", "targetDocIdsJson",
      "status", "totalDocs", "skippedDocs", "estimatedCostUsd"
    )
    VALUES (
      ${runId}, ${provider}, ${params.scope}, ${params.ueId || null}, ${targetDocIdsJson},
      'RUNNING', ${audit.pendingDocs}, ${audit.skippedIdempotentDocs}, ${estCost}
    )
  `;

  const pendingAuditDocs = audit.docs.filter((d) => !d.alreadyProcessed);
  const jobIdsByDoc = new Map<string, string>();
  for (const ad of pendingAuditDocs) {
    const jobId = `ndj-${crypto.randomUUID()}`;
    jobIdsByDoc.set(ad.documentId, jobId);
    await prisma.$executeRaw`
      INSERT INTO "NightDocumentJob" (
        "id", "runId", "documentId", "fileSha256", "pipelineVersion", "mode", "stage"
      )
      VALUES (
        ${jobId}, ${runId}, ${ad.documentId}, ${ad.fileSha256},
        ${LUNA_PIPELINE_VERSION}, ${params.mode}, 'PENDING'
      )
    `;
  }

  if (params.mode === "STANDARD") {
    void executeStandardRunInBackground(runId).catch((err) => {
      console.error(`[AzureNightRun] Run ${runId} failed:`, err);
    });
    return {
      runId,
      skipped: false,
      message: `Lot Standard démarré sur ${audit.pendingDocs} cours (coût estimé ~$${estCost.toFixed(4)}).`,
    };
  }

  // Global Batch mode: extract local assets + build Pass 1 (vision qualification + SoM requests)
  await submitAzureBatchPass1(runId);
  return {
    runId,
    skipped: false,
    message: `Global Batch (-50 %) soumis sur ${audit.pendingDocs} cours (Passe 1 Visuelle envoyée, coût estimé ~$${estCost.toFixed(4)}).`,
  };
}

async function refreshRunCounters(runId: string): Promise<void> {
  const jobs = await prisma.$queryRaw<
    Array<{
      stage: string;
      promptTokens: number;
      cachedTokens: number;
      completionTokens: number;
      costUsd: number;
    }>
  >`
    SELECT "stage", "promptTokens", "cachedTokens", "completionTokens", "costUsd"
    FROM "NightDocumentJob" WHERE "runId" = ${runId}
  `;

  let completed = 0;
  let failed = 0;
  let pTok = 0;
  let cTok = 0;
  let oTok = 0;
  let usd = 0;

  for (const j of jobs) {
    if (j.stage === "COMPLETED") completed += 1;
    else if (j.stage === "FAILED") failed += 1;
    pTok += Number(j.promptTokens || 0);
    cTok += Number(j.cachedTokens || 0);
    oTok += Number(j.completionTokens || 0);
    usd += Number(j.costUsd || 0);
  }

  await prisma.$executeRaw`
    UPDATE "NightBatchRun"
    SET "completedDocs" = ${completed},
        "failedDocs" = ${failed},
        "promptTokens" = ${pTok},
        "cachedTokens" = ${cTok},
        "completionTokens" = ${oTok},
        "actualCostUsd" = ${Number(usd.toFixed(6))}
    WHERE "id" = ${runId}
  `;
}

export async function executeStandardRunInBackground(runId: string): Promise<void> {
  if (globalForBatchLock.__araAzureStandardRunActive) return;
  globalForBatchLock.__araAzureStandardRunActive = true;

  try {
    const [settings, jobs] = await Promise.all([
      getSystemSettings(),
      prisma.$queryRaw<Array<{ id: string; documentId: string; stage: string }>>`
        SELECT "id", "documentId", "stage"
        FROM "NightDocumentJob"
        WHERE "runId" = ${runId} AND "stage" NOT IN ('COMPLETED', 'SKIPPED_IDEMPOTENT')
      `,
    ]);

    const docIds = jobs.map((j) => j.documentId);
    const docs = await resolveTargetDocuments({
      scope: "SAMPLE_DOCS",
      documentIds: docIds,
    });
    const docMap = new Map(docs.map((d) => [d.id, d]));

    for (const job of jobs) {
      const runCheck = await prisma.$queryRaw<Array<{ status: string }>>`
        SELECT "status" FROM "NightBatchRun" WHERE "id" = ${runId} LIMIT 1
      `;
      if (runCheck[0]?.status === "CANCELLED") break;

      const doc = docMap.get(job.documentId);
      if (!doc) continue;

      try {
        await processSingleDocumentStandard({
          jobId: job.id,
          runId,
          doc,
          settings,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await prisma.$executeRaw`
          UPDATE "NightDocumentJob"
          SET "stage" = 'FAILED', "lastError" = ${msg.slice(0, 600)}, "updatedAt" = CURRENT_TIMESTAMP
          WHERE "id" = ${job.id}
        `;
      }
      await refreshRunCounters(runId);
    }

    const finalJobs = await prisma.$queryRaw<Array<{ stage: string }>>`
      SELECT "stage" FROM "NightDocumentJob" WHERE "runId" = ${runId}
    `;
    const anyFailed = finalJobs.some((j) => j.stage === "FAILED");
    const runStatus = await prisma.$queryRaw<Array<{ status: string }>>`
      SELECT "status" FROM "NightBatchRun" WHERE "id" = ${runId} LIMIT 1
    `;
    if (runStatus[0]?.status !== "CANCELLED") {
      await prisma.$executeRaw`
        UPDATE "NightBatchRun"
        SET "status" = ${anyFailed ? "PARTIAL_ERROR" : "COMPLETED"},
            "completedAt" = CURRENT_TIMESTAMP
        WHERE "id" = ${runId}
      `;
    }
  } finally {
    globalForBatchLock.__araAzureStandardRunActive = false;
  }
}

async function submitAzureBatchPass1(runId: string): Promise<void> {
  const jobs = await prisma.$queryRaw<Array<{ id: string; documentId: string }>>`
    SELECT "id", "documentId" FROM "NightDocumentJob"
    WHERE "runId" = ${runId} AND "stage" = 'PENDING'
  `;
  const docs = await resolveTargetDocuments({
    scope: "SAMPLE_DOCS",
    documentIds: jobs.map((j) => j.documentId),
  });
  const docMap = new Map(docs.map((d) => [d.id, d]));
  const requests: AzureBatchRequestSpec[] = [];

  for (const job of jobs) {
    const doc = docMap.get(job.documentId);
    if (!doc) continue;

    await prisma.$executeRaw`
      UPDATE "NightDocumentJob" SET "stage" = 'LOCAL_EXTRACT', "updatedAt" = CURRENT_TIMESTAMP
      WHERE "id" = ${job.id}
    `;
    const { pages, assets } = await getDocumentFullPagesAndAssets(doc);
    const pageTextMap = new Map<number, string>();
    for (const p of pages) pageTextMap.set(p.pageNumber, p.text);

    for (const asset of assets) {
      const imgBuf = await readAssetBufferFromDisk(doc.id, asset.fileName);
      if (!imgBuf) continue;

      const base64DataUrl = `data:${asset.mimeType};base64,${imgBuf.toString("base64")}`;
      requests.push(
        buildQualifyAssetRequestSpec({
          customId: `qual::${job.id}::${asset.id}`,
          docTitle: doc.title,
          asset,
          pageContextText: pageTextMap.get(asset.pageNumber) || "",
          imageBase64DataUrl: base64DataUrl,
        })
      );

      // Prepare SoM request upfront if OCR/vector found >= 2 text boxes so Pass 1 executes in 1 wave
      if (asset.rawTextBoxes.length >= 2) {
        const somBuf = await renderSetOfMarkOverlayBuffer(
          imgBuf,
          asset.width,
          asset.height,
          asset.rawTextBoxes
        );
        requests.push(
          buildSetOfMarkRequestSpec({
            customId: `som::${job.id}::${asset.id}`,
            docTitle: doc.title,
            asset,
            pageContextText: pageTextMap.get(asset.pageNumber) || "",
            somAnnotatedBase64DataUrl: `data:image/webp;base64,${somBuf.toString("base64")}`,
          })
        );
      }
    }

    const checkpoint: JobCheckpoint = {
      assetsExtracted: true,
      pages,
      windowSpecs: buildShortContextPageWindows(pages),
      windowResults: {},
    };
    await prisma.$executeRaw`
      UPDATE "NightDocumentJob"
      SET "stage" = 'VISION_QUALIFY_SOM',
          "checkpointJson" = ${JSON.stringify(checkpoint)},
          "updatedAt" = CURRENT_TIMESTAMP
      WHERE "id" = ${job.id}
    `;
  }

  if (requests.length === 0) {
    await submitAzureBatchPass2(runId);
    return;
  }

  const batchDir = path.join(getUploadDir(), "_batches", runId);
  const chunks = await buildAndSubmitAzureBatchChunks({
    runId,
    phase: "PASS1_VISION",
    requests,
    batchWorkDir: batchDir,
  });

  await prisma.$executeRaw`
    UPDATE "NightBatchRun"
    SET "status" = 'BATCH_PASS1_SUBMITTED',
        "azureBatchesJson" = ${JSON.stringify(chunks)}
    WHERE "id" = ${runId}
  `;
}

async function submitAzureBatchPass2(runId: string): Promise<void> {
  const jobs = await prisma.$queryRaw<
    Array<{ id: string; documentId: string; checkpointJson: string }>
  >`
    SELECT "id", "documentId", "checkpointJson" FROM "NightDocumentJob"
    WHERE "runId" = ${runId} AND "stage" IN ('VISION_QUALIFY_SOM', 'PENDING')
  `;
  const docs = await resolveTargetDocuments({
    scope: "SAMPLE_DOCS",
    documentIds: jobs.map((j) => j.documentId),
  });
  const docMap = new Map(docs.map((d) => [d.id, d]));
  const requests: AzureBatchRequestSpec[] = [];

  for (const job of jobs) {
    const doc = docMap.get(job.documentId);
    if (!doc) continue;
    let cp: JobCheckpoint = {};
    try {
      cp = JSON.parse(job.checkpointJson || "{}") as JobCheckpoint;
    } catch {
      cp = {};
    }

    const assetRows = await prisma.$queryRaw<
      Array<{
        id: string;
        pageNumber: number;
        fileName: string;
        imageUrl: string;
        mimeType: string;
        width: number;
        height: number;
        byteSize: number;
        md5Hash: string;
        dHash64: string;
        assetType: string;
        caption: string;
        isOcclusionCandidate: boolean;
        rawTextBoxesJson: string;
        qualifiedByModel: string | null;
      }>
    >`
      SELECT "id", "pageNumber", "fileName", "imageUrl", "mimeType", "width", "height",
             "byteSize", "md5Hash", "dHash64", "assetType", "caption",
             "isOcclusionCandidate", "rawTextBoxesJson", "qualifiedByModel"
      FROM "CourseVisualAsset"
      WHERE "documentId" = ${doc.id} AND "assetType" != 'decoratif_a_ignorer'
    `;

    const qualifiedAssets: StoredVisualAsset[] = assetRows.map((a) => ({
      id: a.id,
      documentId: doc.id,
      pageNumber: Number(a.pageNumber),
      fileName: a.fileName,
      imageUrl: a.imageUrl,
      mimeType: a.mimeType,
      width: Number(a.width),
      height: Number(a.height),
      byteSize: Number(a.byteSize),
      md5Hash: a.md5Hash,
      dHash64: a.dHash64,
      assetType: a.assetType as StoredVisualAsset["assetType"],
      caption: a.caption || "",
      isOcclusionCandidate: Boolean(a.isOcclusionCandidate),
      rawTextBoxes: [],
      qualifiedByModel: a.qualifiedByModel,
    }));

    const windows = cp.windowSpecs || buildShortContextPageWindows(cp.pages || []);
    cp.windowSpecs = windows;

    for (const win of windows) {
      const assetsInWindow = qualifiedAssets.filter(
        (a) => a.pageNumber >= win.startPage && a.pageNumber <= win.endPage
      );
      requests.push(
        buildWindowRequestSpec({
          customId: `win::${job.id}::${win.windowIndex}`,
          docTitle: doc.title,
          ueCode: doc.chapter.ue.code,
          ueTitle: doc.chapter.ue.title,
          win,
          assetsInWindow,
        })
      );
    }

    await prisma.$executeRaw`
      UPDATE "NightDocumentJob"
      SET "stage" = 'TEXT_WINDOWS',
          "checkpointJson" = ${JSON.stringify(cp)},
          "updatedAt" = CURRENT_TIMESTAMP
      WHERE "id" = ${job.id}
    `;
  }

  if (requests.length === 0) {
    await prisma.$executeRaw`
      UPDATE "NightBatchRun" SET "status" = 'COMPLETED', "completedAt" = CURRENT_TIMESTAMP
      WHERE "id" = ${runId}
    `;
    return;
  }

  const runRow = await prisma.$queryRaw<Array<{ azureBatchesJson: string }>>`
    SELECT "azureBatchesJson" FROM "NightBatchRun" WHERE "id" = ${runId} LIMIT 1
  `;
  let prevBatches: AzureSubmittedBatchChunk[] = [];
  try {
    prevBatches = JSON.parse(runRow[0]?.azureBatchesJson || "[]");
  } catch {
    prevBatches = [];
  }

  const batchDir = path.join(getUploadDir(), "_batches", runId);
  const pass2Chunks = await buildAndSubmitAzureBatchChunks({
    runId,
    phase: "PASS2_TEXT",
    requests,
    batchWorkDir: batchDir,
  });

  await prisma.$executeRaw`
    UPDATE "NightBatchRun"
    SET "status" = 'BATCH_PASS2_SUBMITTED',
        "azureBatchesJson" = ${JSON.stringify([...prevBatches, ...pass2Chunks])}
    WHERE "id" = ${runId}
  `;
}

/**
 * Lightweight DB-backed Azure Batch poller called by server.ts every 60s or manually from /admin/CLI.
 */
export async function tickActiveAzureBatchRuns(): Promise<number> {
  if (globalForBatchLock.__araAzureNightPollLock) return 0;
  const cfg = getAzureFoundryConfig();
  if (!cfg.envGuardEnabled || !cfg.endpoint || !cfg.apiKey) return 0;

  globalForBatchLock.__araAzureNightPollLock = true;
  let progressed = 0;

  try {
    await ensureNightBatchSchema();
    const settings = await getSystemSettings();

    const activeRuns = await prisma.$queryRaw<
      Array<{
        id: string;
        status: string;
        azureBatchesJson: string;
        fallbackStandardOnBatchError: boolean;
      }>
    >`
      SELECT "id", "status", "azureBatchesJson", "fallbackStandardOnBatchError"
      FROM "NightBatchRun"
      WHERE "status" IN ('BATCH_PASS1_SUBMITTED', 'BATCH_PASS2_SUBMITTED')
      ORDER BY "startedAt" ASC
    `;

    for (const run of activeRuns) {
      let chunks: AzureSubmittedBatchChunk[] = [];
      try {
        chunks = JSON.parse(run.azureBatchesJson || "[]");
      } catch {
        chunks = [];
      }

      const targetPhase =
        run.status === "BATCH_PASS1_SUBMITTED" ? "PASS1_VISION" : "PASS2_TEXT";
      const phaseChunks = chunks.filter((c) => c.phase === targetPhase);
      if (phaseChunks.length === 0) continue;

      let allTerminal = true;
      for (const ch of phaseChunks) {
        if (["completed", "failed", "expired", "cancelled"].includes(ch.status)) {
          continue;
        }
        const st = await pollAzureBatchStatus(ch.batchId);
        ch.status = st.status;
        ch.outputFileId = st.outputFileId;
        ch.errorFileId = st.errorFileId;
        ch.processedRequests = st.completed;
        ch.failedRequests = st.failed;
        if (!["completed", "failed", "expired", "cancelled"].includes(st.status)) {
          allTerminal = false;
        }
      }

      await prisma.$executeRaw`
        UPDATE "NightBatchRun" SET "azureBatchesJson" = ${JSON.stringify(chunks)}
        WHERE "id" = ${run.id}
      `;

      if (!allTerminal) continue;
      progressed += 1;

      // Download all lines from output files
      const allLines = [];
      for (const ch of phaseChunks) {
        if (ch.outputFileId) {
          const lines = await downloadAzureBatchFileLines(ch.outputFileId);
          allLines.push(...lines);
        }
      }

      if (targetPhase === "PASS1_VISION") {
        // Apply asset qualifications first, then Set-of-Mark masks for valid candidates
        const somMap = new Map<string, { raw: string; usage?: { promptTokens: number; cachedTokens: number; completionTokens: number } }>();
        const qualifiedCandidateAssetIds = new Set<string>();

        for (const line of allLines) {
          if (!line.contentRaw) continue;
          if (line.customId.startsWith("qual::")) {
            const [, jobId, assetId] = line.customId.split("::");
            try {
              const qual = JSON.parse(line.contentRaw) as SomQualificationResponse;
              const isOcc = Boolean(
                qual.is_occlusion_candidate && qual.type !== "decoratif_a_ignorer"
              );
              if (isOcc) qualifiedCandidateAssetIds.add(assetId);
              await prisma.$executeRaw`
                UPDATE "CourseVisualAsset"
                SET "assetType" = ${qual.type},
                    "caption" = ${(qual.caption || "").trim()},
                    "isOcclusionCandidate" = ${isOcc},
                    "qualifiedByModel" = 'gpt-6-luna-batch'
                WHERE "id" = ${assetId}
              `;
              if (line.usage && jobId) {
                const usd = calculateAzureCostUsd({
                  mode: "BATCH",
                  promptTokens: line.usage.promptTokens,
                  cachedTokens: line.usage.cachedTokens,
                  completionTokens: line.usage.completionTokens,
                  settings,
                });
                await prisma.$executeRaw`
                  UPDATE "NightDocumentJob"
                  SET "promptTokens" = "promptTokens" + ${line.usage.promptTokens},
                      "cachedTokens" = "cachedTokens" + ${line.usage.cachedTokens},
                      "completionTokens" = "completionTokens" + ${line.usage.completionTokens},
                      "costUsd" = "costUsd" + ${usd}
                  WHERE "id" = ${jobId}
                `;
              }
            } catch {
              // Skip malformed item
            }
          } else if (line.customId.startsWith("som::")) {
            somMap.set(line.customId, {
              raw: line.contentRaw,
              usage: line.usage,
            });
          }
        }

        for (const [cid, entry] of Array.from(somMap.entries())) {
          const [, jobId, assetId] = cid.split("::");
          if (!qualifiedCandidateAssetIds.has(assetId)) continue;
          try {
            const som = JSON.parse(entry.raw) as SomOcclusionResponse;
            const aRows = await prisma.$queryRaw<
              Array<{
                id: string;
                documentId: string;
                pageNumber: number;
                fileName: string;
                imageUrl: string;
                mimeType: string;
                width: number;
                height: number;
                byteSize: number;
                md5Hash: string;
                dHash64: string;
                caption: string;
                rawTextBoxesJson: string;
              }>
            >`
              SELECT "id", "documentId", "pageNumber", "fileName", "imageUrl", "mimeType",
                     "width", "height", "byteSize", "md5Hash", "dHash64", "caption", "rawTextBoxesJson"
              FROM "CourseVisualAsset" WHERE "id" = ${assetId} LIMIT 1
            `;
            const aRow = aRows[0];
            if (!aRow) continue;
            const rawBoxes = JSON.parse(aRow.rawTextBoxesJson || "[]");
            const masks = computeOcclusionMasksFromSomResult(rawBoxes, som);
            if (masks.length >= 2) {
              const docRow = await prisma.document.findUnique({
                where: { id: aRow.documentId },
                select: { title: true, chapter: { select: { ueId: true } } },
              });
              await persistCourseOcclusionSchema({
                documentId: aRow.documentId,
                ueId: docRow?.chapter.ueId || "",
                asset: {
                  ...aRow,
                  assetType: "schema_a_legender",
                  isOcclusionCandidate: true,
                  rawTextBoxes: rawBoxes,
                  qualifiedByModel: "gpt-6-luna-batch",
                },
                title: som.title || aRow.caption || docRow?.title || "Schéma",
                globalExplanation: som.global_explanation || "",
                masks,
              });
            }
            if (entry.usage && jobId) {
              const usd = calculateAzureCostUsd({
                mode: "BATCH",
                promptTokens: entry.usage.promptTokens,
                cachedTokens: entry.usage.cachedTokens,
                completionTokens: entry.usage.completionTokens,
                settings,
              });
              await prisma.$executeRaw`
                UPDATE "NightDocumentJob"
                SET "promptTokens" = "promptTokens" + ${entry.usage.promptTokens},
                    "cachedTokens" = "cachedTokens" + ${entry.usage.cachedTokens},
                    "completionTokens" = "completionTokens" + ${entry.usage.completionTokens},
                    "costUsd" = "costUsd" + ${usd}
                WHERE "id" = ${jobId}
              `;
            }
          } catch {
            // Skip malformed SoM result
          }
        }

        await refreshRunCounters(run.id);
        await submitAzureBatchPass2(run.id);
      } else {
        // PASS2_TEXT complete: save window results to checkpoints and consolidate
        const byJob = new Map<
          string,
          Map<number, { data: LunaWindowResponse; usage?: { promptTokens: number; cachedTokens: number; completionTokens: number } }>
        >();
        for (const line of allLines) {
          if (!line.contentRaw || !line.customId.startsWith("win::")) continue;
          const [, jobId, winIdxStr] = line.customId.split("::");
          const winIdx = Number.parseInt(winIdxStr, 10);
          if (!jobId || !Number.isFinite(winIdx)) continue;
          try {
            const parsed = JSON.parse(line.contentRaw) as LunaWindowResponse;
            const inner = byJob.get(jobId) || new Map();
            inner.set(winIdx, { data: parsed, usage: line.usage });
            byJob.set(jobId, inner);
          } catch {
            // Skip malformed JSON
          }
        }

        await prisma.$executeRaw`
          UPDATE "NightBatchRun" SET "status" = 'CONSOLIDATING' WHERE "id" = ${run.id}
        `;

        const jobs = await prisma.$queryRaw<
          Array<{ id: string; documentId: string; checkpointJson: string }>
        >`
          SELECT "id", "documentId", "checkpointJson" FROM "NightDocumentJob"
          WHERE "runId" = ${run.id} AND "stage" = 'TEXT_WINDOWS'
        `;
        const docs = await resolveTargetDocuments({
          scope: "SAMPLE_DOCS",
          documentIds: jobs.map((j) => j.documentId),
        });
        const docMap = new Map(docs.map((d) => [d.id, d]));

        for (const job of jobs) {
          const doc = docMap.get(job.documentId);
          if (!doc) continue;

          try {
            const cp = JSON.parse(job.checkpointJson || "{}") as JobCheckpoint;
            const windows = cp.windowSpecs || [];
            const jobOutputs = byJob.get(job.id);
            cp.windowResults = cp.windowResults || {};

            let pAdd = 0;
            let cAdd = 0;
            let oAdd = 0;
            let usdAdd = 0;

            const assetRows = await prisma.$queryRaw<
              Array<{
                id: string;
                pageNumber: number;
                fileName: string;
                imageUrl: string;
                mimeType: string;
                width: number;
                height: number;
                byteSize: number;
                md5Hash: string;
                dHash64: string;
                assetType: string;
                caption: string;
                isOcclusionCandidate: boolean;
                qualifiedByModel: string | null;
              }>
            >`
              SELECT "id", "pageNumber", "fileName", "imageUrl", "mimeType", "width", "height",
                     "byteSize", "md5Hash", "dHash64", "assetType", "caption",
                     "isOcclusionCandidate", "qualifiedByModel"
              FROM "CourseVisualAsset" WHERE "documentId" = ${doc.id}
            `;

            const assets: StoredVisualAsset[] = assetRows.map((a) => ({
              ...a,
              documentId: doc.id,
              assetType: a.assetType as StoredVisualAsset["assetType"],
              rawTextBoxes: [],
            }));

            const orderedWinResults: Array<{
              pageRange: string;
              data: LunaWindowResponse;
            }> = [];

            for (const win of windows) {
              const outEntry = jobOutputs?.get(win.windowIndex);
              if (outEntry) {
                cp.windowResults[String(win.windowIndex)] = outEntry.data;
                orderedWinResults.push({
                  pageRange: win.pageRange,
                  data: outEntry.data,
                });
                if (outEntry.usage) {
                  pAdd += outEntry.usage.promptTokens;
                  cAdd += outEntry.usage.cachedTokens;
                  oAdd += outEntry.usage.completionTokens;
                  usdAdd += calculateAzureCostUsd({
                    mode: "BATCH",
                    promptTokens: outEntry.usage.promptTokens,
                    cachedTokens: outEntry.usage.cachedTokens,
                    completionTokens: outEntry.usage.completionTokens,
                    settings,
                  });
                }
              } else if (run.fallbackStandardOnBatchError) {
                // Automatic Global Standard fallback for any single window dropped by Batch
                const assetsInWindow = assets.filter(
                  (a) =>
                    a.assetType !== "decoratif_a_ignorer" &&
                    a.pageNumber >= win.startPage &&
                    a.pageNumber <= win.endPage
                );
                const spec = buildWindowRequestSpec({
                  customId: `win-fb-${job.id}-${win.windowIndex}`,
                  docTitle: doc.title,
                  ueCode: doc.chapter.ue.code,
                  ueTitle: doc.chapter.ue.title,
                  win,
                  assetsInWindow,
                });
                const stdRes = await callAzureLunaStructured<LunaWindowResponse>({
                  systemPrompt: spec.systemPrompt,
                  userContent: spec.userContent,
                  schemaName: spec.schemaName,
                  schema: spec.schema,
                  settings,
                  maxCompletionTokens: spec.maxCompletionTokens,
                  temperature: spec.temperature,
                });
                cp.windowResults[String(win.windowIndex)] = stdRes.data;
                orderedWinResults.push({
                  pageRange: win.pageRange,
                  data: stdRes.data,
                });
                pAdd += stdRes.usage.promptTokens;
                cAdd += stdRes.usage.cachedTokens;
                oAdd += stdRes.usage.completionTokens;
                usdAdd += stdRes.usage.costUsd;
              }
            }

            await consolidateAndSaveDocumentArtifacts({
              doc,
              winResults: orderedWinResults,
              assets,
            });

            await prisma.$executeRaw`
              UPDATE "NightDocumentJob"
              SET "stage" = 'COMPLETED',
                  "checkpointJson" = ${JSON.stringify(cp)},
                  "promptTokens" = "promptTokens" + ${pAdd},
                  "cachedTokens" = "cachedTokens" + ${cAdd},
                  "completionTokens" = "completionTokens" + ${oAdd},
                  "costUsd" = "costUsd" + ${usdAdd},
                  "lastError" = NULL,
                  "updatedAt" = CURRENT_TIMESTAMP
              WHERE "id" = ${job.id}
            `;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            await prisma.$executeRaw`
              UPDATE "NightDocumentJob"
              SET "stage" = 'FAILED', "lastError" = ${msg.slice(0, 600)}, "updatedAt" = CURRENT_TIMESTAMP
              WHERE "id" = ${job.id}
            `;
          }
        }

        await refreshRunCounters(run.id);
        const remainingFailed = await prisma.$queryRaw<Array<{ cnt: number }>>`
          SELECT COUNT(*)::int AS cnt FROM "NightDocumentJob"
          WHERE "runId" = ${run.id} AND "stage" = 'FAILED'
        `;
        await prisma.$executeRaw`
          UPDATE "NightBatchRun"
          SET "status" = ${Number(remainingFailed[0]?.cnt || 0) > 0 ? "PARTIAL_ERROR" : "COMPLETED"},
              "completedAt" = CURRENT_TIMESTAMP
          WHERE "id" = ${run.id}
        `;
      }
    }
  } finally {
    globalForBatchLock.__araAzureNightPollLock = false;
  }

  return progressed;
}

export async function resumeNightBatchRun(runId: string): Promise<string> {
  await ensureNightBatchSchema();
  const rows = await prisma.$queryRaw<
    Array<{ id: string; provider: string; status: string }>
  >`
    SELECT "id", "provider", "status" FROM "NightBatchRun" WHERE "id" = ${runId} LIMIT 1
  `;
  const run = rows[0];
  if (!run) throw new Error("Lot introuvable.");

  if (run.provider === "AZURE_STANDARD" || run.status === "PARTIAL_ERROR") {
    await prisma.$executeRaw`
      UPDATE "NightDocumentJob" SET "stage" = 'TEXT_WINDOWS', "lastError" = NULL
      WHERE "runId" = ${runId} AND "stage" = 'FAILED'
    `;
    await prisma.$executeRaw`
      UPDATE "NightBatchRun" SET "status" = 'RUNNING', "completedAt" = NULL
      WHERE "id" = ${runId}
    `;
    void executeStandardRunInBackground(runId);
    return "Reprise des cours en erreur lancée en mode Standard.";
  }

  const progressed = await tickActiveAzureBatchRuns();
  return progressed > 0
    ? "Batch avancé d'une étape."
    : "Batch toujours en cours côté Azure (rafraîchissement effectué).";
}

export async function getNightBatchDashboardState() {
  await ensureNightBatchSchema();
  const [settings, completedSet, runs, docs] = await Promise.all([
    getSystemSettings(),
    getCompletedLunaShaSet(),
    prisma.$queryRaw<
      Array<{
        id: string;
        provider: string;
        scope: string;
        targetUeId: string | null;
        status: string;
        azureBatchesJson: string;
        totalDocs: number;
        completedDocs: number;
        skippedDocs: number;
        failedDocs: number;
        promptTokens: number;
        cachedTokens: number;
        completionTokens: number;
        estimatedCostUsd: number;
        actualCostUsd: number;
        errorSummary: string | null;
        startedAt: Date | string;
        completedAt: Date | string | null;
      }>
    >`
      SELECT "id", "provider", "scope", "targetUeId", "status", "azureBatchesJson",
             "totalDocs", "completedDocs", "skippedDocs", "failedDocs",
             "promptTokens", "cachedTokens", "completionTokens",
             "estimatedCostUsd", "actualCostUsd", "errorSummary",
             "startedAt", "completedAt"
      FROM "NightBatchRun"
      ORDER BY "startedAt" DESC
      LIMIT 12
    `,
    prisma.document.findMany({
      orderBy: [{ createdAt: "desc" }],
      select: {
        id: true,
        title: true,
        fileName: true,
        mimeType: true,
        pageCount: true,
        chapter: {
          select: {
            title: true,
            ue: { select: { id: true, code: true, title: true } },
          },
        },
      },
    }),
  ]);

  const activeRunId = runs[0]?.id || null;
  const latestJobs = activeRunId
    ? await prisma.$queryRaw<
        Array<{
          id: string;
          documentId: string;
          stage: string;
          promptTokens: number;
          cachedTokens: number;
          completionTokens: number;
          costUsd: number;
          lastError: string | null;
        }>
      >`
        SELECT "id", "documentId", "stage", "promptTokens", "cachedTokens", "completionTokens", "costUsd", "lastError"
        FROM "NightDocumentJob"
        WHERE "runId" = ${activeRunId}
        ORDER BY "updatedAt" DESC
        LIMIT 80
      `
    : [];

  const totalsAgg = await prisma.$queryRaw<
    Array<{
      totalUsd: number;
      totalPrompt: number;
      totalCompletion: number;
      completedCount: number;
    }>
  >`
    SELECT COALESCE(SUM("costUsd"), 0)::double precision AS "totalUsd",
           COALESCE(SUM("promptTokens"), 0)::int AS "totalPrompt",
           COALESCE(SUM("completionTokens"), 0)::int AS "totalCompletion",
           COUNT(*) FILTER (WHERE "stage" = 'COMPLETED')::int AS "completedCount"
    FROM "NightDocumentJob"
  `;

  const completedDocIds = new Set(
    Array.from(completedSet).map((k) => k.split(":")[0])
  );

  const occlusionCountRows = await prisma.$queryRaw<Array<{ cnt: number }>>`
    SELECT COUNT(*)::int AS cnt FROM "CourseOcclusionSchema"
  `;

  const docList = docs
    .filter((d) => isTextExtractableFile(d.fileName, d.mimeType))
    .map((d) => ({
      id: d.id,
      title: d.title,
      fileName: d.fileName,
      kind: getFileKind(d.fileName, d.mimeType),
      pageCount: d.pageCount,
      ueId: d.chapter.ue.id,
      ueCode: d.chapter.ue.code,
      ueTitle: d.chapter.ue.title,
      lunaProcessed: completedDocIds.has(d.id),
    }));

  const docTitleMap = new Map(docList.map((d) => [d.id, d.title]));

  return {
    azureStatus: (await import("@/lib/azure-foundry")).getAzureFoundryPublicStatus(),
    settings,
    totals: {
      actualCostUsd: Number(totalsAgg[0]?.totalUsd || 0),
      promptTokens: Number(totalsAgg[0]?.totalPrompt || 0),
      completionTokens: Number(totalsAgg[0]?.totalCompletion || 0),
      completedDocsCount: Number(totalsAgg[0]?.completedCount || 0),
      occlusionSchemasCount: Number(occlusionCountRows[0]?.cnt || 0),
    },
    documents: docList,
    runs: runs.map((r) => ({
      ...r,
      azureBatches: (() => {
        try {
          return JSON.parse(r.azureBatchesJson || "[]");
        } catch {
          return [];
        }
      })(),
      startedAt:
        r.startedAt instanceof Date ? r.startedAt.toISOString() : String(r.startedAt),
      completedAt:
        r.completedAt instanceof Date
          ? r.completedAt.toISOString()
          : r.completedAt
          ? String(r.completedAt)
          : null,
    })),
    latestJobs: latestJobs.map((j) => ({
      ...j,
      documentTitle: docTitleMap.get(j.documentId) || j.documentId,
    })),
  };
}
