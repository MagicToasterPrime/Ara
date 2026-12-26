import crypto from "node:crypto";
import fsp from "node:fs/promises";
import { prisma } from "@/lib/prisma";
import {
  ensureDocumentStatusSchema,
  getDocumentStatusMap,
  setDocumentProcessingStatus,
} from "@/lib/document-status";
import {
  checkOllamaHealth,
  describeImageWithOllama,
  embedExistingDocumentChunks,
  formatVectorLiteral,
  generateEmbedding,
  getActiveOllamaSlots,
  getOllamaConcurrency,
  getOllamaConfig,
  getOllamaInferenceOptions,
  getParisHour,
  OLLAMA_KEEP_ALIVE,
  OLLAMA_STRICT_SYSTEM_RULE,
  OLLAMA_TIMEOUT_MS,
  ollamaPostJson,
  ollamaPostStream,
  storeDocumentChunksUnindexed,
  withOllamaLock,
} from "@/lib/ollama";
import {
  callGeminiFreeJson,
  callGeminiFreeText,
  getGeminiFreeStatus,
  isGeminiFreeEnabled,
  isGeminiOnlyMode,
} from "@/lib/gemini-free";
import {
  extractCourseImagesForDocuments,
  saveClientRenderedPageImage,
  type ExtractedCourseImage,
} from "@/lib/course-images";
import { extractDocumentContentFromDisk } from "@/lib/document-extractor";
import { isTextExtractableFile } from "@/lib/file-types";
import {
  hasUsableText,
} from "@/lib/pdf";
import type { OcclusionMask, SpoilerMaskRect } from "@/lib/quiz-types";
import type { RawDetectedTextBox } from "@/lib/schema-occlusion";
import {
  generateVisualFlashcardsFromCourseImages,
  generateVisualQuestionsFromCourseImages,
  VISUAL_PRIORITY_PROMPT_RE,
} from "@/lib/visual-quiz-generator";
import {
  buildFactFlashcardsFromChunks,
  buildFactQuestionsFromChunks,
  cleanChunkTextForAi,
  CORRUPTED_PDF_CHAR_RE,
  extractCourseFacts,
  hasGenericPlaceholderLeak,
  isAdministrativeOrTocText,
  isLowQualityExcerptQuestion,
  isMetaApologyOrHollowText,
  isValidQrocQuestion,
  normalizeTextForMatch,
  parseOllamaJsonWithRecovery,
  reconcileMcqCorrectIndices,
  selectHighValueText,
  shuffleOptionsWithIndices,
  type RevisionQuestion,
} from "@/lib/revisions";
import { resolveDocumentFilePath } from "@/lib/storage";
import {
  getCachedSystemSettings,
  getSystemSettings,
  hydrateAdminGeminiKeys,
  isContinuous24hModeCached,
  type SystemSettings,
} from "@/lib/system-settings";

export type StudioArtifactKind =
  | "SVG_DIAGRAM"
  | "FLASHCARDS"
  | "QUIZ"
  | "SUMMARY";

export interface StudioSourceRef {
  documentId: string;
  documentTitle: string;
  fileName: string;
  pageNumber: number;
  ueId: string;
  ueCode: string;
  label: string;
}

export interface SvgNodeSpec {
  id: string;
  code: string;
  label: string;
  detail: string;
  color?: string;
}

export interface SvgEdgeSpec {
  from: string;
  to: string;
  label?: string;
}

export interface SvgDiagramPayload {
  kind: "SVG_DIAGRAM";
  title: string;
  subtitle: string;
  layout: "FLOW" | "HIERARCHY" | "RADIAL";
  nodes: SvgNodeSpec[];
  edges: SvgEdgeSpec[];
  svg: string;
  sources: StudioSourceRef[];
}

export interface FlashcardItem {
  id: string;
  front: string;
  back: string;
  tag: string;
  documentId: string;
  fileName: string;
  pageNumber: number;
  ueId: string;
  cardFormat?: "ATOMIC_TEXT" | "VISUAL_RECOGNITION" | "IMAGE_OCCLUSION";
  imageUrl?: string;
  spoilerMasks?: SpoilerMaskRect[];
  occlusionMasks?: OcclusionMask[];
  hint?: string;
}

export interface FlashcardsPayload {
  kind: "FLASHCARDS";
  cards: FlashcardItem[];
  sources: StudioSourceRef[];
}

export interface QuizPayload {
  kind: "QUIZ";
  questions: RevisionQuestion[];
  sources: StudioSourceRef[];
}

export interface SummaryCallout {
  type?:
    | "DEFINITION"
    | "RULE"
    | "ALERT"
    | "KEY_DATE"
    | "CRITICAL_DATA"
    | "EXAM_TRAP"
    | "SPECIES_NUANCE"
    | "DIFF_DIAG";
  icon?: string;
  title: string;
  text?: string;
  items?: string[];
}

export interface SummaryBullet {
  lead?: string;
  text: string;
  subItems?: string[];
}

export interface SummaryTable {
  title?: string;
  headers: string[];
  rows: string[][];
}

export interface SummarySubSection {
  icon?: string;
  title: string;
  intro?: string;
  callouts?: SummaryCallout[];
  bullets?: SummaryBullet[];
  table?: SummaryTable | null;
  figures?: Array<{
    assetId: string;
    imageUrl: string;
    caption: string;
    pageNumber: number;
  }>;
  mermaid?: {
    title?: string;
    code: string;
  } | null;
}

export interface SummarySection {
  title: string;
  pageRange: string;
  content: string;
  keyPoints: string[];
  subsections?: SummarySubSection[];
}

export interface SummaryPayload {
  kind: "SUMMARY";
  /** "FULL_V6" (local Ollama) | "LUNA_V1" (Azure AI Foundry multimodal short-context) */
  pipeline?: string;
  overview: string;
  sections?: SummarySection[];
  keyConcepts: Array<{
    term: string;
    definition: string;
    sourceLabel: string;
    documentId: string;
    pageNumber: number;
    ueId: string;
  }>;
  examPitfalls: string[];
  sources: StudioSourceRef[];
}

export type StudioArtifactContent =
  | SvgDiagramPayload
  | FlashcardsPayload
  | QuizPayload
  | SummaryPayload;

let studioSchemaEnsured = false;

export async function ensureStudioSchema() {
  if (studioSchemaEnsured) return;
  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "StudyArtifact" (
        "id" TEXT NOT NULL,
        "userId" TEXT NOT NULL,
        "ueId" TEXT,
        "documentId" TEXT,
        "kind" TEXT NOT NULL,
        "title" TEXT NOT NULL,
        "prompt" TEXT,
        "contentJson" TEXT NOT NULL,
        "isPublic" BOOLEAN NOT NULL DEFAULT false,
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "StudyArtifact_pkey" PRIMARY KEY ("id")
      );
    `);
    await prisma.$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS "StudyArtifact_userId_createdAt_idx"
      ON "StudyArtifact"("userId", "createdAt");
    `);
    await prisma.$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS "StudyArtifact_ueId_createdAt_idx"
      ON "StudyArtifact"("ueId", "createdAt");
    `);
    studioSchemaEnsured = true;
  } catch (err) {
    console.warn("[Studio] Schema check warning:", err);
  }
}

interface SourceChunk {
  id: string;
  content: string;
  pageNumber: number;
  documentId: string;
  documentTitle: string;
  fileName: string;
  chapterTitle: string;
  ueId: string;
  ueCode: string;
  ueTitle: string;
}

export async function gatherStudioSourceChunks(params: {
  ueId?: string;
  documentIds?: string[];
  pageNumber?: number;
  prompt?: string;
  fullDocument?: boolean;
}): Promise<SourceChunk[]> {
  const { ueId, documentIds, pageNumber, prompt, fullDocument } = params;
  const docFilter =
    Array.isArray(documentIds) && documentIds.length > 0
      ? documentIds
      : undefined;

  const targetLimit = fullDocument ? 6000 : 14;
  const minSubstantialLen = fullDocument ? 40 : 80;

  const collected: SourceChunk[] = [];
  const seen = new Set<string>();

  const pushChunk = (c: SourceChunk) => {
    if (!seen.has(c.id)) {
      seen.add(c.id);
      collected.push(c);
    }
  };

  // 0. Full-course mode: read the source PDF files directly from disk for full geometric page layout
  if (fullDocument && (docFilter || ueId)) {
    const docs = await prisma.document.findMany({
      where: docFilter
        ? { id: { in: docFilter } }
        : { chapter: { ueId } },
      orderBy: { createdAt: "asc" },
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

    const missingPdfDocIds: string[] = [];
    for (const doc of docs) {
      if (!isTextExtractableFile(doc.fileName, doc.mimeType)) {
        continue;
      }
      let loadedFromPdf = false;
      if (doc.localPath) {
        try {
          const resolvedPath = resolveDocumentFilePath(doc.localPath);
          const extracted = await extractDocumentContentFromDisk(
            resolvedPath,
            doc.fileName,
            doc.mimeType
          );
          if (
            !extracted.fatalError &&
            extracted.hasExtractableText &&
            extracted.pages.length > 0
          ) {
            for (const page of extracted.pages) {
              if (!hasUsableText(page.text, 5)) continue;
              pushChunk({
                id: `pdfpage-${doc.id}-${page.pageNumber}`,
                content: page.text,
                pageNumber: page.pageNumber,
                documentId: doc.id,
                documentTitle: doc.title,
                fileName: doc.fileName,
                chapterTitle: doc.chapter.title,
                ueId: doc.chapter.ue.id,
                ueCode: doc.chapter.ue.code,
                ueTitle: doc.chapter.ue.title,
              });
            }
            loadedFromPdf = true;
          }
        } catch (err) {
          console.warn(
            `[Studio] Lecture directe impossible pour "${doc.fileName}" (${doc.id}), fallback DB chunks:`,
            err instanceof Error ? err.message : err
          );
        }
      }
      if (!loadedFromPdf) {
        missingPdfDocIds.push(doc.id);
      }
    }

    if (missingPdfDocIds.length > 0 && collected.length < targetLimit) {
      const fallbackRows = await prisma.documentChunk.findMany({
        where: { documentId: { in: missingPdfDocIds } },
        orderBy: [{ documentId: "asc" }, { pageNumber: "asc" }],
        take: targetLimit - collected.length,
        include: {
          document: {
            select: {
              id: true,
              title: true,
              fileName: true,
              chapter: {
                select: {
                  title: true,
                  ue: { select: { id: true, code: true, title: true } },
                },
              },
            },
          },
        },
      });
      for (const r of fallbackRows) {
        pushChunk({
          id: r.id,
          content: r.content,
          pageNumber: r.pageNumber,
          documentId: r.document.id,
          documentTitle: r.document.title,
          fileName: r.document.fileName,
          chapterTitle: r.document.chapter.title,
          ueId: r.document.chapter.ue.id,
          ueCode: r.document.chapter.ue.code,
          ueTitle: r.document.chapter.ue.title,
        });
      }
    }

    if (collected.length > 0) {
      const finalFull = collected.slice(0, targetLimit);
      finalFull.sort((a, b) =>
        a.documentId !== b.documentId
          ? a.documentId.localeCompare(b.documentId)
          : a.pageNumber - b.pageNumber
      );
      return finalFull;
    }
  }

  // 1. If a specific page of a single document is active (targeted mode), prioritize it
  if (
    !fullDocument &&
    docFilter &&
    docFilter.length === 1 &&
    pageNumber &&
    pageNumber > 0
  ) {
    const pageRows = await prisma.documentChunk.findMany({
      where: { documentId: docFilter[0], pageNumber },
      take: 4,
      include: {
        document: {
          select: {
            id: true,
            title: true,
            fileName: true,
            chapter: {
              select: {
                title: true,
                ue: { select: { id: true, code: true, title: true } },
              },
            },
          },
        },
      },
    });
    for (const r of pageRows) {
      pushChunk({
        id: r.id,
        content: r.content,
        pageNumber: r.pageNumber,
        documentId: r.document.id,
        documentTitle: r.document.title,
        fileName: r.document.fileName,
        chapterTitle: r.document.chapter.title,
        ueId: r.document.chapter.ue.id,
        ueCode: r.document.chapter.ue.code,
        ueTitle: r.document.chapter.ue.title,
      });
    }
  }

  // 2. If custom context/prompt is provided in targeted mode, combine vector + keyword search
  if (!fullDocument && prompt && prompt.trim().length > 2) {
    const emb = await generateEmbedding(prompt.trim());
    if (emb) {
      const vec = formatVectorLiteral(emb);
      const vectorRows = docFilter
        ? await prisma.$queryRaw<
            Array<{
              id: string;
              content: string;
              pageNumber: number;
              documentId: string;
              documentTitle: string;
              fileName: string;
              chapterTitle: string;
              ueId: string;
              ueCode: string;
              ueTitle: string;
            }>
          >`
            SELECT dc."id", dc."content", dc."pageNumber",
                   d."id" AS "documentId", d."title" AS "documentTitle", d."fileName",
                   c."title" AS "chapterTitle",
                   u."id" AS "ueId", u."code" AS "ueCode", u."title" AS "ueTitle"
            FROM "DocumentChunk" dc
            JOIN "Document" d ON d."id" = dc."documentId"
            JOIN "Chapter" c ON c."id" = d."chapterId"
            JOIN "UE" u ON u."id" = c."ueId"
            WHERE dc."embedding" IS NOT NULL
              AND d."id" = ANY(${docFilter})
            ORDER BY dc."embedding" <=> CAST(${vec} AS vector(768)) ASC
            LIMIT 8
          `
        : ueId
        ? await prisma.$queryRaw<
            Array<{
              id: string;
              content: string;
              pageNumber: number;
              documentId: string;
              documentTitle: string;
              fileName: string;
              chapterTitle: string;
              ueId: string;
              ueCode: string;
              ueTitle: string;
            }>
          >`
            SELECT dc."id", dc."content", dc."pageNumber",
                   d."id" AS "documentId", d."title" AS "documentTitle", d."fileName",
                   c."title" AS "chapterTitle",
                   u."id" AS "ueId", u."code" AS "ueCode", u."title" AS "ueTitle"
            FROM "DocumentChunk" dc
            JOIN "Document" d ON d."id" = dc."documentId"
            JOIN "Chapter" c ON c."id" = d."chapterId"
            JOIN "UE" u ON u."id" = c."ueId"
            WHERE dc."embedding" IS NOT NULL
              AND u."id" = ${ueId}
            ORDER BY dc."embedding" <=> CAST(${vec} AS vector(768)) ASC
            LIMIT 8
          `
        : await prisma.$queryRaw<
            Array<{
              id: string;
              content: string;
              pageNumber: number;
              documentId: string;
              documentTitle: string;
              fileName: string;
              chapterTitle: string;
              ueId: string;
              ueCode: string;
              ueTitle: string;
            }>
          >`
            SELECT dc."id", dc."content", dc."pageNumber",
                   d."id" AS "documentId", d."title" AS "documentTitle", d."fileName",
                   c."title" AS "chapterTitle",
                   u."id" AS "ueId", u."code" AS "ueCode", u."title" AS "ueTitle"
            FROM "DocumentChunk" dc
            JOIN "Document" d ON d."id" = dc."documentId"
            JOIN "Chapter" c ON c."id" = d."chapterId"
            JOIN "UE" u ON u."id" = c."ueId"
            WHERE dc."embedding" IS NOT NULL
            ORDER BY dc."embedding" <=> CAST(${vec} AS vector(768)) ASC
            LIMIT 8
          `;

      for (const row of vectorRows) {
        pushChunk(row);
      }
    }

    const keywords = Array.from(
      new Set(
        prompt
          .trim()
          .toLowerCase()
          .replace(/[^a-zà-ÿ0-9\s-]/gi, " ")
          .split(/\s+/)
          .filter((w) => w.length >= 4)
      )
    ).slice(0, 6);

    if (keywords.length > 0) {
      const kwRows = await prisma.documentChunk.findMany({
        where: {
          ...(docFilter
            ? { documentId: { in: docFilter } }
            : ueId
            ? { document: { chapter: { ueId } } }
            : {}),
          OR: keywords.map((kw) => ({
            content: { contains: kw, mode: "insensitive" as const },
          })),
        },
        take: 6,
        orderBy: { pageNumber: "asc" },
        include: {
          document: {
            select: {
              id: true,
              title: true,
              fileName: true,
              chapter: {
                select: {
                  title: true,
                  ue: { select: { id: true, code: true, title: true } },
                },
              },
            },
          },
        },
      });
      for (const r of kwRows) {
        pushChunk({
          id: r.id,
          content: r.content,
          pageNumber: r.pageNumber,
          documentId: r.document.id,
          documentTitle: r.document.title,
          fileName: r.document.fileName,
          chapterTitle: r.document.chapter.title,
          ueId: r.document.chapter.ue.id,
          ueCode: r.document.chapter.ue.code,
          ueTitle: r.document.chapter.ue.title,
        });
      }
    }
  }

  // 3. Evenly distribute chunks across the full length of all selected documents
  if (collected.length < targetLimit) {
    const chunkRefs = await prisma.documentChunk.findMany({
      where: docFilter
        ? { documentId: { in: docFilter } }
        : ueId
        ? { document: { chapter: { ueId } } }
        : undefined,
      select: { id: true, documentId: true, pageNumber: true, content: true },
      orderBy: [{ documentId: "asc" }, { pageNumber: "asc" }],
      take: fullDocument ? 6000 : 400,
    });

    const refsByDoc = new Map<
      string,
      Array<{ id: string; substantial: boolean }>
    >();
    for (const ref of chunkRefs) {
      const list = refsByDoc.get(ref.documentId) || [];
      list.push({
        id: ref.id,
        substantial: ref.content.trim().length >= minSubstantialLen,
      });
      refsByDoc.set(ref.documentId, list);
    }

    const docEntries = Array.from(refsByDoc.entries());
    const perDocQuota = Math.max(
      2,
      Math.ceil(
        (targetLimit - collected.length) / Math.max(1, docEntries.length)
      )
    );

    const sampledIds: string[] = [];
    for (const [, list] of docEntries) {
      const preferred = list.filter((item) => item.substantial);
      const sourceList = preferred.length >= 2 ? preferred : list;
      if (sourceList.length <= perDocQuota) {
        for (const item of sourceList) sampledIds.push(item.id);
      } else {
        for (let i = 0; i < perDocQuota; i += 1) {
          const idx = Math.floor(
            (i * (sourceList.length - 1)) / Math.max(1, perDocQuota - 1)
          );
          sampledIds.push(sourceList[idx].id);
        }
      }
    }

    const uniqueSampledIds = Array.from(new Set(sampledIds)).filter(
      (id) => !seen.has(id)
    );

    if (uniqueSampledIds.length > 0) {
      const rows = await prisma.documentChunk.findMany({
        where: { id: { in: uniqueSampledIds.slice(0, targetLimit + 6) } },
        orderBy: [{ documentId: "asc" }, { pageNumber: "asc" }],
        include: {
          document: {
            select: {
              id: true,
              title: true,
              fileName: true,
              chapter: {
                select: {
                  title: true,
                  ue: { select: { id: true, code: true, title: true } },
                },
              },
            },
          },
        },
      });

      for (const r of rows) {
        pushChunk({
          id: r.id,
          content: r.content,
          pageNumber: r.pageNumber,
          documentId: r.document.id,
          documentTitle: r.document.title,
          fileName: r.document.fileName,
          chapterTitle: r.document.chapter.title,
          ueId: r.document.chapter.ue.id,
          ueCode: r.document.chapter.ue.code,
          ueTitle: r.document.chapter.ue.title,
        });
        if (collected.length >= targetLimit) break;
      }
    }
  }

  const finalChunks = collected.slice(0, targetLimit);
  if (fullDocument) {
    finalChunks.sort((a, b) => {
      if (a.documentId !== b.documentId) {
        return a.documentId.localeCompare(b.documentId);
      }
      return a.pageNumber - b.pageNumber;
    });
  }
  return finalChunks;
}

function buildSourceRefs(chunks: SourceChunk[]): StudioSourceRef[] {
  const map = new Map<string, StudioSourceRef>();
  for (const c of chunks) {
    const key = `${c.documentId}:${c.pageNumber}`;
    if (!map.has(key)) {
      map.set(key, {
        documentId: c.documentId,
        documentTitle: c.documentTitle,
        fileName: c.fileName,
        pageNumber: c.pageNumber,
        ueId: c.ueId,
        ueCode: c.ueCode,
        label: `[${c.fileName.toUpperCase()} · P.${c.pageNumber}]`,
      });
    }
  }
  return Array.from(map.values()).slice(0, 6);
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function wrapTextLines(text: string, maxChars: number, maxLines: number): string[] {
  const words = text.replace(/\s+/g, " ").trim().split(" ");
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    if ((current + " " + word).trim().length <= maxChars) {
      current = (current + " " + word).trim();
    } else {
      if (current) lines.push(current);
      current = word;
      if (lines.length >= maxLines) break;
    }
  }
  if (current && lines.length < maxLines) {
    lines.push(current);
  }
  if (lines.length === maxLines && words.length > 0) {
    const last = lines[lines.length - 1];
    if (last.length > maxChars - 1) {
      lines[lines.length - 1] = `${last.slice(0, maxChars - 1)}…`;
    }
  }
  return lines;
}

const SWISS_COLORS = ["#D99B26", "#3D6B99", "#3B7A57", "#C83E4D"];

export function compileSwissEditorialSvg(params: {
  title: string;
  subtitle: string;
  layout: "FLOW" | "HIERARCHY" | "RADIAL";
  nodes: SvgNodeSpec[];
  edges: SvgEdgeSpec[];
  sources: StudioSourceRef[];
}): string {
  const width = 920;
  const height = 560;
  const nodes = params.nodes.slice(0, 6);
  const count = Math.max(nodes.length, 1);

  // Position nodes cleanly in a grid/flow inside the Swiss Editorial canvas
  const boxW = 240;
  const boxH = 122;
  const positions = new Map<string, { x: number; y: number }>();

  if (params.layout === "HIERARCHY" && count >= 3) {
    // Root at top center, remaining in row(s) below
    positions.set(nodes[0].id, { x: (width - boxW) / 2, y: 98 });
    const rest = nodes.slice(1);
    const cols = Math.min(rest.length, 3);
    const gapX = 36;
    const totalRowW = cols * boxW + (cols - 1) * gapX;
    const startX = (width - totalRowW) / 2;
    rest.forEach((n, idx) => {
      const col = idx % 3;
      const row = Math.floor(idx / 3);
      positions.set(n.id, {
        x: startX + col * (boxW + gapX),
        y: 256 + row * (boxH + 34),
      });
    });
  } else {
    // Clean 2-row flow grid (up to 3 cols per row)
    const cols = count <= 2 ? count : 3;
    const rows = Math.ceil(count / cols);
    const gapX = 48;
    const gapY = 48;
    const totalRowW = cols * boxW + (cols - 1) * gapX;
    const startX = (width - totalRowW) / 2;
    const startY = rows === 1 ? 210 : 120;

    nodes.forEach((n, idx) => {
      const col = idx % cols;
      const row = Math.floor(idx / cols);
      positions.set(n.id, {
        x: startX + col * (boxW + gapX),
        y: startY + row * (boxH + gapY),
      });
    });
  }

  // Grid lines
  const gridLines: string[] = [];
  for (let gx = 40; gx < width; gx += 40) {
    gridLines.push(
      `<line x1="${gx}" y1="74" x2="${gx}" y2="${height - 44}" stroke="#EAE8E0" stroke-width="1" />`
    );
  }
  for (let gy = 80; gy < height - 44; gy += 40) {
    gridLines.push(
      `<line x1="20" y1="${gy}" x2="${width - 20}" y2="${gy}" stroke="#EAE8E0" stroke-width="1" />`
    );
  }

  // Edges
  const edgeElements: string[] = [];
  for (const edge of params.edges) {
    const fromPos = positions.get(edge.from);
    const toPos = positions.get(edge.to);
    if (!fromPos || !toPos) continue;

    const fromCx = fromPos.x + boxW / 2;
    const fromCy = fromPos.y + boxH / 2;
    const toCx = toPos.x + boxW / 2;
    const toCy = toPos.y + boxH / 2;

    const dx = toCx - fromCx;
    const dy = toCy - fromCy;

    let x1 = fromCx;
    let y1 = fromCy;
    let x2 = toCx;
    let y2 = toCy;

    if (Math.abs(dx) >= Math.abs(dy)) {
      x1 = dx >= 0 ? fromPos.x + boxW : fromPos.x;
      x2 = dx >= 0 ? toPos.x - 6 : toPos.x + boxW + 6;
    } else {
      y1 = dy >= 0 ? fromPos.y + boxH : fromPos.y;
      y2 = dy >= 0 ? toPos.y - 6 : toPos.y + boxH + 6;
    }

    const midX = (x1 + x2) / 2;
    const midY = (y1 + y2) / 2;

    edgeElements.push(
      `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#1A1A1A" stroke-width="1.5" marker-end="url(#ara-arrow)" />`
    );

    if (edge.label) {
      const cleanLbl = escapeXml(edge.label.slice(0, 26));
      const lblW = Math.max(60, cleanLbl.length * 6.5 + 14);
      edgeElements.push(
        `<rect x="${midX - lblW / 2}" y="${midY - 10}" width="${lblW}" height="18" fill="#F4EFE6" stroke="#DCDAD3" stroke-width="1" />` +
          `<text x="${midX}" y="${midY + 3}" text-anchor="middle" font-family="monospace" font-size="9" fill="#1A1A1A">${cleanLbl.toUpperCase()}</text>`
      );
    }
  }

  // Nodes
  const nodeElements: string[] = [];
  nodes.forEach((node, idx) => {
    const pos = positions.get(node.id);
    if (!pos) return;
    const color = node.color || SWISS_COLORS[idx % SWISS_COLORS.length];
    const codeText = escapeXml((node.code || `N-${idx + 1}`).toUpperCase());
    const labelLines = wrapTextLines(node.label || "Concept", 28, 2);
    const detailLines = wrapTextLines(node.detail || "", 34, 3);

    const labelSvg = labelLines
      .map(
        (line, li) =>
          `<text x="${pos.x + 12}" y="${pos.y + 42 + li * 15}" font-family="sans-serif" font-size="12" font-weight="700" fill="#1A1A1A">${escapeXml(line)}</text>`
      )
      .join("");

    const detailStartY = pos.y + 42 + labelLines.length * 15 + 8;
    const detailSvg = detailLines
      .map(
        (line, li) =>
          `<text x="${pos.x + 12}" y="${detailStartY + li * 13}" font-family="sans-serif" font-size="10.5" fill="#6E6D68">${escapeXml(line)}</text>`
      )
      .join("");

    nodeElements.push(`
      <g>
        <rect x="${pos.x}" y="${pos.y}" width="${boxW}" height="${boxH}" fill="#FCFBF9" stroke="#1A1A1A" stroke-width="1" />
        <rect x="${pos.x}" y="${pos.y}" width="${boxW}" height="4" fill="${escapeXml(color)}" />
        <text x="${pos.x + 12}" y="${pos.y + 22}" font-family="monospace" font-size="10" font-weight="700" fill="${escapeXml(color)}">${codeText}</text>
        ${labelSvg}
        ${detailSvg}
      </g>
    `);
  });

  const sourcesText =
    params.sources.length > 0
      ? params.sources.map((s) => s.label).join(" · ")
      : "SOURCES : DOCUMENTS DE COURS ARA";

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="100%" height="100%">
  <defs>
    <marker id="ara-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="#1A1A1A" />
    </marker>
  </defs>
  <rect x="0" y="0" width="${width}" height="${height}" fill="#F7F6F2" />
  <rect x="12" y="12" width="${width - 24}" height="${height - 24}" fill="none" stroke="#DCDAD3" stroke-width="1" />
  ${gridLines.join("\n  ")}
  <!-- Header -->
  <rect x="12" y="12" width="${width - 24}" height="56" fill="#FCFBF9" stroke="#DCDAD3" stroke-width="1" />
  <rect x="12" y="12" width="${width - 24}" height="3" fill="#1A1A1A" />
  <text x="26" y="34" font-family="sans-serif" font-size="15" font-weight="700" fill="#1A1A1A">${escapeXml(params.title.toUpperCase().slice(0, 72))}</text>
  <text x="26" y="53" font-family="monospace" font-size="10" fill="#6E6D68">${escapeXml(params.subtitle.toUpperCase().slice(0, 100))}</text>
  <text x="${width - 26}" y="35" text-anchor="end" font-family="monospace" font-size="10" font-weight="700" fill="#1A1A1A">ARA STUDIO · SVG</text>
  <!-- Edges & Nodes -->
  ${edgeElements.join("\n  ")}
  ${nodeElements.join("\n  ")}
  <!-- Footer -->
  <rect x="12" y="${height - 42}" width="${width - 24}" height="30" fill="#F4EFE6" stroke="#DCDAD3" stroke-width="1" />
  <text x="26" y="${height - 23}" font-family="monospace" font-size="9.5" fill="#2B547E">${escapeXml(sourcesText.slice(0, 120))}</text>
</svg>`;
}

const SVG_DIAGRAM_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    title: {
      type: "string",
      description: "Titre synthétique du schéma reflétant le sujet exact du cours",
    },
    subtitle: {
      type: "string",
      description: "Sous-titre académique précisant le périmètre scientifique du cours",
    },
    layout: {
      type: "string",
      enum: ["FLOW", "HIERARCHY", "RADIAL"],
      description: "Disposition visuelle la plus adaptée au concept",
    },
    nodes: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string", description: "Identifiant unique séquentiel (n1 à n6)" },
          code: { type: "string", description: "Repère court d'étape ou de catégorie tiré du cours" },
          label: { type: "string", description: "Nom exact de la notion ou étape tirée du cours" },
          detail: {
            type: "string",
            description: "Explication factuelle concise (8 à 14 mots) tirée du document fourni",
          },
        },
        required: ["id", "code", "label", "detail"],
      },
    },
    edges: {
      type: "array",
      items: {
        type: "object",
        properties: {
          from: { type: "string", description: "Identifiant du nœud source" },
          to: { type: "string", description: "Identifiant du nœud cible" },
          label: { type: "string", description: "Verbe ou relation causale exacte issue du cours" },
        },
        required: ["from", "to", "label"],
      },
    },
  },
  required: ["title", "subtitle", "layout", "nodes", "edges"],
};

const FLASHCARDS_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    cards: {
      type: "array",
      items: {
        type: "object",
        properties: {
          front: {
            type: "string",
            description:
              "Question recto directe, autonome et précise (10 à 22 mots) portant sur un fait, un chiffre, un mécanisme ou une définition réelle du document",
          },
          back: {
            type: "string",
            description:
              "Réponse verso exacte et concise (1 à 2 phrases) mettant en gras la valeur ou le terme scientifique clé issu du document",
          },
          tag: {
            type: "string",
            description:
              "Étiquette thématique courte en majuscules correspondant au type de notion",
          },
          sourcePage: {
            type: "integer",
            description: "Numéro de page exact tel qu'indiqué dans les extraits du cours",
          },
        },
        required: ["front", "back", "tag", "sourcePage"],
      },
    },
  },
  required: ["cards"],
};

const STUDIO_QUIZ_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    questions: {
      type: "array",
      items: {
        type: "object",
        properties: {
          type: {
            type: "string",
            enum: ["QCU", "QCM", "QROC"],
            description:
              "Type de question : QCU (1 seule bonne réponse), QCM (2 ou 3 bonnes réponses), ou QROC (réponse ouverte courte)",
          },
          prompt: {
            type: "string",
            description:
              "Énoncé interrogatif précis, autonome et contextualisé portant sur un fait concret du document fourni",
          },
          options: {
            type: "array",
            items: { type: "string" },
            description:
              "Pour QCU et QCM : exactement 4 propositions courtes (1 à 10 mots), homogènes, sans préfixe alphabétique, issues du document (tableau vide pour QROC)",
          },
          correctIndices: {
            type: "array",
            items: { type: "integer" },
            description:
              "Pour QCU (1 indice de 0 à 3) ou QCM (2 ou 3 indices de 0 à 3) désignant les bonnes propositions dans options (tableau vide pour QROC)",
          },
          correctAnswer: {
            type: "string",
            description:
              "Pour QROC : réponse exacte attendue en 1 à 4 mots tirée du cours (chaîne vide pour QCU/QCM)",
          },
          acceptedKeywords: {
            type: "array",
            items: { type: "string" },
            description:
              "Pour QROC : mots-clés scientifiques exacts et synonymes acceptés tirés du cours (tableau vide pour QCU/QCM)",
          },
          explanation: {
            type: "string",
            description:
              "Justification pédagogique concise rédigée à partir des faits précis du document",
          },
          sourcePage: {
            type: "integer",
            description: "Numéro de page exact de l'extrait source utilisé",
          },
        },
        required: [
          "type",
          "prompt",
          "options",
          "correctIndices",
          "correctAnswer",
          "acceptedKeywords",
          "explanation",
          "sourcePage",
        ],
      },
    },
  },
  required: ["questions"],
};

async function callOllamaJson<T>(
  prompt: string,
  options?: {
    system?: string;
    format?: Record<string, unknown> | "json";
    timeoutMs?: number;
    arrayKeys?: string[];
    numPredict?: number;
  }
): Promise<T | null> {
  const timeoutMs = Math.max(options?.timeoutMs ?? OLLAMA_TIMEOUT_MS, OLLAMA_TIMEOUT_MS);
  const arrayKeys = options?.arrayKeys ?? [];
  const numPredict = options?.numPredict ?? 2600;
  const systemPrompt = options?.system
    ? `${options.system}\n${OLLAMA_STRICT_SYSTEM_RULE}`
    : OLLAMA_STRICT_SYSTEM_RULE;
  const schemaOrJson = options?.format ?? "json";

  const settings = getCachedSystemSettings();
  const geminiReady = isGeminiFreeEnabled(settings);
  const geminiMode = settings.geminiFallbackMode;

  const tryGemini = () =>
    callGeminiFreeJson<T>({
      prompt,
      system: systemPrompt,
      maxOutputTokens: Math.max(1024, numPredict),
      temperature: 0.2,
      parseFn: (raw) => parseOllamaJsonWithRecovery<T>(raw, arrayKeys),
    });

  const tryOllama = () =>
    withOllamaLock(async () => {
      const health = await checkOllamaHealth({ useCache: true });
      if (!health.online) return null;

      const { model } = getOllamaConfig();

      try {
        const requestBody = {
          model,
          system: systemPrompt,
          prompt,
          format: schemaOrJson,
          keep_alive: OLLAMA_KEEP_ALIVE,
          stream: false,
          options: getOllamaInferenceOptions({
            num_predict: numPredict,
            repeat_penalty: 1.12,
          }),
        };

        let res = await ollamaPostJson<{ response?: string }>(
          "/api/generate",
          requestBody,
          timeoutMs
        );

        // Compatibility fallback if an older Ollama server (< 0.5) rejects JSON Schema objects in `format`
        if (!res.ok && res.status === 400 && typeof schemaOrJson === "object") {
          res = await ollamaPostJson<{ response?: string }>(
            "/api/generate",
            { ...requestBody, format: "json" },
            timeoutMs
          );
        }

        if (!res.ok || !res.data?.response) return null;
        return parseOllamaJsonWithRecovery<T>(res.data.response, arrayKeys);
      } catch (err) {
        console.warn("[Studio] Ollama JSON call error:", err);
        return null;
      }
    });

  if (geminiMode === "GEMINI_ONLY") {
    return geminiReady ? tryGemini() : null;
  }

  if (geminiReady && geminiMode === "GEMINI_PRIMARY") {
    const gemRes = await tryGemini();
    if (gemRes !== null) return gemRes;
    return tryOllama();
  }

  if (geminiReady && geminiMode === "PARALLEL_BOOST") {
    const health = await checkOllamaHealth({ useCache: true });
    if (!health.online || getActiveOllamaSlots() >= getOllamaConcurrency()) {
      const gemRes = await tryGemini();
      if (gemRes !== null) return gemRes;
      if (health.online) return tryOllama();
      return null;
    }
  }

  const localRes = await tryOllama();
  if (localRes !== null) return localRes;
  if (geminiReady) {
    return tryGemini();
  }
  return null;
}

function splitSentences(text: string): string[] {
  return cleanChunkTextForAi(text)
    .replace(/\n+/g, " ")
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 25);
}

function stripOptionLetterPrefix(opt: string): string {
  return opt.replace(/^[A-E]\s*[.)\]:-]\s+/i, "").trim();
}

function avoidHintFromList(avoidList: string): string {
  if (!avoidList.trim()) return "";
  return `\nÉVITE ABSOLUMENT de répéter les questions/notions déjà générées :\n${avoidList.slice(
    0,
    800
  )}\n`;
}

function resolveSourceChunkByPage(
  chunks: SourceChunk[],
  pageHint?: number,
  fallbackIdx = 0
): SourceChunk {
  if (typeof pageHint === "number" && Number.isFinite(pageHint) && pageHint > 0) {
    const exact = chunks.find((c) => c.pageNumber === pageHint);
    if (exact) return exact;
    let closest = chunks[0];
    let bestDist = Infinity;
    for (const c of chunks) {
      const dist = Math.abs(c.pageNumber - pageHint);
      if (dist < bestDist) {
        bestDist = dist;
        closest = c;
      }
    }
    if (closest) return closest;
  }
  return chunks[fallbackIdx % chunks.length];
}

export interface PageImageInput {
  pageNumber: number;
  documentId?: string;
  documentTitle?: string;
  base64: string;
  pdfTextBoxes?: RawDetectedTextBox[];
}

function formatChunksForPrompt(
  segmentChunks: SourceChunk[],
  maxCharsPerChunk = 540,
  maxChunks = 6
): string {
  // Spread the picks across the WHOLE segment instead of only keeping its first chunks
  const n = segmentChunks.length;
  const picked =
    n <= maxChunks || maxChunks < 2
      ? segmentChunks.slice(0, maxChunks)
      : Array.from(
          { length: maxChunks },
          (_, i) => segmentChunks[Math.floor((i * (n - 1)) / (maxChunks - 1))]
        );
  return picked
    .map(
      (c) =>
        `[${c.fileName} · P.${c.pageNumber}] (${c.ueCode} - ${c.chapterTitle})\n${selectHighValueText(
          c.content,
          maxCharsPerChunk
        )}`
    )
    .join("\n\n");
}

function computePageRangeLabel(segmentChunks: SourceChunk[]): string {
  if (segmentChunks.length === 0) return "P.1";
  let minP = Infinity;
  let maxP = 0;
  for (const c of segmentChunks) {
    if (c.pageNumber < minP) minP = c.pageNumber;
    if (c.pageNumber > maxP) maxP = c.pageNumber;
  }
  if (!Number.isFinite(minP)) return "P.1";
  return minP === maxP ? `P.${minP}` : `P.${minP}–${maxP}`;
}

/**
 * Streaming plain-text call (no JSON mode). Uses native node:http/https streaming with
 * >= 1200s (20 min) timeout and keeps partial text if interrupted.
 */
async function callOllamaText(
  prompt: string,
  options?: {
    system?: string;
    timeoutMs?: number;
    numPredict?: number;
    temperature?: number;
    shouldStop?: () => boolean;
  }
): Promise<string | null> {
  const timeoutMs = Math.max(options?.timeoutMs ?? OLLAMA_TIMEOUT_MS, OLLAMA_TIMEOUT_MS);
  const numPredict = options?.numPredict ?? 1700;
  const systemPrompt = options?.system
    ? `${options.system}\n${OLLAMA_STRICT_SYSTEM_RULE}`
    : OLLAMA_STRICT_SYSTEM_RULE;

  if (options?.shouldStop?.()) return null;

  const settings = getCachedSystemSettings();
  const geminiReady = isGeminiFreeEnabled(settings);
  const geminiMode = settings.geminiFallbackMode;

  const tryGemini = () =>
    callGeminiFreeText({
      prompt,
      system: systemPrompt,
      maxOutputTokens: Math.max(1024, numPredict),
      temperature: options?.temperature ?? 0.25,
      shouldStop: options?.shouldStop,
    });

  const tryOllama = () =>
    withOllamaLock(async () => {
      if (options?.shouldStop?.()) return null;
      const health = await checkOllamaHealth({ useCache: true });
      if (!health.online) return null;

      const { model } = getOllamaConfig();
      let acc = "";

      try {
        const res = await ollamaPostStream(
          "/api/generate",
          {
            model,
            system: systemPrompt,
            prompt,
            keep_alive: OLLAMA_KEEP_ALIVE,
            stream: true,
            options: getOllamaInferenceOptions({
              temperature: options?.temperature,
              num_predict: numPredict,
              repeat_penalty: 1.15,
            }),
          },
          timeoutMs
        );
        if (!res.ok || !res.stream) return null;

        const reader = res.stream.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
          if (options?.shouldStop?.()) {
            res.abort();
            return null;
          }
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let nl = buffer.indexOf("\n");
          while (nl >= 0) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            if (line) {
              try {
                const obj = JSON.parse(line) as { response?: string };
                if (obj.response) acc += obj.response;
              } catch {
                // Ignore partial NDJSON line
              }
            }
            nl = buffer.indexOf("\n");
          }
        }
        return acc.trim() || null;
      } catch (err) {
        if (options?.shouldStop?.()) return null;
        console.warn("[Studio] Ollama text stream warning:", err);
        return acc.trim() || null;
      }
    });

  if (geminiMode === "GEMINI_ONLY") {
    return geminiReady ? tryGemini() : null;
  }

  if (geminiReady && geminiMode === "GEMINI_PRIMARY") {
    const gemText = await tryGemini();
    if (gemText) return gemText;
    return tryOllama();
  }

  if (geminiReady && geminiMode === "PARALLEL_BOOST") {
    const health = await checkOllamaHealth({ useCache: true });
    if (!health.online || getActiveOllamaSlots() >= getOllamaConcurrency()) {
      const gemText = await tryGemini();
      if (gemText) return gemText;
      if (health.online) return tryOllama();
      return null;
    }
  }

  const localText = await tryOllama();
  if (localText) return localText;
  if (geminiReady && !options?.shouldStop?.()) {
    return tryGemini();
  }
  return null;
}

export interface ContextWindow {
  text: string;
  chunks: SourceChunk[];
  pageRange: string;
  wordCount: number;
}

/**
 * num_ctx = 8192 tokens ≈ ~5500–6000 French words TOTAL (system + instructions + input + output).
 * Keeping each input window <= 2000 words / <= 12000 chars prevents silent context truncation
 * even on 150–300 page handouts while preserving headroom for structured output tokens.
 */
const MAX_WORDS_PER_CONTEXT_WINDOW = 2000;
const MAX_CHARS_PER_CONTEXT_WINDOW = 12000;

export function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

export function hasUsableChunksText(
  chunks: Array<{ content: string }>
): boolean {
  if (!Array.isArray(chunks) || chunks.length === 0) return false;
  const combined = chunks
    .map((c) => cleanChunkTextForAi(c.content || ""))
    .join(" ");
  return hasUsableText(combined);
}

function truncateToContextBudget(
  text: string,
  maxWords = MAX_WORDS_PER_CONTEXT_WINDOW,
  maxChars = MAX_CHARS_PER_CONTEXT_WINDOW
): string {
  let trimmed = text.trim();
  if (trimmed.length > maxChars) {
    trimmed = trimmed.slice(0, maxChars);
    const lastNl = trimmed.lastIndexOf("\n");
    const lastSpace = trimmed.lastIndexOf(" ");
    const cut = Math.max(lastNl, lastSpace);
    if (cut > Math.floor(maxChars * 0.7)) {
      trimmed = trimmed.slice(0, cut);
    }
  }
  let wordCount = 0;
  const wordRe = /\S+/g;
  let match: RegExpExecArray | null;
  while ((match = wordRe.exec(trimmed)) !== null) {
    wordCount += 1;
    if (wordCount >= maxWords) {
      trimmed = trimmed.slice(0, match.index + match[0].length);
      break;
    }
  }
  return trimmed.trim();
}

function splitSingleOversizedPiece(
  text: string,
  maxWords: number,
  maxChars: number
): string[] {
  if (countWords(text) <= maxWords && text.length <= maxChars) {
    return [text];
  }
  const lines = text.split(/\n/);
  const parts: string[] = [];
  let curLines: string[] = [];
  let curWords = 0;
  let curChars = 0;

  const flushLines = () => {
    if (curLines.length > 0) {
      const joined = curLines.join("\n").trim();
      if (joined) parts.push(joined);
      curLines = [];
      curWords = 0;
      curChars = 0;
    }
  };

  for (const line of lines) {
    const lineWords = countWords(line);
    if (lineWords > maxWords || line.length > maxChars) {
      flushLines();
      const words = line.split(/\s+/).filter(Boolean);
      let wordBuf: string[] = [];
      let wordChars = 0;
      for (const word of words) {
        const nextChars = wordChars + word.length + (wordBuf.length > 0 ? 1 : 0);
        if (
          wordBuf.length > 0 &&
          (wordBuf.length + 1 > maxWords || nextChars > maxChars)
        ) {
          parts.push(wordBuf.join(" "));
          wordBuf = [];
          wordChars = 0;
        }
        wordBuf.push(word);
        wordChars += word.length + (wordBuf.length > 1 ? 1 : 0);
      }
      if (wordBuf.length > 0) parts.push(wordBuf.join(" "));
      continue;
    }

    const nextChars = curChars + line.length + (curLines.length > 0 ? 1 : 0);
    if (
      curLines.length > 0 &&
      (curWords + lineWords > maxWords || nextChars > maxChars)
    ) {
      flushLines();
    }
    curLines.push(line);
    curWords += lineWords;
    curChars += line.length + (curLines.length > 1 ? 1 : 0);
  }
  flushLines();
  return parts;
}

function stripSequentialChunkOverlap(
  prevText: string,
  nextText: string
): string {
  const maxCheck = Math.min(160, prevText.length, nextText.length);
  for (let len = maxCheck; len >= 24; len -= 1) {
    if (nextText.startsWith(prevText.slice(prevText.length - len))) {
      return nextText.slice(len).trimStart();
    }
  }
  return nextText;
}

function popTrailingOrphanHeading(text: string): {
  body: string;
  heading: string | null;
} {
  const lines = text.split("\n");
  if (lines.length < 2) return { body: text, heading: null };
  const last = lines[lines.length - 1].trim();
  const isExplicitHeading = /^#{1,4}\s+.{3,95}$/.test(last);
  const lastWords = last.split(/\s+/).filter(Boolean).length;
  const isImplicitShortTitle =
    !isExplicitHeading &&
    last.length >= 4 &&
    last.length <= 68 &&
    lastWords <= 8 &&
    !/[.;!?):]$/.test(last) &&
    !/^[•\-|]/.test(last);

  if (isExplicitHeading || isImplicitShortTitle) {
    const remaining = lines.slice(0, -1).join("\n").trim();
    if (remaining.length >= 40) {
      return { body: remaining, heading: last };
    }
  }
  return { body: text, heading: null };
}

/**
 * Splits the ENTIRE selected course (all chunks in document & page order) into consecutive
 * context-window-safe segments processed sequentially one after another so large handouts
 * NEVER exceed num_ctx (8192) or suffer silent truncation.
 */
export function splitChunksIntoContextWindows(
  chunks: SourceChunk[],
  opts?: {
    maxWords?: number;
    maxChars?: number;
    maxPages?: number;
    maxWindows?: number;
    targetMinWindows?: number;
  }
): ContextWindow[] {
  const maxWordsCap = Math.min(
    opts?.maxWords ?? MAX_WORDS_PER_CONTEXT_WINDOW,
    MAX_WORDS_PER_CONTEXT_WINDOW
  );
  const maxCharsCap = Math.min(
    opts?.maxChars ?? MAX_CHARS_PER_CONTEXT_WINDOW,
    MAX_CHARS_PER_CONTEXT_WINDOW
  );
  const maxWindows = opts?.maxWindows ?? 40;

  const sorted = [...chunks].sort((a, b) =>
    a.documentId === b.documentId
      ? a.pageNumber - b.pageNumber
      : a.documentId.localeCompare(b.documentId)
  );

  const substantialChunks = sorted.filter(
    (chunk) => !isAdministrativeOrTocText(chunk.content, chunk.pageNumber)
  );
  const effectiveSorted =
    substantialChunks.length > 0 ? substantialChunks : sorted;

  const pieces: Array<{ chunk: SourceChunk; text: string; words: number }> = [];
  let prevChunkRef: SourceChunk | null = null;
  let prevCleaned = "";
  for (const chunk of effectiveSorted) {
    let cleaned = cleanChunkTextForAi(chunk.content);
    if (
      prevChunkRef &&
      prevChunkRef.documentId === chunk.documentId &&
      prevChunkRef.pageNumber === chunk.pageNumber &&
      prevCleaned
    ) {
      cleaned = stripSequentialChunkOverlap(prevCleaned, cleaned);
    }
    prevChunkRef = chunk;
    prevCleaned = cleanChunkTextForAi(chunk.content);
    cleaned = cleaned
      .replace(
        /^(?:#{1,4}\s*)?(?:\d+[.)-]?\s*)?(?:rappel(?:s)?\s+anatomique(?:s)?|rappel(?:s)?\s+physiologique(?:s)?|rappel(?:s)?|introduction|g[eé]n[eé]ralit[eé]s|conclusion|bilan|plan|structure|biochimie|d[eé]finition(?:s)?)\s*:?$/gim,
        ""
      )
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    if (cleaned.length < 20) continue;
    const subTexts = splitSingleOversizedPiece(cleaned, maxWordsCap, maxCharsCap);
    for (const sub of subTexts) {
      pieces.push({ chunk, text: sub, words: countWords(sub) });
    }
  }

  if (pieces.length === 0) return [];

  const totalWords = pieces.reduce((sum, p) => sum + p.words, 0);
  const totalChars = pieces.reduce((sum, p) => sum + p.text.length + 12, 0);

  let effectiveMaxWords = maxWordsCap;
  let effectiveMaxChars = maxCharsCap;

  if (opts?.targetMinWindows && opts.targetMinWindows > 1 && pieces.length > 1) {
    const desired = Math.min(opts.targetMinWindows, pieces.length);
    const wordsPerTarget = Math.ceil(totalWords / desired);
    const charsPerTarget = Math.ceil(totalChars / desired);
    if (wordsPerTarget < effectiveMaxWords && wordsPerTarget >= 180) {
      effectiveMaxWords = wordsPerTarget;
    }
    if (charsPerTarget < effectiveMaxChars && charsPerTarget >= 1200) {
      effectiveMaxChars = charsPerTarget;
    }
  }

  const windows: ContextWindow[] = [];
  let curPieces: typeof pieces = [];
  let curWords = 0;
  let curChars = 0;
  let curPages = new Set<string>();

  const flush = () => {
    if (curPieces.length === 0) return;
    const parts: string[] = [];
    let lastPage = -1;
    let lastDoc = "";
    for (const p of curPieces) {
      let prefix = "";
      if (p.chunk.documentId !== lastDoc) {
        prefix += `[DOCUMENT : ${p.chunk.fileName}] `;
        lastDoc = p.chunk.documentId;
        lastPage = -1;
      }
      if (p.chunk.pageNumber !== lastPage) {
        prefix += `[P.${p.chunk.pageNumber}]\n`;
        lastPage = p.chunk.pageNumber;
      }
      parts.push(`${prefix}${p.text}`);
    }
    const winChunks = curPieces.map((p) => p.chunk);
    const text = truncateToContextBudget(
      parts.join("\n\n"),
      maxWordsCap,
      maxCharsCap
    );
    windows.push({
      text,
      chunks: winChunks,
      pageRange: computePageRangeLabel(winChunks),
      wordCount: countWords(text),
    });
    curPieces = [];
    curWords = 0;
    curChars = 0;
    curPages = new Set<string>();
  };

  for (let i = 0; i < pieces.length; i += 1) {
    const piece = { ...pieces[i] };
    const pieceChars = piece.text.length + 18;
    const pageKey = `${piece.chunk.documentId}:${piece.chunk.pageNumber}`;
    const isNewPage = !curPages.has(pageKey);
    const exceedsPageCap = Boolean(
      opts?.maxPages &&
        opts.maxPages > 0 &&
        isNewPage &&
        curPages.size >= opts.maxPages &&
        curWords >= 90
    );

    if (
      curPieces.length > 0 &&
      (curWords + piece.words > effectiveMaxWords ||
        curChars + pieceChars > effectiveMaxChars ||
        exceedsPageCap)
    ) {
      let shiftedShortTail: (typeof pieces)[number] | null = null;
      const tail = curPieces[curPieces.length - 1];
      if (
        curPieces.length >= 2 &&
        tail.words < 40 &&
        tail.chunk.documentId === piece.chunk.documentId &&
        tail.words + piece.words <= maxWordsCap
      ) {
        shiftedShortTail = curPieces.pop()!;
      } else if (tail.chunk.documentId === piece.chunk.documentId) {
        const { body, heading } = popTrailingOrphanHeading(tail.text);
        if (heading) {
          tail.text = body;
          tail.words = countWords(body);
          if (!piece.text.startsWith(heading)) {
            piece.text = `${heading}\n${piece.text}`;
            piece.words = countWords(piece.text);
          }
        }
      }

      flush();

      if (shiftedShortTail) {
        curPieces.push(shiftedShortTail);
        curWords += shiftedShortTail.words;
        curChars += shiftedShortTail.text.length + 18;
        curPages.add(
          `${shiftedShortTail.chunk.documentId}:${shiftedShortTail.chunk.pageNumber}`
        );
      }
    }
    curPieces.push(piece);
    curWords += piece.words;
    curChars += piece.text.length + 18;
    curPages.add(pageKey);
  }
  if (curPieces.length > 0) {
    const lastTail = curPieces[curPieces.length - 1];
    const { body } = popTrailingOrphanHeading(lastTail.text);
    lastTail.text = body;
    lastTail.words = countWords(body);
    flush();
  }

  // Only merge tiny isolated windows (< 110 words) and strictly respect both word and page caps
  const mergedPageLimit = opts?.maxPages ? opts.maxPages + 2 : 10;
  let wi = 0;
  while (wi < windows.length && windows.length > 1) {
    if (windows[wi].wordCount >= 110) {
      wi += 1;
      continue;
    }
    const leftIdx = wi === 0 ? 0 : wi - 1;
    const a = windows[leftIdx];
    const b = windows[leftIdx + 1];
    const mergedChunks = [...a.chunks, ...b.chunks];
    const combinedDistinctPages = new Set(
      mergedChunks.map((c) => `${c.documentId}:${c.pageNumber}`)
    ).size;

    if (
      a.wordCount + b.wordCount > effectiveMaxWords ||
      combinedDistinctPages > mergedPageLimit
    ) {
      wi += 1;
      continue;
    }

    const mergedText = truncateToContextBudget(
      `${a.text}\n\n${b.text}`,
      maxWordsCap,
      maxCharsCap
    );
    windows.splice(leftIdx, 2, {
      text: mergedText,
      chunks: mergedChunks,
      pageRange: computePageRangeLabel(mergedChunks),
      wordCount: countWords(mergedText),
    });
    wi = Math.max(0, leftIdx);
  }

  if (windows.length <= maxWindows) {
    return windows;
  }

  // Only if an extraordinary document produces > maxWindows, sample evenly across the entire document
  return Array.from(
    { length: maxWindows },
    (_, i) => windows[Math.floor((i * (windows.length - 1)) / (maxWindows - 1))]
  );
}

export function computeSummaryWindowOptions(
  chunks: SourceChunk[],
  fullCourseMode = true
): {
  maxWords: number;
  maxChars: number;
  maxPages?: number;
  targetMinWindows?: number;
  maxWindows: number;
} {
  if (!fullCourseMode) {
    return { maxWords: 2000, maxChars: 12000, maxWindows: 3 };
  }
  const distinctPageCount = new Set(
    chunks.map((c) => `${c.documentId}:${c.pageNumber}`)
  ).size;
  const totalSourceWords = chunks.reduce(
    (sum, c) => sum + countWords(c.content),
    0
  );
  const maxPagesPerSummaryWindow =
    distinctPageCount >= 45
      ? 8
      : distinctPageCount >= 20
      ? 6
      : distinctPageCount >= 8
      ? 4
      : 2;
  const minByPages =
    distinctPageCount >= 6
      ? Math.ceil(distinctPageCount / maxPagesPerSummaryWindow)
      : Math.max(1, Math.ceil(distinctPageCount / 2));
  const minByWords = Math.max(1, Math.ceil(totalSourceWords / 650));
  const targetMinWindows = Math.min(24, Math.max(minByPages, minByWords));

  return {
    maxWords: 780,
    maxChars: 5200,
    maxPages: maxPagesPerSummaryWindow,
    targetMinWindows,
    maxWindows: 40,
  };
}

interface ParsedSummaryMarkdown {
  title?: string;
  subsections: SummarySubSection[];
  pitfalls: string[];
}

const EMOJI_PATTERN =
  "(?:[\\uD800-\\uDBFF][\\uDC00-\\uDFFF]|[\\u2190-\\u2BFF])\\uFE0F?";
const ICON_RE = new RegExp(`^(${EMOJI_PATTERN})\\s*(.*)$`);
const CALLOUT_RE = new RegExp(
  `^(${EMOJI_PATTERN})?\\s*(?:\\*\\*([^*]+)\\*\\*)?\\s*[:：]?\\s*(.*)$`
);

function stripMd(text: string): string {
  return text.replace(/\*\*/g, "").replace(/^[#>\s]+/, "").trim();
}

const ADMIN_SUBSECTION_TITLE_RE =
  /^(?:plan(?:\s+(?:du\s+cours|de\s+la\s+s[eé]ance|d['’]expos[eé]|g[eé]n[eé]ral))?|sommaire|table\s+des\s+mati[eè]res|programme\s+du\s+cours|objectifs?\s+(?:p[eé]dagogiques?|d['’]apprentissage|du\s+cours|de\s+la\s+s[eé]ance|g[eé]n[eé]raux|sp[eé]cifiques)|pr[eé]-?requis|modalit[eé]s?\s+d['’][eé]valuation|bibliographie|r[eé]f[eé]rences?\s+bibliographiques?|r[eé]f[eé]rences?)$/i;

const GENERIC_CONCEPT_LEAD_RE =
  /^(?:introduction|conclusion|g[eé]n[eé]ralit[eé]s|d[eé]finition|exemple|remarque|rappel|synth[eè]se|objectifs?|plan|sommaire|attention|note|important|bilan|r[eé]sum[eé])$/i;

const HOLLOW_BULLET_LEAD_RE =
  /^(?:rappel(?:\s+(?:anatomique|physiologique))?|introduction|g[eé]n[eé]ralit[eé]s|plan|sommaire)$/i;

/** Deterministic parser for the markdown the model is asked to produce. */
function parseSummaryMarkdown(raw: string): ParsedSummaryMarkdown {
  const lines = raw.replace(/\r/g, "").split("\n");
  let title: string | undefined;
  const subsections: SummarySubSection[] = [];
  const pitfalls: string[] = [];
  let inPitfalls = false;
  let tableBuf: string[] = [];
  const holder: { current: SummarySubSection | null } = { current: null };

  const ensureCurrent = (): SummarySubSection => {
    if (!holder.current) {
      holder.current = {
        icon: "📌",
        title: "Points essentiels",
        callouts: [],
        bullets: [],
        table: null,
      };
      subsections.push(holder.current);
    }
    return holder.current;
  };

  const flushTable = () => {
    if (tableBuf.length >= 2) {
      const parsedRows = tableBuf.map((l) =>
        l
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split("|")
          .map((c) => c.trim())
      );
      const headers = parsedRows[0];
      const rawBody = parsedRows
        .slice(1)
        .filter((r) => !r.every((c) => /^:?-{2,}:?$/.test(c)));

      const seenRowKeys = new Set<string>();
      const uniqueRows: string[][] = [];
      for (const r of rawBody) {
        const normalized = headers.map((_, i) => r[i] ?? "");
        const joined = normalized.join(" ").trim();
        if (
          !joined ||
          /^(?:valeur|colonne [a-z0-9]|donn[ée]e\s*(?:r[ée]elle\s*)?[a-z0-9]+|[ée]l[ée]ment\s*r[ée]el\s*[a-z0-9]+|caract[ée]ristique\s*\d|\.{3}|-)+$/i.test(
            joined
          ) ||
          normalized.some((cell) => hasGenericPlaceholderLeak(cell))
        ) {
          continue;
        }
        const key = normalized.map((c) => c.toLowerCase()).join("|");
        if (seenRowKeys.has(key)) continue;
        seenRowKeys.add(key);
        uniqueRows.push(normalized);
      }

      if (headers.length >= 2 && uniqueRows.length >= 2) {
        const cur = ensureCurrent();
        if (!cur.table) {
          cur.table = {
            headers,
            rows: uniqueRows,
          };
        }
      }
    }
    tableBuf = [];
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();

    if (trimmed.startsWith("|")) {
      tableBuf.push(trimmed);
      continue;
    }
    if (tableBuf.length > 0) flushTable();
    if (!trimmed || /^```/.test(trimmed) || /^-{3,}$/.test(trimmed)) continue;

    const titleMatch = trimmed.match(/^(?:TITRE|TITLE)\s*:\s*(.+)$/i);
    if (titleMatch) {
      title = stripMd(titleMatch[1]);
      continue;
    }
    const h1 = trimmed.match(/^#\s+(.+)$/);
    if (h1) {
      title = title || stripMd(h1[1]);
      continue;
    }

    const h2 = trimmed.match(/^#{2,4}\s+(.+)$/);
    if (h2) {
      inPitfalls = false;
      const text = h2[1].trim();
      const im = text.match(ICON_RE);
      const sub: SummarySubSection = {
        icon: im ? im[1] : "📌",
        title: stripMd(im ? im[2] : text) || "Points essentiels",
        callouts: [],
        bullets: [],
        table: null,
      };
      subsections.push(sub);
      holder.current = sub;
      continue;
    }

    if (
      !/^[-*•]\s/.test(trimmed) &&
      /^(?:#{1,4}\s*)?(?:⚠️\s*)?(?:\*\*)?(?:PI[ÈE]GES|Points? de vigilance)\b/i.test(
        trimmed
      )
    ) {
      inPitfalls = true;
      continue;
    }

    if (trimmed.startsWith(">")) {
      const inner = trimmed.replace(/^>\s*/, "");
      const m = inner.match(CALLOUT_RE);
      const icon = m?.[1] || "💡";
      const ctitle = (m?.[2] || "À retenir").replace(/\s*[:：]\s*$/, "").trim();
      const text = (m?.[3] || "").trim();
      if (
        (text || m?.[2]) &&
        !isMetaApologyOrHollowText(ctitle) &&
        !isMetaApologyOrHollowText(text)
      ) {
        ensureCurrent().callouts!.push({
          type: icon.startsWith("🚨")
            ? "ALERT"
            : icon.startsWith("⚠")
            ? "RULE"
            : icon.startsWith("📅")
            ? "KEY_DATE"
            : "DEFINITION",
          icon,
          title: ctitle,
          text: text || undefined,
        });
      }
      continue;
    }

    const bulletMatch = rawLine.match(/^(\s*)(?:[-*•]|\d+[.)])\s+(.*)$/);
    if (bulletMatch) {
      const indent = bulletMatch[1].replace(/\t/g, "  ").length;
      const body = bulletMatch[2].trim();
      if (
        !body ||
        hasGenericPlaceholderLeak(body) ||
        isMetaApologyOrHollowText(body)
      ) {
        continue;
      }

      if (inPitfalls) {
        pitfalls.push(stripMd(body));
        continue;
      }

      const cur = ensureCurrent();
      const lastBullet = cur.bullets![cur.bullets!.length - 1];
      if (indent >= 2 && lastBullet) {
        lastBullet.subItems = [...(lastBullet.subItems || []), body];
        continue;
      }

      const lm = body.match(/^\*\*([^*]+)\*\*\s*[:：\-–]?\s*(.*)$/);
      if (lm && lm[2].trim()) {
        const cleanLead = lm[1].replace(/\s*[:：]\s*$/, "").trim();
        const cleanBody = lm[2].trim();
        if (
          hasGenericPlaceholderLeak(cleanLead) ||
          hasGenericPlaceholderLeak(cleanBody) ||
          isMetaApologyOrHollowText(cleanBody)
        ) {
          continue;
        }
        const leadNorm = cleanLead.replace(/[:.\-–]+$/, "").trim();
        if (
          HOLLOW_BULLET_LEAD_RE.test(leadNorm) &&
          (cleanBody.length < 45 ||
            !/\d|%|µm|mm|cm|ml|mg|g|kg|mmol|ui|°c|\b[a-zà-ÿ]*[a-zà-ÿ]{7,}\b/i.test(
              cleanBody.replace(/\b(?:document|extrait|introduction|g[eé]n[eé]rale|notamment|concernant|mentionne|sp[eé]cifiques?|d[eé]tails?|structures?)\b/gi, "")
            ))
        ) {
          continue;
        }
        cur.bullets!.push({
          lead: cleanLead,
          text: cleanBody,
        });
      } else {
        cur.bullets!.push({ text: body });
      }
      continue;
    }

    if (inPitfalls) {
      if (!isMetaApologyOrHollowText(trimmed)) {
        pitfalls.push(stripMd(trimmed));
      }
      continue;
    }

    if (isMetaApologyOrHollowText(trimmed)) {
      continue;
    }

    const cur = ensureCurrent();
    if (
      !cur.intro &&
      cur.bullets!.length === 0 &&
      cur.callouts!.length === 0
    ) {
      cur.intro = trimmed;
    } else {
      cur.bullets!.push({ text: trimmed });
    }
  }
  if (tableBuf.length > 0) flushTable();

  return {
    title,
    pitfalls,
    subsections: subsections.filter((s) => {
      const cleanSubTitle = (s.title || "").replace(/[:.\-–]+$/, "").trim();
      if (ADMIN_SUBSECTION_TITLE_RE.test(cleanSubTitle)) return false;
      return (
        (s.callouts?.length || 0) > 0 ||
        (s.bullets?.length || 0) > 0 ||
        Boolean(s.table) ||
        Boolean(s.intro)
      );
    }),
  };
}

export async function generateStudioArtifact(params: {
  kind: StudioArtifactKind;
  chunks: SourceChunk[];
  title?: string;
  prompt?: string;
  isPublic?: boolean;
  visualMode?: "AUTO" | "VISUAL_PRIORITY";
  courseImages?: ExtractedCourseImage[];
  pageImagesBase64?: PageImageInput[];
  onProgress?: (percent: number, detailLabel: string) => void;
  shouldStop?: () => boolean;
}): Promise<{
  title: string;
  content: StudioArtifactContent;
  usedAi: boolean;
  emptySourceText?: boolean;
}> {
  const {
    kind,
    chunks,
    prompt,
    visualMode,
    pageImagesBase64,
    onProgress,
    shouldStop,
  } = params;
  const fullCourseMode = true;
  const sources = buildSourceRefs(chunks);

  const orderedChunks = fullCourseMode
    ? [...chunks]
    : [
        ...chunks.filter((c) => c.content.includes("[REPÈRE VISUEL")),
        ...chunks.filter((c) => !c.content.includes("[REPÈRE VISUEL")),
      ];

  const defaultTopic =
    prompt?.trim().slice(0, 72) ||
    chunks[0]?.documentTitle ||
    chunks[0]?.ueTitle ||
    "Synthèse de cours";

  // Gather extracted course images for QUIZ / FLASHCARDS if not pre-supplied
  let effectiveImages: ExtractedCourseImage[] = Array.isArray(params.courseImages)
    ? [...params.courseImages]
    : [];

  if (
    effectiveImages.length === 0 &&
    (kind === "QUIZ" || kind === "FLASHCARDS") &&
    orderedChunks.length > 0
  ) {
    const docIds = Array.from(
      new Set(orderedChunks.map((c) => c.documentId).filter(Boolean))
    ).slice(0, 12);
    if (docIds.length > 0) {
      const dbDocs = await prisma.document.findMany({
        where: { id: { in: docIds } },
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
      effectiveImages = await extractCourseImagesForDocuments(
        dbDocs.map((d) => ({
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
      );
    }
  }

  // Persist client-rendered PDF page captures into extracted image cache when needed
  if (
    Array.isArray(pageImagesBase64) &&
    pageImagesBase64.length > 0 &&
    (kind === "QUIZ" || kind === "FLASHCARDS")
  ) {
    const docLookup = new Map<string, SourceChunk>();
    for (const c of orderedChunks) {
      if (c.documentId && !docLookup.has(c.documentId)) {
        docLookup.set(c.documentId, c);
      }
    }
    for (const pImg of pageImagesBase64.slice(0, 8)) {
      const targetDocId = pImg.documentId || orderedChunks[0]?.documentId;
      if (!targetDocId) continue;
      const docMeta = docLookup.get(targetDocId) || orderedChunks[0];
      if (!docMeta) continue;
      const pageChunkText = orderedChunks
        .filter(
          (c) =>
            c.documentId === targetDocId && c.pageNumber === pImg.pageNumber
        )
        .map((c) => c.content)
        .join("\n");

      const existingIdx = effectiveImages.findIndex(
        (ei) =>
          ei.documentId === targetDocId && ei.pageNumber === pImg.pageNumber
      );

      if (existingIdx >= 0) {
        if (
          pImg.pdfTextBoxes &&
          pImg.pdfTextBoxes.length >= 2 &&
          !effectiveImages[existingIdx].overlayBoxes
        ) {
          effectiveImages[existingIdx] = {
            ...effectiveImages[existingIdx],
            overlayBoxes: pImg.pdfTextBoxes,
          };
        }
        continue;
      }

      const saved = await saveClientRenderedPageImage(
        {
          id: docMeta.documentId,
          title: pImg.documentTitle || docMeta.documentTitle,
          fileName: docMeta.fileName,
          localPath: "",
          chapterTitle: docMeta.chapterTitle,
          ueId: docMeta.ueId,
          ueCode: docMeta.ueCode,
          ueTitle: docMeta.ueTitle,
        },
        {
          pageNumber: pImg.pageNumber,
          base64: pImg.base64,
          contextText: pageChunkText,
          overlayBoxes: pImg.pdfTextBoxes,
        }
      );
      if (saved) {
        effectiveImages.push(saved);
      }
    }
  }

  const hasTextSources = hasUsableChunksText(orderedChunks);

  // Hard safety guard: only abort when NEITHER text chunks NOR course images exist
  if (!hasTextSources && effectiveImages.length === 0) {
    const uniqueDocIds = Array.from(
      new Set(orderedChunks.map((c) => c.documentId).filter(Boolean))
    );
    console.error(
      `[Studio] Génération ${kind} annulée : texte extrait vide ou PDF scanné sans texte exploitable (documents: ${
        uniqueDocIds.join(", ") || "aucun"
      }). Aucun appel Ollama effectué.`
    );
    if (uniqueDocIds.length === 1) {
      await setDocumentProcessingStatus(
        uniqueDocIds[0],
        "ERROR",
        "PDF scanné ou sans texte exploitable (OCR requis)"
      ).catch(() => null);
    }

    if (kind === "FLASHCARDS") {
      return {
        title: params.title?.trim() || `Flashcards — ${defaultTopic}`,
        usedAi: false,
        emptySourceText: true,
        content: { kind: "FLASHCARDS", cards: [], sources },
      };
    }
    if (kind === "QUIZ") {
      return {
        title: params.title?.trim() || `Quiz — ${defaultTopic}`,
        usedAi: false,
        emptySourceText: true,
        content: { kind: "QUIZ", questions: [], sources },
      };
    }
    if (kind === "SVG_DIAGRAM") {
      const emptyTitle = params.title?.trim() || `Schéma : ${defaultTopic}`;
      const svg = compileSwissEditorialSvg({
        title: emptyTitle,
        subtitle: "PDF sans texte exploitable",
        layout: "FLOW",
        nodes: [],
        edges: [],
        sources,
      });
      return {
        title: emptyTitle,
        usedAi: false,
        emptySourceText: true,
        content: {
          kind: "SVG_DIAGRAM",
          title: emptyTitle,
          subtitle: "PDF sans texte exploitable",
          layout: "FLOW",
          nodes: [],
          edges: [],
          svg,
          sources,
        },
      };
    }
    return {
      title: params.title?.trim() || `Fiche — ${defaultTopic}`,
      usedAi: false,
      emptySourceText: true,
      content: {
        kind: "SUMMARY",
        pipeline: "FULL_V6",
        overview: "Aucun texte exploitable détecté dans ce document (PDF scanné ou vide).",
        sections: [],
        keyConcepts: [],
        examPitfalls: [],
        sources,
      },
    };
  }

  let visualContextNote = "";
  if (Array.isArray(pageImagesBase64) && pageImagesBase64.length > 0) {
    const descriptions: string[] = [];
    for (const img of pageImagesBase64.slice(0, 2)) {
      const desc = await describeImageWithOllama(img.base64, prompt);
      if (desc) {
        descriptions.push(
          `[ANALYSE VISUELLE PAGE ${img.pageNumber}${
            img.documentTitle ? ` (${img.documentTitle})` : ""
          }]\n${desc}`
        );
      }
    }
    if (descriptions.length > 0) {
      visualContextNote = `${descriptions.join("\n\n")}\n\n`;
    }
  }

  const contextText = truncateToContextBudget(
    visualContextNote + formatChunksForPrompt(orderedChunks, 900, 10),
    2000,
    12000
  );

  const customContextBlock = prompt?.trim()
    ? `\nOBJECTIF ET CONTEXTE PRIORITAIRE DE L'ÉTUDIANT :\n« ${prompt.trim()} »\nAdapte impérativement les explications, exemples et questions à ce que l'étudiant cherche à comprendre.\n`
    : "";

  if (kind === "SVG_DIAGRAM") {
    onProgress?.(20, "Génération du schéma vectoriel .SVG...");
    const aiDiagram = await callOllamaJson<{
      title?: string;
      subtitle?: string;
      layout?: "FLOW" | "HIERARCHY" | "RADIAL";
      nodes?: SvgNodeSpec[];
      edges?: SvgEdgeSpec[];
    }>(
      `À partir des extraits de cours ci-dessous, conçois un schéma conceptuel rigoureux en français sur : "${defaultTopic}".
${customContextBlock}
DESCRIPTION DES CHAMPS JSON ATTENDUS :
- "title" : titre court et précis résumant le sujet exact du schéma.
- "subtitle" : sous-titre académique précisant le domaine scientifique traité.
- "layout" : une valeur parmi "FLOW", "HIERARCHY" ou "RADIAL".
- "nodes" : tableau de 4 à 6 nœuds maximum, chacun contenant :
  - "id" : identifiant séquentiel ("n1" à "n6").
  - "code" : repère court d'étape ou de catégorie tiré du cours.
  - "label" : intitulé exact du concept tiré du document.
  - "detail" : explication factuelle concise (8 à 14 mots) fondée sur le cours.
- "edges" : tableau de liaisons entre nœuds, chacune contenant "from", "to" (identifiants de nœuds existants) et "label" (relation causale ou fonctionnelle réelle issue du cours).

EXTRAITS DU COURS :
${contextText}`,
      {
        system:
          "Tu es Spix, professeur universitaire vétérinaire spécialisé dans la synthèse visuelle scientifique.",
        format: SVG_DIAGRAM_SCHEMA,
        numPredict: 1400,
      }
    );

    let nodes: SvgNodeSpec[] = [];
    let edges: SvgEdgeSpec[] = [];
    let diagramTitle = params.title?.trim() || `Schéma : ${defaultTopic}`;
    let subtitle = `${chunks[0]?.ueCode || "ARA"} · ${chunks[0]?.documentTitle || "COURS"}`;
    let layout: "FLOW" | "HIERARCHY" | "RADIAL" = "FLOW";
    let usedAi = false;

    const validAiNodes = Array.isArray(aiDiagram?.nodes)
      ? aiDiagram.nodes.filter(
          (n) =>
            n?.label &&
            !hasGenericPlaceholderLeak(n.label) &&
            !hasGenericPlaceholderLeak(n.detail)
        )
      : [];

    if (validAiNodes.length >= 2) {
      usedAi = true;
      nodes = validAiNodes.slice(0, 6).map((n, idx) => ({
        id: n.id || `n${idx + 1}`,
        code: n.code || `0${idx + 1}`,
        label: n.label || `Concept ${idx + 1}`,
        detail: n.detail || "",
        color: SWISS_COLORS[idx % SWISS_COLORS.length],
      }));
      edges = Array.isArray(aiDiagram?.edges)
        ? aiDiagram.edges.filter((e) => !hasGenericPlaceholderLeak(e.label))
        : [];
      if (aiDiagram?.title && !hasGenericPlaceholderLeak(aiDiagram.title)) {
        diagramTitle = aiDiagram.title;
      }
      if (aiDiagram?.subtitle && !hasGenericPlaceholderLeak(aiDiagram.subtitle)) {
        subtitle = aiDiagram.subtitle;
      }
      if (
        aiDiagram?.layout === "HIERARCHY" ||
        aiDiagram?.layout === "RADIAL" ||
        aiDiagram?.layout === "FLOW"
      ) {
        layout = aiDiagram.layout;
      }
    } else {
      const usedChunks = chunks.slice(0, 5);
      nodes = usedChunks.map((c, idx) => {
        const sents = splitSentences(c.content);
        const firstSent = sents[0] || c.content.slice(0, 90);
        const shortLabel =
          firstSent.split(/\s+/).slice(0, 5).join(" ") || c.chapterTitle;
        return {
          id: `n${idx + 1}`,
          code: `${c.ueCode} · P.${c.pageNumber}`,
          label: shortLabel,
          detail: firstSent,
          color: SWISS_COLORS[idx % SWISS_COLORS.length],
        };
      });
      edges = nodes.slice(0, -1).map((n, idx) => ({
        from: n.id,
        to: nodes[idx + 1].id,
        label: "suite",
      }));
    }

    const svg = compileSwissEditorialSvg({
      title: diagramTitle,
      subtitle,
      layout,
      nodes,
      edges,
      sources,
    });

    onProgress?.(100, "Schéma .SVG terminé");
    return {
      title: diagramTitle,
      usedAi,
      content: {
        kind: "SVG_DIAGRAM",
        title: diagramTitle,
        subtitle,
        layout,
        nodes,
        edges,
        svg,
        sources,
      },
    };
  }

  if (kind === "FLASHCARDS") {
    // Pack consecutive pages into dense context-safe windows (zero artificial over-splitting)
    const windows = fullCourseMode
      ? splitChunksIntoContextWindows(orderedChunks, {
          maxWords: 1750,
          maxChars: 10500,
          maxWindows: 25,
        })
      : splitChunksIntoContextWindows(orderedChunks.slice(0, 12), {
          maxWords: 1800,
          maxChars: 10500,
          maxWindows: 1,
        });

    const targetCount = fullCourseMode
      ? Math.min(72, Math.max(18, windows.length * 10 + (effectiveImages.length > 0 ? 6 : 0)))
      : 10;
    const title =
      params.title?.trim() ||
      (fullCourseMode
        ? `Flashcards complètes — ${chunks[0]?.documentTitle || defaultTopic}`
        : `Flashcards ciblées : ${defaultTopic}`);

    const flashcardsSystemPrompt = `Tu es un créateur de flashcards pédagogiques universitaires vétérinaires exigeant et rigoureux.
RÈGLES PÉDAGOGIQUES ET JSON STRICTES (objet contenant le tableau "cards") :
- AUTONOMIE TOTALE OBLIGATOIRE : chaque flashcard doit être compréhensible sans voir le polycopié. INTERDIT de faire référence à une figure, un tableau, un schéma, une diapo, une image, un graphique, un extrait ou à un cas clinique incomplet.
- ZÉRO QUESTION ADMINISTRATIVE : interdit d'interroger sur le plan du cours, le sommaire, les objectifs pédagogiques, les pré-requis, le nom de l'enseignant ou la bibliographie.
- "front" : une question directe, courte et autonome en une seule phrase (10 à 22 mots) portant sur une valeur exacte, un mécanisme, un rôle anatomique/physiologique ou une distinction réelle du document. Interdit de formuler une question méta sur la page ou de recopier une phrase brute.
- "back" : la réponse exacte, nette et concise en 1 à 2 phrases en mettant le terme ou la valeur clé en gras au début.
- "tag" : une catégorie thématique courte en majuscules adaptée à la discipline.
- "sourcePage" : l'entier correspondant au numéro de page exact [P.X] indiqué dans les extraits.`;

    const cards: FlashcardItem[] = [];
    const seenFronts = new Set<string>();
    let anyAiUsed = false;

    if (effectiveImages.length > 0 && !shouldStop?.()) {
      onProgress?.(10, "Extraction de flashcards visuelles...");
      const visualFc = await generateVisualFlashcardsFromCourseImages({
        images: effectiveImages,
        prompt,
        shouldStop,
      });
      if (visualFc.usedAi) anyAiUsed = true;
      for (const vc of visualFc.cards) {
        if (cards.length >= targetCount) break;
        const normKey = vc.imageUrl
          ? `img:${vc.imageUrl}`
          : vc.front.toLowerCase().slice(0, 80);
        if (!seenFronts.has(normKey)) {
          seenFronts.add(normKey);
          cards.push(vc);
        }
      }
    }

    const runFlashcardPass = async (
      win: ContextWindow,
      passLabel: string,
      desiredCount: number,
      avoidHint = ""
    ) => {
      if (!hasUsableText(win.text)) return;

      const aiCards = await callOllamaJson<{
        cards?: Array<{
          front?: string;
          back?: string;
          tag?: string;
          sourcePage?: number;
        }>;
      }>(
        `Génère exactement ${desiredCount} flashcards de révision active fondées uniquement sur les faits, valeurs chiffrées, définitions, mécanismes et critères présents dans les extraits ci-dessous.
${passLabel}
${customContextBlock}${avoidHint}
EXTRAITS DU COURS (${win.pageRange}) :
${win.text}`,
        {
          system: flashcardsSystemPrompt,
          format: FLASHCARDS_SCHEMA,
          arrayKeys: ["cards"],
          numPredict: Math.min(2200, Math.max(700, desiredCount * 160)),
        }
      );

      if (
        aiCards?.cards &&
        Array.isArray(aiCards.cards) &&
        aiCards.cards.length > 0
      ) {
        for (let idx = 0; idx < aiCards.cards.length; idx += 1) {
          if (cards.length >= targetCount) break;
          const c = aiCards.cards[idx];
          if (!c.front || !c.back) continue;
          const cleanFront = String(c.front).trim();
          const cleanBack = String(c.back).trim();
          if (
            cleanFront.length < 10 ||
            cleanBack.length < 4 ||
            isLowQualityExcerptQuestion(cleanFront, undefined, cleanBack) ||
            hasGenericPlaceholderLeak(c.tag)
          ) {
            continue;
          }
          const normKey = cleanFront.toLowerCase().slice(0, 60);
          if (seenFronts.has(normKey)) continue;
          seenFronts.add(normKey);
          anyAiUsed = true;

          const src = resolveSourceChunkByPage(win.chunks, c.sourcePage, idx);
          cards.push({
            id: `fc-${cards.length + 1}-${crypto.randomUUID().slice(0, 4)}`,
            front: cleanFront,
            back: cleanBack,
            tag: String(c.tag || src?.ueCode || "NOTION CLÉ").trim(),
            documentId: src?.documentId || "",
            fileName: src?.fileName || "document.pdf",
            pageNumber: src?.pageNumber || 1,
            ueId: src?.ueId || "",
          });
        }
      }
    };

    const perWindowCount = fullCourseMode
      ? Math.max(8, Math.ceil(targetCount / Math.max(1, windows.length)))
      : 10;

    for (let sIdx = 0; sIdx < windows.length; sIdx += 1) {
      if (shouldStop?.() || cards.length >= targetCount) break;

      const win = windows[sIdx];
      onProgress?.(
        Math.round((sIdx / Math.max(1, windows.length)) * 100),
        `Flashcards (${win.pageRange} · Lot ${sIdx + 1}/${windows.length})`
      );

      const scopeHint = fullCourseMode
        ? `PARTIE ${sIdx + 1}/${windows.length} DU COURS (${win.pageRange}) : couvre les valeurs, définitions et mécanismes clés présents dans ces pages.`
        : "Focus ciblé et exigeant sur la notion demandée par l'étudiant.";

      const avoidList = cards
        .slice(-10)
        .map((c) => c.front)
        .join(" | ");
      await runFlashcardPass(
        win,
        scopeHint,
        perWindowCount,
        avoidHintFromList(avoidList)
      );
    }

    // Single AI top-up pass only if significantly below targetCount (< 75%)
    if (
      anyAiUsed &&
      cards.length < Math.ceil(targetCount * 0.75) &&
      !shouldStop?.() &&
      windows.length > 0
    ) {
      const deficit = Math.min(10, targetCount - cards.length);
      const topUpWin = windows[0];
      const avoidList = cards
        .slice(-8)
        .map((c) => c.front)
        .join(" | ");
      await runFlashcardPass(
        topUpWin,
        `COMPLÉMENT (${deficit} nouvelles flashcards distinctes) : explore d'autres faits, chiffres ou mécanismes présents dans le texte non encore traités.`,
        deficit,
        avoidHintFromList(avoidList)
      );
    }

    // Only use factual fallback if Ollama was offline or yielded fewer than 6 usable cards
    if ((!anyAiUsed || cards.length < 6) && cards.length < targetCount && !shouldStop?.()) {
      const factCards = buildFactFlashcardsFromChunks(
        orderedChunks,
        targetCount - cards.length,
        seenFronts
      );
      for (const fc of factCards) {
        if (cards.length >= targetCount) break;
        cards.push({
          id: `fc-${cards.length + 1}-${crypto.randomUUID().slice(0, 4)}`,
          ...fc,
        });
      }
    }

    onProgress?.(100, `${cards.length} flashcards générées`);
    return {
      title,
      usedAi: anyAiUsed,
      content: {
        kind: "FLASHCARDS",
        cards: cards.slice(0, targetCount),
        sources,
      },
    };
  }

  if (kind === "QUIZ") {
    // Pack consecutive pages into dense context-safe windows (zero artificial over-splitting)
    const windows = fullCourseMode
      ? splitChunksIntoContextWindows(orderedChunks, {
          maxWords: 1750,
          maxChars: 10500,
          maxWindows: 20,
        })
      : splitChunksIntoContextWindows(orderedChunks.slice(0, 12), {
          maxWords: 1800,
          maxChars: 10500,
          maxWindows: 1,
        });

    const visualPriority =
      visualMode === "VISUAL_PRIORITY" ||
      VISUAL_PRIORITY_PROMPT_RE.test(prompt || "");

    const targetCount = fullCourseMode
      ? Math.min(
          45,
          Math.max(
            12,
            windows.length * 7 + (effectiveImages.length > 0 ? 6 : 0)
          )
        )
      : 6;
    const title =
      params.title?.trim() ||
      (visualPriority && effectiveImages.length > 0
        ? `Quiz visuel & schémas — ${chunks[0]?.documentTitle || defaultTopic}`
        : fullCourseMode
        ? `Quiz complet (${targetCount} Q) — ${chunks[0]?.documentTitle || defaultTopic}`
        : `Quiz ciblé : ${defaultTopic}`);

    const quizSystemPrompt = `Tu es un concepteur d'examens universitaires vétérinaires rigoureux.
RÈGLES PÉDAGOGIQUES ET JSON STRICTES (objet contenant le tableau "questions") :
1. AUTONOMIE TOTALE OBLIGATOIRE : chaque question doit être compréhensible sans voir le polycopié. INTERDIT de faire référence à une figure, un tableau, un schéma, une diapo, une image, un graphique, un extrait ou à un cas clinique incomplet (ex. « quel est l'âge du chien ? »).
2. ZÉRO QUESTION ADMINISTRATIVE : interdit d'interroger sur le plan du cours, le sommaire, les objectifs pédagogiques, les pré-requis, le nom de l'enseignant ou la bibliographie.
3. INTERDIT de proposer « Aucune de ces réponses », « Toutes les réponses », « Vrai/Faux ». Les 4 options d'un QCU/QCM doivent être distinctes et de longueur comparable.
Chaque élément de "questions" doit contenir :
- "type" : "QCU" (majoritaire, une seule bonne réponse), "QCM" (2 ou 3 bonnes réponses) ou "QROC" (question ouverte à réponse courte exacte).
- "prompt" : énoncé interrogatif direct, autonome et contextualisé portant sur un fait précis du cours (interdit de recopier des phrases du polycopié en propositions ou de demander quelle phrase figure dans le cours).
- "options" : pour QCU et QCM, un tableau de exactement 4 propositions courtes (1 à 10 mots chacune), homogènes entre elles, plausibles et sans préfixe alphabétique ; pour QROC, un tableau vide.
- "correctIndices" : pour QCU, un tableau contenant l'unique indice base-0 (0 à 3) de la bonne réponse, cohérent avec l'explication ; pour QCM, 2 ou 3 indices base-0 (0 à 3) ; pour QROC, un tableau vide.
- "correctAnswer" : pour QROC uniquement, la réponse exacte attendue en 1 à 4 mots scientifiques tirée du cours (jamais un adverbe ni « oui/non », jamais révélée dans l'énoncé) ; chaîne vide pour QCU/QCM.
- "acceptedKeywords" : pour QROC uniquement, liste des mots-clés scientifiques exacts et synonymes acceptés tirés du cours ; tableau vide pour QCU/QCM.
- "explanation" : justification pédagogique concise rédigée à partir des faits précis du cours.
- "sourcePage" : entier correspondant au numéro de page exact [P.X] figurant dans les extraits.`;

    const questions: RevisionQuestion[] = [];
    const seenPrompts = new Set<string>();
    let anyAiUsed = false;

    if (effectiveImages.length > 0 && !shouldStop?.()) {
      const visualBudget = visualPriority
        ? Math.min(targetCount, 24)
        : Math.min(7, Math.ceil(targetCount * 0.45));
      const visualRes = await generateVisualQuestionsFromCourseImages({
        images: effectiveImages,
        chunks: orderedChunks,
        prompt,
        visualPriority,
        targetVisualQuestions: visualBudget,
        shouldStop,
        onProgress,
      });
      if (visualRes.usedAi) anyAiUsed = true;
      for (const vq of visualRes.questions) {
        if (questions.length >= targetCount) break;
        const pk = `${vq.imageUrl || ""}:${vq.prompt.toLowerCase().slice(0, 60)}`;
        if (!seenPrompts.has(pk)) {
          seenPrompts.add(pk);
          questions.push(vq);
        }
      }
    }

    const runQuizPass = async (
      win: ContextWindow,
      passLabel: string,
      batchSize: number,
      avoidHint = ""
    ) => {
      if (!hasUsableText(win.text)) return;

      const aiQuiz = await callOllamaJson<{
        questions?: Array<{
          type?: "QCU" | "QCM" | "QROC" | "FILL_BLANK";
          prompt?: string;
          options?: string[];
          correctIndices?: number[];
          sentenceWithBlank?: string;
          correctAnswer?: string;
          acceptedKeywords?: string[];
          distractors?: string[];
          explanation?: string;
          sourcePage?: number;
        }>;
      }>(
        `Génère exactement ${batchSize} questions d'examen originales et précises testant les valeurs, seuils, définitions et mécanismes scientifiques extraits du cours ci-dessous.
${passLabel}
${customContextBlock}${avoidHint}
EXTRAITS DU COURS (${win.pageRange}) :
${win.text}`,
        {
          system: quizSystemPrompt,
          format: STUDIO_QUIZ_SCHEMA,
          arrayKeys: ["questions"],
          numPredict: Math.min(2400, Math.max(800, batchSize * 240)),
        }
      );

      if (
        aiQuiz?.questions &&
        Array.isArray(aiQuiz.questions) &&
        aiQuiz.questions.length > 0
      ) {
        for (let idx = 0; idx < aiQuiz.questions.length; idx += 1) {
          if (questions.length >= targetCount) break;
          const q = aiQuiz.questions[idx];
          const src = resolveSourceChunkByPage(win.chunks, q.sourcePage, idx);
          if (!src || !q.prompt) continue;

          const cleanPrompt = q.prompt.trim();
          const promptKey = cleanPrompt.toLowerCase().slice(0, 60);
          if (seenPrompts.has(promptKey)) continue;
          if (hasGenericPlaceholderLeak(q.explanation)) continue;

          if (
            (q.type === "QCU" || q.type === "QCM") &&
            Array.isArray(q.options) &&
            q.options.length === 4 &&
            Array.isArray(q.correctIndices)
          ) {
            const cleanOpts = q.options.map((o) =>
              stripOptionLetterPrefix(String(o))
            );
            const reconciledIndices = reconcileMcqCorrectIndices(
              cleanOpts,
              q.correctIndices,
              q.explanation,
              q.type,
              cleanPrompt
            );
            const requiredMin = q.type === "QCM" ? 2 : 1;
            if (
              reconciledIndices.length < requiredMin ||
              isLowQualityExcerptQuestion(cleanPrompt, cleanOpts)
            ) {
              continue;
            }

            const targetIndices =
              q.type === "QCU" ? [reconciledIndices[0]] : reconciledIndices;
            const shuffled = shuffleOptionsWithIndices(cleanOpts, targetIndices);
            seenPrompts.add(promptKey);
            anyAiUsed = true;
            questions.push({
              id: `sq-${questions.length + 1}`,
              type: q.type,
              ueId: src.ueId,
              ueCode: src.ueCode,
              ueTitle: src.ueTitle,
              chapterTitle: src.chapterTitle,
              documentId: src.documentId,
              documentTitle: src.documentTitle,
              fileName: src.fileName,
              pageNumber: src.pageNumber,
              prompt: cleanPrompt,
              options: shuffled.options,
              correctIndices: shuffled.correctIndices,
              explanation:
                q.explanation?.trim() ||
                `Source : ${src.documentTitle} (p.${src.pageNumber}).`,
              generatedByAi: true,
            });
          } else if (
            q.type === "QROC" &&
            typeof q.correctAnswer === "string" &&
            q.correctAnswer.trim().length > 0 &&
            isValidQrocQuestion(cleanPrompt, q.correctAnswer) &&
            !isLowQualityExcerptQuestion(cleanPrompt, undefined, q.correctAnswer)
          ) {
            seenPrompts.add(promptKey);
            anyAiUsed = true;
            const mainAnswer = q.correctAnswer.trim();
            const kw = Array.isArray(q.acceptedKeywords)
              ? q.acceptedKeywords
                  .map((k) => String(k).trim())
                  .filter((k) => k.length > 0 && !hasGenericPlaceholderLeak(k))
              : [];
            questions.push({
              id: `sq-${questions.length + 1}`,
              type: "QROC",
              ueId: src.ueId,
              ueCode: src.ueCode,
              ueTitle: src.ueTitle,
              chapterTitle: src.chapterTitle,
              documentId: src.documentId,
              documentTitle: src.documentTitle,
              fileName: src.fileName,
              pageNumber: src.pageNumber,
              prompt: cleanPrompt,
              correctAnswer: mainAnswer,
              acceptedKeywords: Array.from(new Set([mainAnswer, ...kw])),
              explanation:
                q.explanation?.trim() ||
                `Réponse attendue : « ${mainAnswer} » (p.${src.pageNumber}).`,
              generatedByAi: true,
            });
          } else if (
            q.type === "FILL_BLANK" &&
            q.sentenceWithBlank &&
            q.correctAnswer &&
            isValidQrocQuestion(cleanPrompt, q.correctAnswer) &&
            !isLowQualityExcerptQuestion(cleanPrompt, undefined, q.correctAnswer)
          ) {
            seenPrompts.add(promptKey);
            anyAiUsed = true;
            const bank = [
              q.correctAnswer,
              ...(Array.isArray(q.distractors) ? q.distractors.slice(0, 3) : []),
            ];
            questions.push({
              id: `sq-${questions.length + 1}`,
              type: "FILL_BLANK",
              ueId: src.ueId,
              ueCode: src.ueCode,
              ueTitle: src.ueTitle,
              chapterTitle: src.chapterTitle,
              documentId: src.documentId,
              documentTitle: src.documentTitle,
              fileName: src.fileName,
              pageNumber: src.pageNumber,
              prompt: cleanPrompt,
              sentenceWithBlank: q.sentenceWithBlank,
              correctAnswer: q.correctAnswer,
              wordBank: bank,
              explanation:
                q.explanation?.trim() ||
                `Terme attendu : « ${q.correctAnswer} » (p.${src.pageNumber}).`,
              generatedByAi: true,
            });
          }
        }
      }
    };

    const batchSizePerWindow = fullCourseMode
      ? Math.max(6, Math.ceil(targetCount / Math.max(1, windows.length)))
      : 6;

    for (let sIdx = 0; sIdx < windows.length; sIdx += 1) {
      if (shouldStop?.() || questions.length >= targetCount) break;

      const win = windows[sIdx];
      onProgress?.(
        Math.round((sIdx / Math.max(1, windows.length)) * 100),
        `Quiz (${win.pageRange} · Lot ${sIdx + 1}/${windows.length})`
      );

      const scopeHint = fullCourseMode
        ? `PARTIE ${sIdx + 1}/${windows.length} DU COURS (${win.pageRange}) : interroge les notions, chiffres et mécanismes clés présents dans ces pages.`
        : "Focus ciblé et exigeant sur ce que l'étudiant cherche à comprendre.";

      const avoidList = questions
        .slice(-8)
        .map((q) => q.prompt)
        .join(" | ");
      await runQuizPass(
        win,
        scopeHint,
        batchSizePerWindow,
        avoidHintFromList(avoidList)
      );
    }

    // Single AI top-up pass only if significantly below targetCount (< 75%)
    if (
      anyAiUsed &&
      questions.length < Math.ceil(targetCount * 0.75) &&
      !shouldStop?.() &&
      windows.length > 0
    ) {
      const deficit = Math.min(6, targetCount - questions.length);
      const topUpWin = windows[0];
      const avoidList = questions
        .slice(-6)
        .map((q) => q.prompt)
        .join(" | ");
      await runQuizPass(
        topUpWin,
        `COMPLÉMENT (${deficit} nouvelles questions distinctes) : interroge d'autres valeurs, cas ou notions non encore posés.`,
        deficit,
        avoidHintFromList(avoidList)
      );
    }

    // Only use factual fallback if Ollama was offline or yielded fewer than 5 usable questions
    if ((!anyAiUsed || questions.length < 5) && questions.length < targetCount && !shouldStop?.()) {
      const factQuestions = buildFactQuestionsFromChunks(
        orderedChunks,
        targetCount - questions.length,
        seenPrompts
      );
      for (const fq of factQuestions) {
        if (questions.length >= targetCount) break;
        questions.push({
          ...fq,
          id: `sq-${questions.length + 1}`,
        });
      }
    }

    onProgress?.(100, `${questions.length} questions générées`);
    return {
      title,
      usedAi: anyAiUsed,
      content: {
        kind: "QUIZ",
        questions: questions.slice(0, targetCount),
        sources,
      },
    };
  }

  // SUMMARY: Full-course structured "Fiche de Révision Ultime" (public 95%) vs targeted (private 5%)
  const title =
    params.title?.trim() ||
    (fullCourseMode
      ? `Fiche de Révision Ultime — ${chunks[0]?.documentTitle || defaultTopic}`
      : `Fiche Ciblée : ${defaultTopic}`);

  // Context-window-safe sequential splitting enforcing both word and page caps per chapter
  const windows = splitChunksIntoContextWindows(
    orderedChunks,
    computeSummaryWindowOptions(orderedChunks, fullCourseMode)
  );

  const sectionEntries: Array<{ section: SummarySection; usedAi: boolean }> = [];
  const completedSectionTitles: string[] = [];
  const allConcepts: SummaryPayload["keyConcepts"] = [];
  const seenTerms = new Set<string>();
  const allPitfalls: string[] = [];
  const seenPitfalls = new Set<string>();
  let anyAiUsed = false;

  // Static system prompt kept identical across all windows & documents for Ollama KV-cache prefix reuse
  const summarySystemPrompt = `Tu es un major de promotion vétérinaire qui rédige une fiche de révision universitaire dense, approfondie et directement exploitable pour un examen de physiologie ou de médecine vétérinaire.

RÈGLES IMPÉRATIVES :
1. ZÉRO PHRASE CREUSE OU TÉLÉGRAPHIQUE : il est strictement interdit d'écrire des généralités superficielles d'une ligne (ex. « X est essentiel pour Y », « X joue un rôle dans Y », « X présente des particularités régionales », « Le document mentionne... »). Chaque phrase doit contenir une information scientifique précise, complète et utile en partiel.
2. PROFONDEUR MÉCANISTIQUE OBLIGATOIRE SUR CHAQUE PUCE : chaque puce principale (« - **Concept / Organe / Mécanisme** : ... ») doit être un développement complet de 25 à 55 mots détaillant :
   - QUOI : définition exacte, nature anatomique, biochimique ou hémodynamique, localisation précise ;
   - COMMENT : chaîne causale complète étape par étape (stimulus -> capteur/récepteur -> voie nerveuse ou médiateur hormonal -> récepteur cible -> effecteur -> réponse physiologique) ;
   - COMBIEN : toutes les valeurs chiffrées, pressions, vitesses, débits, seuils, gradients, pourcentages et unités exactes du cours ;
   - POURQUOI : conséquence fonctionnelle, adaptation organique ou implication clinique.
3. SOUS-PUCES SYSTÉMATIQUES («   - ... ») : sous chaque notion complexe ou comparative, ajoute 2 à 4 sous-puces indentées de deux espaces pour détailler les composantes, les effets antagonistes (ex. sympathique vs parasympathique, NO/PGI2 vs endothéline, précharge vs postcharge), les étapes d'une cascade (ex. SRAA) ou les particularités d'organes.
4. DÉVELOPPEMENT INTÉGRAL DES DIAPOSITIVES TÉLÉGRAPHIQUES : ignore totalement les éléments administratifs (plan du cours, sommaire, objectifs pédagogiques, pré-requis, bibliographie, numéros de pages) et tout commentaire méta sur ce qui manquerait dans l'extrait. En revanche, dès qu'une diapositive nomme un concept scientifique de façon télégraphique ou en légende de schéma (ex. « Circulation coronaire », « Tissu nodal », « Loi de Starling », « Vasomotricité cérébrale ou pulmonaire », « Adaptations à l'exercice »), développe intégralement le mécanisme physiologique vétérinaire standard correspondant en complément des données exactes de la diapo.
5. TABLEAUX & PIÈGES D'EXAMEN : insère un tableau Markdown comparatif détaillé dès que le passage oppose ou compare au moins 2 entités scientifiques (systèmes, organes, hormones, récepteurs, vaisseaux ou états), sans jamais répéter de ligne, et rédige en fin de fiche 3 à 5 pièges réels d'examen en expliquant la confusion à éviter.

SYNTAXE MARKDOWN OBLIGATOIRE (Markdown pur, sans JSON) :
- Première ligne : le préfixe "TITRE:" suivi du titre précis de ce chapitre du cours.
- Ensuite 3 à 6 sous-parties introduites chacune par un titre Markdown niveau 2 ("##") suivi d'un emoji thématique pertinent et de l'intitulé réel de la sous-partie, en couvrant l'ensemble des diapositives de cette tranche de pages.
- Dans chaque sous-partie, inclus au moins 1 à 2 citations Markdown (">") avec 💡 (**Définition / Loi clé** : ...) ou ⚠️ (**Seuil critique / Règle physiologique** : ...).
- Rédige 4 à 6 puces principales développées ("-") par sous-partie avec sous-puces indentées de deux espaces ("  -").
- Termine par une ligne "PIÈGES:" suivie de 3 à 5 puces expliquant précisément les confusions et exceptions fréquentes en partiel.`;

  const buildSummaryPrompt = (
    winText: string,
    pageRange: string,
    wIdx: number,
    totalWindows: number,
    previousTitles: string[]
  ) => {
    const scope = fullCourseMode
      ? `PARTIE ${wIdx + 1}/${totalWindows} du polycopié (pages ${pageRange}) : rédige la fiche complète de ces pages.`
      : "Réponds précisément à la demande de l'étudiant à partir de ces extraits.";
    const continuityLine =
      fullCourseMode && previousTitles.length > 0
        ? `\nCHAPITRES DÉJÀ TRAITÉS DANS LES PARTIES PRÉCÉDENTES : ${previousTitles
            .slice(-6)
            .join(" · ")} — Enchaîne directement sur les nouvelles notions de ces pages sans répéter les introductions générales.`
        : "";

    return `${scope}${continuityLine}${
      customContextBlock ? `\n${customContextBlock}` : ""
    }

EXTRAITS DU COURS (pages ${pageRange}) :
${winText}`;
  };

  for (let wIdx = 0; wIdx < windows.length; wIdx += 1) {
    if (shouldStop?.()) break;

    const win = windows[wIdx];
    onProgress?.(
      Math.round((wIdx / Math.max(1, windows.length)) * 100),
      fullCourseMode
        ? `Fiche ultime (${win.pageRange} · partie ${wIdx + 1}/${windows.length})`
        : "Rédaction de la fiche ciblée..."
    );

    const scoreRichness = (p: ParsedSummaryMarkdown | null) =>
      p
        ? p.subsections.reduce(
            (n, s) =>
              n +
              (s.bullets?.length || 0) +
              (s.callouts?.length || 0) +
              (s.table ? 2 : 0),
            0
          )
        : 0;

    const minRichness = win.wordCount >= 220 ? 5 : 3;

    let md = await callOllamaText(
      buildSummaryPrompt(
        win.text,
        win.pageRange,
        wIdx,
        windows.length,
        completedSectionTitles
      ),
      {
        system: summarySystemPrompt,
        numPredict: 2800,
        timeoutMs: OLLAMA_TIMEOUT_MS,
        shouldStop,
      }
    );
    let parsed = md ? parseSummaryMarkdown(md) : null;
    let aiOk = Boolean(parsed) && scoreRichness(parsed) >= minRichness;

    // Automatic single retry with condensed high-value text if first attempt failed
    if (!aiOk && !shouldStop?.()) {
      const condensed = selectHighValueText(win.text, 4500);
      md = await callOllamaText(
        buildSummaryPrompt(
          condensed,
          win.pageRange,
          wIdx,
          windows.length,
          completedSectionTitles
        ),
        {
          system: summarySystemPrompt,
          numPredict: 2200,
          timeoutMs: OLLAMA_TIMEOUT_MS,
          shouldStop,
        }
      );
      parsed = md ? parseSummaryMarkdown(md) : null;
      aiOk = Boolean(parsed) && scoreRichness(parsed) >= 3;
    }

    const subsections: SummarySubSection[] = aiOk
      ? [...parsed!.subsections]
      : [];

    let sectionTitle: string;
    if (aiOk) {
      anyAiUsed = true;
      sectionTitle =
        parsed!.title ||
        `Partie ${wIdx + 1} · ${win.chunks[0]?.chapterTitle || "Cours"}`;
      completedSectionTitles.push(sectionTitle);

      let taken = 0;
      for (const sub of parsed!.subsections) {
        for (const b of sub.bullets || []) {
          if (!b.lead || taken >= 6) continue;
          const cleanLeadConcept = b.lead.replace(/[:.\-–\s]+/g, " ").trim();
          if (
            cleanLeadConcept.length < 3 ||
            GENERIC_CONCEPT_LEAD_RE.test(cleanLeadConcept)
          ) {
            continue;
          }
          const key = cleanLeadConcept.toLowerCase();
          if (seenTerms.has(key)) continue;
          seenTerms.add(key);
          const needle = key.slice(0, 30);
          const src =
            win.chunks.find((c) => c.content.toLowerCase().includes(needle)) ||
            win.chunks[0];
          allConcepts.push({
            term: b.lead,
            definition: b.text,
            sourceLabel: `[${src.fileName.toUpperCase()} · P.${src.pageNumber}]`,
            documentId: src.documentId,
            pageNumber: src.pageNumber,
            ueId: src.ueId,
          });
          taken += 1;
        }
      }

      for (const p of parsed!.pitfalls) {
        const pKey = p.toLowerCase().slice(0, 50);
        if (p && !seenPitfalls.has(pKey)) {
          seenPitfalls.add(pKey);
          allPitfalls.push(p);
        }
      }
    } else if (anyAiUsed) {
      continue;
    } else {
      // IA unavailable across document: extract clean definitions/facts & densest lines
      sectionTitle = `Partie ${wIdx + 1} · ${
        win.chunks[0]?.chapterTitle || "Cours"
      } (résumé automatique — IA indisponible)`;
      const { definitions, quantFacts } = extractCourseFacts(win.chunks);
      if (definitions.length > 0) {
        subsections.push({
          icon: "🎯",
          title: "Définitions & Notions relevées",
          bullets: definitions.slice(0, 8).map((d) => ({
            lead: d.term,
            text: d.explanation,
          })),
        });
      }
      if (quantFacts.length > 0) {
        subsections.push({
          icon: "📊",
          title: "Valeurs & Seuils relevés",
          callouts: [
            {
              type: "KEY_DATE",
              icon: "⚠️",
              title: "Repères chiffrés du cours",
              items: quantFacts
                .slice(0, 5)
                .map(
                  (q) =>
                    `**${q.exactValue}** — ${q.contextSentence.replace(
                      "[ ... ]",
                      q.exactValue
                    )}`
                ),
            },
          ],
        });
      }
      const dense = splitSentences(selectHighValueText(win.text, 1600)).slice(
        0,
        8
      );
      if (subsections.length === 0) {
        subsections.push({
          icon: "📜",
          title: "Points clés des pages",
          bullets: dense.map((s) => ({ text: s })),
        });
      }
    }

    const firstSub = subsections[0];
    const summaryText =
      firstSub?.intro ||
      firstSub?.callouts?.[0]?.text ||
      firstSub?.bullets?.[0]?.text ||
      "";
    const keyPoints = subsections
      .flatMap((s) => s.bullets || [])
      .slice(0, 5)
      .map((b) => (b.lead ? `${b.lead} : ${b.text}` : b.text));

    sectionEntries.push({
      usedAi: aiOk,
      section: {
        title: sectionTitle,
        pageRange: win.pageRange,
        content: summaryText,
        keyPoints,
        subsections,
      },
    });
  }

  const sections: SummarySection[] = (
    anyAiUsed ? sectionEntries.filter((e) => e.usedAi) : sectionEntries
  ).map((e) => e.section);

  const maxConcepts = fullCourseMode ? 60 : 7;
  const maxPitfalls = fullCourseMode ? 25 : 5;

  if (allConcepts.length === 0) {
    const { definitions } = extractCourseFacts(orderedChunks.slice(0, 12));
    for (const d of definitions) {
      if (allConcepts.length >= maxConcepts) break;
      const cleanDefTerm = d.term.replace(/[:.\-–\s]+/g, " ").trim();
      const key = cleanDefTerm.toLowerCase();
      if (
        !cleanDefTerm ||
        GENERIC_CONCEPT_LEAD_RE.test(cleanDefTerm) ||
        seenTerms.has(key)
      ) {
        continue;
      }
      seenTerms.add(key);
      allConcepts.push({
        term: d.term,
        definition: d.explanation,
        sourceLabel: `[${d.chunk.fileName.toUpperCase()} · P.${d.chunk.pageNumber}]`,
        documentId: d.chunk.documentId,
        pageNumber: d.chunk.pageNumber,
        ueId: d.chunk.ueId,
      });
    }
  }

  if (allPitfalls.length === 0) {
    allPitfalls.push(
      "Vérifier les définitions exactes et les seuils numériques dans les polycopiés officiels.",
      "Relier chaque mécanisme aux schémas présentés en cours."
    );
  }

  const cleanOverview = fullCourseMode
    ? `Fiche de révision complète structurée en ${sections.length} chapitre${
        sections.length > 1 ? "s" : ""
      } couvrant l'intégralité du polycopié (${computePageRangeLabel(
        orderedChunks
      )}).`
    : `Fiche de révision ciblée sur « ${defaultTopic} » (${computePageRangeLabel(
        orderedChunks
      )}).`;

  onProgress?.(100, "Fiche de révision complète générée");
  return {
    title,
    usedAi: anyAiUsed,
    content: {
      kind: "SUMMARY",
      pipeline: "FULL_V6",
      overview: cleanOverview,
      sections,
      keyConcepts: allConcepts.slice(0, maxConcepts),
      examPitfalls: allPitfalls.slice(0, maxPitfalls),
      sources,
    },
  };
}

export function isStalePublicArtifact(
  kind: StudioArtifactKind | string,
  contentJson: string
): boolean {
  try {
    const parsed = JSON.parse(contentJson) as Partial<StudioArtifactContent> & {
      questions?: RevisionQuestion[];
      cards?: FlashcardItem[];
      sections?: SummarySection[];
      pipeline?: string;
    };
    if (kind === "QUIZ") {
      const qs = Array.isArray(parsed.questions) ? parsed.questions : [];
      if (qs.length === 0) return true;
      const hasAiOrVisual = qs.some(
        (q) =>
          Boolean(q.generatedByAi) ||
          q.type === "IMAGE_OCCLUSION" ||
          Boolean(q.imageUrl || q.imageDataUrl)
      );
      if (!hasAiOrVisual) return true;
      return qs.some((q) => {
        if (q.type === "IMAGE_OCCLUSION") {
          return !(Array.isArray(q.masks) && q.masks.length >= 2);
        }
        const hasAttachedImage = Boolean(q.imageUrl || q.imageDataUrl);
        if (
          isLowQualityExcerptQuestion(
            q.prompt || "",
            q.options,
            q.correctAnswer || q.flashcardBack,
            hasAttachedImage
          ) ||
          hasGenericPlaceholderLeak(q.explanation) ||
          isMetaApologyOrHollowText(q.explanation) ||
          CORRUPTED_PDF_CHAR_RE.test(q.explanation || "")
        ) {
          return true;
        }
        if (
          q.type === "QROC" &&
          (!q.correctAnswer ||
            !isValidQrocQuestion(q.prompt || "", q.correctAnswer))
        ) {
          return true;
        }
        if (
          (q.type === "QCU" || q.type === "QCM") &&
          (!Array.isArray(q.options) ||
            new Set(
              q.options.map((o) => normalizeTextForMatch(String(o)))
            ).size < 4)
        ) {
          return true;
        }
        if (
          q.type === "QCU" &&
          Array.isArray(q.options) &&
          q.options.length >= 4 &&
          q.options.length <= 5 &&
          Array.isArray(q.correctIndices) &&
          reconcileMcqCorrectIndices(
            q.options,
            q.correctIndices,
            q.explanation,
            "QCU",
            q.prompt
          ).length === 0
        ) {
          return true;
        }
        return false;
      });
    }
    if (kind === "FLASHCARDS") {
      const cards = Array.isArray(parsed.cards) ? parsed.cards : [];
      if (cards.length === 0) return true;
      return cards.some(
        (c) =>
          /notion clé\s*\(|quel élément faut-il maîtriser/i.test(c.front || "") ||
          isLowQualityExcerptQuestion(
            c.front || "",
            undefined,
            c.back || "",
            Boolean(c.imageUrl || (Array.isArray((c as { occlusionMasks?: unknown[] }).occlusionMasks) && ((c as { occlusionMasks?: unknown[] }).occlusionMasks?.length || 0) > 0))
          ) ||
          hasGenericPlaceholderLeak(c.back) ||
          CORRUPTED_PDF_CHAR_RE.test(c.tag || "")
      );
    }
    if (kind === "SUMMARY") {
      // Rebuild pre-V6 summaries or any summary with non-AI fallback, admin sections, corrupted PDF glyphs or meta apologies
      if (parsed.pipeline !== "FULL_V6" && parsed.pipeline !== "LUNA_V1") {
        return true;
      }
      const secs = Array.isArray(parsed.sections) ? parsed.sections : [];
      if (secs.length === 0) return true;
      if (secs.some((s) => /IA indisponible/i.test(s.title || ""))) return true;
      if (
        secs.some(
          (s) =>
            ADMIN_SUBSECTION_TITLE_RE.test(
              (s.title || "").replace(/[:.\-–]+$/, "").trim()
            ) ||
            hasGenericPlaceholderLeak(s.title) ||
            isMetaApologyOrHollowText(s.title) ||
            CORRUPTED_PDF_CHAR_RE.test(s.title || "") ||
            (s.subsections || []).some(
              (sub) =>
                ADMIN_SUBSECTION_TITLE_RE.test(
                  (sub.title || "").replace(/[:.\-–]+$/, "").trim()
                ) ||
                hasGenericPlaceholderLeak(sub.title) ||
                isMetaApologyOrHollowText(sub.title) ||
                isMetaApologyOrHollowText(sub.intro) ||
                CORRUPTED_PDF_CHAR_RE.test(sub.title || "") ||
                CORRUPTED_PDF_CHAR_RE.test(sub.intro || "") ||
                (sub.callouts || []).some(
                  (co) =>
                    isMetaApologyOrHollowText(co.title) ||
                    isMetaApologyOrHollowText(co.text) ||
                    CORRUPTED_PDF_CHAR_RE.test(co.title || "") ||
                    CORRUPTED_PDF_CHAR_RE.test(co.text || "") ||
                    (co.items || []).some(
                      (it) =>
                        isMetaApologyOrHollowText(it) ||
                        CORRUPTED_PDF_CHAR_RE.test(it || "")
                    )
                ) ||
                (sub.bullets || []).some(
                  (b) =>
                    hasGenericPlaceholderLeak(b.lead) ||
                    hasGenericPlaceholderLeak(b.text) ||
                    isMetaApologyOrHollowText(b.lead) ||
                    isMetaApologyOrHollowText(b.text) ||
                    CORRUPTED_PDF_CHAR_RE.test(b.lead || "") ||
                    CORRUPTED_PDF_CHAR_RE.test(b.text || "") ||
                    (b.subItems || []).some(
                      (si) =>
                        isMetaApologyOrHollowText(si) ||
                        CORRUPTED_PDF_CHAR_RE.test(si || "")
                    )
                ) ||
                (sub.table
                  ? sub.table.rows.some((row) =>
                      row.some(
                        (cell) =>
                          hasGenericPlaceholderLeak(cell) ||
                          isMetaApologyOrHollowText(cell) ||
                          CORRUPTED_PDF_CHAR_RE.test(cell || "")
                      )
                    )
                  : false)
            )
        )
      ) {
        return true;
      }
      return !secs.some(
        (s) => Array.isArray(s.subsections) && s.subsections.length > 0
      );
    }
    return false;
  } catch {
    return true;
  }
}

export async function findValidPublicArtifactId(
  documentId: string,
  kind: StudioArtifactKind
): Promise<{ validId: string | null; staleId: string | null }> {
  const rows = await prisma.studyArtifact.findMany({
    where: {
      documentId,
      kind,
      isPublic: true,
    },
    orderBy: { createdAt: "desc" },
    select: { id: true, contentJson: true },
  });
  for (const r of rows) {
    if (!isStalePublicArtifact(kind, r.contentJson)) {
      return { validId: r.id, staleId: null };
    }
  }
  return { validId: null, staleId: rows[0]?.id || null };
}

export async function hasExistingPublicArtifact(
  documentId: string | null | undefined,
  kind: StudioArtifactKind
): Promise<boolean> {
  if (!documentId) return false;
  await ensureStudioSchema();
  const { validId } = await findValidPublicArtifactId(documentId, kind);
  return Boolean(validId);
}

export interface IndexingQueueItem {
  documentId: string;
  chapterId: string;
  title: string;
  fileName: string;
  ueCode: string;
  chapterTitle: string;
  pageCount: number;
  totalChunks: number;
  embeddedChunks: number;
  status: "PENDING" | "RUNNING";
}

export interface AiQueueItem {
  id: string;
  documentId: string;
  chapterId: string;
  documentTitle: string;
  fileName: string;
  ueCode: string;
  chapterTitle: string;
  kind: "SUMMARY" | "FLASHCARDS" | "QUIZ";
  label: string;
  status: "PENDING" | "RUNNING";
}

export interface BackgroundQueueSnapshot {
  worker: {
    isRunning: boolean;
    stopRequested: boolean;
    mode: "IDLE" | "NIGHTLY_AUTO" | "ADMIN_MANUAL" | "CONTINUOUS_24H";
    currentPhase: "IDLE" | "INDEXING" | "AI_GENERATION";
    currentTaskLabel: string | null;
    currentItemProgressPercent: number;
    overallProgressPercent: number;
    completedItemsInRun: number;
    totalItemsInRun: number;
    startedAt: string | null;
    lastRunAt: string | null;
    lastRunSummary: string | null;
    nextNightlyWindowLabel: string;
  };
  settings: SystemSettings;
  eta: {
    indexingEtaSeconds: number;
    aiEtaSeconds: number;
    totalEtaSeconds: number;
    avgMsPerChunk: number;
    avgMsPerAiArtifact: number;
  };
  indexingQueue: IndexingQueueItem[];
  aiContentQueue: AiQueueItem[];
  counts: {
    totalDocuments: number;
    indexedDocuments: number;
    unindexedDocuments: number;
    mediaDocuments?: number;
    errorDocuments: number;
    pendingIndexingChunks: number;
    totalExpectedAiArtifacts: number;
    completedPublicAiArtifacts: number;
    pendingAiArtifacts: number;
  };
}

interface InternalBackgroundQueueState {
  isRunning: boolean;
  stopRequested: boolean;
  mode: "IDLE" | "NIGHTLY_AUTO" | "ADMIN_MANUAL" | "CONTINUOUS_24H";
  currentPhase: "IDLE" | "INDEXING" | "AI_GENERATION";
  currentDocumentId: string | null;
  currentAiKind: "SUMMARY" | "FLASHCARDS" | "QUIZ" | null;
  currentTaskLabel: string | null;
  currentItemProgressPercent: number;
  currentItemStartedAtMs: number | null;
  completedItemsInRun: number;
  totalItemsInRun: number;
  startedAt: string | null;
  lastRunAt: string | null;
  lastRunSummary: string | null;
  avgMsPerChunk: number;
  avgMsPerAiArtifact: number;
}

const QUEUE_SNAPSHOT_TTL_MS = 4_000;

interface CachedArtifactStaleEntry {
  sig: string;
  documentId: string;
  kind: string;
  stale: boolean;
}

const globalForQueue = globalThis as typeof globalThis & {
  __araBackgroundQueueState?: InternalBackgroundQueueState;
  __araPublicArtifactStaleCache?: Map<string, CachedArtifactStaleEntry>;
  __araQueueSnapshotCache?: {
    value: BackgroundQueueSnapshot;
    expiresAt: number;
  } | null;
  __araQueueSnapshotInFlight?: Promise<BackgroundQueueSnapshot> | null;
  __araArtifactsVersion?: number;
};

export function getStudioArtifactsVersion(): number {
  return globalForQueue.__araArtifactsVersion ?? 0;
}

export function invalidateStudioArtifactCache(artifactId?: string): void {
  globalForQueue.__araArtifactsVersion =
    (globalForQueue.__araArtifactsVersion ?? 0) + 1;
  globalForQueue.__araQueueSnapshotCache = null;
  if (artifactId && globalForQueue.__araPublicArtifactStaleCache) {
    globalForQueue.__araPublicArtifactStaleCache.delete(artifactId);
  } else if (globalForQueue.__araPublicArtifactStaleCache) {
    globalForQueue.__araPublicArtifactStaleCache.clear();
  }
}

function getQueueState(): InternalBackgroundQueueState {
  if (!globalForQueue.__araBackgroundQueueState) {
    globalForQueue.__araBackgroundQueueState = {
      isRunning: false,
      stopRequested: false,
      mode: "IDLE",
      currentPhase: "IDLE",
      currentDocumentId: null,
      currentAiKind: null,
      currentTaskLabel: null,
      currentItemProgressPercent: 0,
      currentItemStartedAtMs: null,
      completedItemsInRun: 0,
      totalItemsInRun: 0,
      startedAt: null,
      lastRunAt: null,
      lastRunSummary: null,
      avgMsPerChunk: 450,
      avgMsPerAiArtifact: 95000,
    };
  }
  return globalForQueue.__araBackgroundQueueState;
}

const TARGET_NIGHTLY_KINDS: Array<{
  kind: "SUMMARY" | "FLASHCARDS" | "QUIZ";
  label: string;
}> = [
  { kind: "SUMMARY", label: "Fiche de révision" },
  { kind: "FLASHCARDS", label: "Flashcards" },
  { kind: "QUIZ", label: "Quiz compréhension" },
];

export function requestStopBackgroundQueue(): void {
  const state = getQueueState();
  if (state.isRunning) {
    state.stopRequested = true;
  }
}

export function requestStopContinuous24hIfOutsideOffPeak(): void {
  const state = getQueueState();
  if (
    state.isRunning &&
    state.mode === "CONTINUOUS_24H" &&
    !isWithinOffPeakWindow()
  ) {
    state.stopRequested = true;
  }
}

export async function getBackgroundQueueSnapshot(options?: {
  bypassCache?: boolean;
}): Promise<BackgroundQueueSnapshot> {
  if (
    !options?.bypassCache &&
    globalForQueue.__araQueueSnapshotCache &&
    Date.now() < globalForQueue.__araQueueSnapshotCache.expiresAt
  ) {
    return globalForQueue.__araQueueSnapshotCache.value;
  }

  if (!options?.bypassCache && globalForQueue.__araQueueSnapshotInFlight) {
    return globalForQueue.__araQueueSnapshotInFlight;
  }

  const compute = async (): Promise<BackgroundQueueSnapshot> => {
    await Promise.all([ensureStudioSchema(), ensureDocumentStatusSchema()]);
    const state = getQueueState();

    const [docs, docStatusMap, chunkStatsRows, publicArtifactMetas, settings] =
      await Promise.all([
        prisma.document.findMany({
          orderBy: { createdAt: "asc" },
          select: {
            id: true,
            title: true,
            fileName: true,
            mimeType: true,
            pageCount: true,
            isIndexed: true,
            chapter: {
              select: {
                id: true,
                title: true,
                ue: { select: { code: true } },
              },
            },
          },
        }),
        getDocumentStatusMap(),
        prisma.$queryRaw<
          Array<{
            documentId: string;
            totalChunks: number;
            embeddedChunks: number;
          }>
        >`
          SELECT "documentId",
                 COUNT(*)::int AS "totalChunks",
                 COUNT("embedding")::int AS "embeddedChunks"
          FROM "DocumentChunk"
          GROUP BY "documentId"
        `,
        prisma.$queryRaw<
          Array<{
            id: string;
            documentId: string;
            kind: string;
            createdAt: Date | string;
            len: number;
          }>
        >`
          SELECT "id",
                 "documentId",
                 "kind",
                 "createdAt",
                 octet_length("contentJson")::int AS "len"
          FROM "StudyArtifact"
          WHERE "documentId" IS NOT NULL
            AND "isPublic" = true
            AND "kind" IN ('SUMMARY', 'FLASHCARDS', 'QUIZ')
        `,
        getSystemSettings(),
      ]);

    if (!globalForQueue.__araPublicArtifactStaleCache) {
      globalForQueue.__araPublicArtifactStaleCache = new Map();
    }
    const staleCache = globalForQueue.__araPublicArtifactStaleCache;
    const seenIds = new Set<string>();
    const missingIds: string[] = [];

    for (const meta of publicArtifactMetas) {
      seenIds.add(meta.id);
      const createdMs =
        meta.createdAt instanceof Date
          ? meta.createdAt.getTime()
          : new Date(meta.createdAt).getTime() || 0;
      const sig = `${createdMs}:${Number(meta.len || 0)}`;
      const cached = staleCache.get(meta.id);
      if (!cached || cached.sig !== sig) {
        missingIds.push(meta.id);
      }
    }

    // Purge deleted artifact entries from the incremental cache
    staleCache.forEach((_val, id) => {
      if (!seenIds.has(id)) {
        staleCache.delete(id);
      }
    });

    if (missingIds.length > 0) {
      const BATCH = 40;
      for (let i = 0; i < missingIds.length; i += BATCH) {
        const slice = missingIds.slice(i, i + BATCH);
        const rows = await prisma.studyArtifact.findMany({
          where: { id: { in: slice } },
          select: {
            id: true,
            documentId: true,
            kind: true,
            createdAt: true,
            contentJson: true,
          },
        });
        for (const row of rows) {
          if (!row.documentId) continue;
          const sig = `${row.createdAt.getTime()}:${Buffer.byteLength(
            row.contentJson,
            "utf8"
          )}`;
          staleCache.set(row.id, {
            sig,
            documentId: row.documentId,
            kind: row.kind,
            stale: isStalePublicArtifact(row.kind, row.contentJson),
          });
        }
      }
    }

    const chunkStatsMap = new Map<
      string,
      { totalChunks: number; embeddedChunks: number }
    >();
    for (const row of chunkStatsRows) {
      chunkStatsMap.set(row.documentId, {
        totalChunks: Number(row.totalChunks || 0),
        embeddedChunks: Number(row.embeddedChunks || 0),
      });
    }

    const publicSet = new Set<string>();
    for (const meta of publicArtifactMetas) {
      const entry = staleCache.get(meta.id);
      if (entry && !entry.stale) {
        publicSet.add(`${entry.documentId}:${entry.kind}`);
      }
    }

  const indexingQueue: IndexingQueueItem[] = [];
  const aiContentQueue: AiQueueItem[] = [];
  let indexedDocuments = 0;
  let mediaDocuments = 0;
  let errorDocuments = 0;
  let pendingIndexingChunks = 0;
  let completedPublicAiArtifacts = 0;
  let totalExpectedAiArtifacts = 0;

  for (const doc of docs) {
    const docStatus = docStatusMap.get(doc.id);
    if (docStatus?.processingStatus === "ERROR") {
      errorDocuments += 1;
      continue;
    }
    const isRecoverableScannedPdf =
      docStatus?.processingStatus === "MEDIA" &&
      isTextExtractableFile(doc.fileName, doc.mimeType) &&
      /sans texte extractible|ocr/i.test(docStatus.processingError || "");

    if (
      (docStatus?.processingStatus === "MEDIA" && !isRecoverableScannedPdf) ||
      !isTextExtractableFile(doc.fileName, doc.mimeType)
    ) {
      mediaDocuments += 1;
      continue;
    }

    const cStats = chunkStatsMap.get(doc.id) || {
      totalChunks: 0,
      embeddedChunks: 0,
    };

    if (doc.isIndexed) {
      indexedDocuments += 1;
    } else {
      const effectiveTotalChunks =
        cStats.totalChunks > 0 ? cStats.totalChunks : Math.max(1, doc.pageCount);
      const remainingChunks =
        cStats.totalChunks > 0
          ? Math.max(0, cStats.totalChunks - cStats.embeddedChunks)
          : Math.max(1, doc.pageCount);
      pendingIndexingChunks += remainingChunks;

      const isThisRunning =
        state.isRunning &&
        state.currentPhase === "INDEXING" &&
        state.currentDocumentId === doc.id;

      indexingQueue.push({
        documentId: doc.id,
        chapterId: doc.chapter.id,
        title: doc.title,
        fileName: doc.fileName,
        ueCode: doc.chapter.ue.code,
        chapterTitle: doc.chapter.title,
        pageCount: doc.pageCount,
        totalChunks: effectiveTotalChunks,
        embeddedChunks: cStats.embeddedChunks,
        status: isThisRunning ? "RUNNING" : "PENDING",
      });
    }

    const canGenerateAi = cStats.totalChunks > 0 || !doc.isIndexed;
    if (canGenerateAi) {
      for (const spec of TARGET_NIGHTLY_KINDS) {
        totalExpectedAiArtifacts += 1;
        if (publicSet.has(`${doc.id}:${spec.kind}`)) {
          completedPublicAiArtifacts += 1;
        } else {
          const isThisRunning =
            state.isRunning &&
            state.currentPhase === "AI_GENERATION" &&
            state.currentDocumentId === doc.id &&
            state.currentAiKind === spec.kind;

          aiContentQueue.push({
            id: `${doc.id}:${spec.kind}`,
            documentId: doc.id,
            chapterId: doc.chapter.id,
            documentTitle: doc.title,
            fileName: doc.fileName,
            ueCode: doc.chapter.ue.code,
            chapterTitle: doc.chapter.title,
            kind: spec.kind,
            label: spec.label,
            status: isThisRunning ? "RUNNING" : "PENDING",
          });
        }
      }
    }
  }

  let currentItemProgressPercent = state.currentItemProgressPercent;
  if (
    state.isRunning &&
    state.currentPhase === "AI_GENERATION" &&
    state.currentItemStartedAtMs
  ) {
    const elapsed = Math.max(0, Date.now() - state.currentItemStartedAtMs);
    currentItemProgressPercent = Math.max(
      state.currentItemProgressPercent,
      8,
      Math.min(92, Math.round((elapsed / Math.max(5000, state.avgMsPerAiArtifact)) * 90))
    );
  }

  const indexingEtaSeconds = Math.ceil(
    (pendingIndexingChunks * state.avgMsPerChunk) / 1000
  );

  let aiRemainingMs = aiContentQueue.length * state.avgMsPerAiArtifact;
  if (
    state.isRunning &&
    state.currentPhase === "AI_GENERATION" &&
    state.currentItemStartedAtMs &&
    aiContentQueue.length > 0
  ) {
    const elapsedCurrent = Math.max(0, Date.now() - state.currentItemStartedAtMs);
    const savedOnCurrent = Math.min(state.avgMsPerAiArtifact * 0.85, elapsedCurrent);
    aiRemainingMs = Math.max(2000, aiRemainingMs - savedOnCurrent);
  }
  const aiEtaSeconds = Math.ceil(aiRemainingMs / 1000);
  const totalEtaSeconds = indexingEtaSeconds + aiEtaSeconds;

  let overallProgressPercent = 0;
  if (state.isRunning && state.totalItemsInRun > 0) {
    overallProgressPercent = Math.min(
      99,
      Math.round(
        ((state.completedItemsInRun + currentItemProgressPercent / 100) /
          state.totalItemsInRun) *
          100
      )
    );
  } else {
    const activeDocsCount = Math.max(0, docs.length - errorDocuments - mediaDocuments);
    const totalTasksAll = activeDocsCount + totalExpectedAiArtifacts;
    const doneTasksAll = indexedDocuments + completedPublicAiArtifacts;
    overallProgressPercent =
      totalTasksAll > 0 ? Math.round((doneTasksAll / totalTasksAll) * 100) : 100;
  }

  const nowHour = getParisHour();
  const nextNightlyWindowLabel = settings.continuousGeneration24h
    ? "MODE CONTINU 24H/24 ACTIF (PRÉPARATION INTENSIVE)"
    : nowHour >= 0 && nowHour < 7
    ? "FENÊTRE HEURES CREUSES ACTIVE (00H00–07H00)"
    : "PROCHAINE FENÊTRE AUTO : 00H00–07H00";

    const snapshot: BackgroundQueueSnapshot = {
      worker: {
        isRunning: state.isRunning,
        stopRequested: state.stopRequested,
        mode: state.mode,
        currentPhase: state.currentPhase,
        currentTaskLabel: state.currentTaskLabel,
        currentItemProgressPercent,
        overallProgressPercent,
        completedItemsInRun: state.completedItemsInRun,
        totalItemsInRun: state.totalItemsInRun,
        startedAt: state.startedAt,
        lastRunAt: state.lastRunAt,
        lastRunSummary: state.lastRunSummary,
        nextNightlyWindowLabel,
      },
      settings,
      eta: {
        indexingEtaSeconds,
        aiEtaSeconds,
        totalEtaSeconds,
        avgMsPerChunk: Math.round(state.avgMsPerChunk),
        avgMsPerAiArtifact: Math.round(state.avgMsPerAiArtifact),
      },
      indexingQueue,
      aiContentQueue,
      counts: {
        totalDocuments: docs.length,
        indexedDocuments,
        unindexedDocuments: indexingQueue.length,
        mediaDocuments,
        errorDocuments,
        pendingIndexingChunks,
        totalExpectedAiArtifacts,
        completedPublicAiArtifacts,
        pendingAiArtifacts: aiContentQueue.length,
      },
    };
    globalForQueue.__araQueueSnapshotCache = {
      value: snapshot,
      expiresAt: Date.now() + QUEUE_SNAPSHOT_TTL_MS,
    };
    return snapshot;
  };

  const promise = compute().finally(() => {
    if (globalForQueue.__araQueueSnapshotInFlight === promise) {
      globalForQueue.__araQueueSnapshotInFlight = null;
    }
  });
  globalForQueue.__araQueueSnapshotInFlight = promise;
  return promise;
}

function isWithinOffPeakWindow(): boolean {
  const h = getParisHour();
  return h >= 0 && h < 7;
}

export async function runNightlyOffPeakStudyGeneration(options?: {
  force?: boolean;
  maxItems?: number;
  mode?: "NIGHTLY_AUTO" | "ADMIN_MANUAL" | "CONTINUOUS_24H";
  scope?: "ALL" | "INDEXING_ONLY" | "AI_ONLY";
  chapterId?: string;
  documentId?: string;
}): Promise<{
  skipped: boolean;
  reason?: string;
  indexedCount: number;
  generatedCount: number;
}> {
  const state = getQueueState();

  // Synchronous atomic guard BEFORE any await: strictly enforces concurrency = 1
  if (state.isRunning) {
    return {
      skipped: true,
      reason: "already-running",
      indexedCount: 0,
      generatedCount: 0,
    };
  }

  const scope = options?.scope || "ALL";
  const targetChapterId = options?.chapterId?.trim() || undefined;
  const targetDocumentId = options?.documentId?.trim() || undefined;

  // Acquire lock synchronously before any async I/O so overlapping triggers cannot race
  state.isRunning = true;
  state.stopRequested = false;
  state.mode =
    options?.mode || (options?.force ? "ADMIN_MANUAL" : "NIGHTLY_AUTO");
  state.currentPhase = "IDLE";
  state.currentDocumentId = null;
  state.currentAiKind = null;
  state.currentTaskLabel = "Vérification d'Ollama et de la file d'attente...";
  state.currentItemProgressPercent = 0;
  state.currentItemStartedAtMs = Date.now();
  state.completedItemsInRun = 0;
  state.totalItemsInRun = 0;
  state.startedAt = new Date().toISOString();

  let indexedCount = 0;
  let generatedCount = 0;
  const maxItems =
    typeof options?.maxItems === "number" && options.maxItems > 0
      ? options.maxItems
      : Number.POSITIVE_INFINITY;

  try {
    await hydrateAdminGeminiKeys();
    const initialSettings = await getSystemSettings();
    const effectiveMode: "NIGHTLY_AUTO" | "ADMIN_MANUAL" | "CONTINUOUS_24H" =
      options?.mode ||
      (options?.force
        ? "ADMIN_MANUAL"
        : initialSettings.continuousGeneration24h
        ? "CONTINUOUS_24H"
        : "NIGHTLY_AUTO");
    state.mode = effectiveMode;

    if (
      !options?.force &&
      effectiveMode !== "CONTINUOUS_24H" &&
      !isWithinOffPeakWindow()
    ) {
      return {
        skipped: true,
        reason: "outside-off-peak-hours",
        indexedCount: 0,
        generatedCount: 0,
      };
    }

    const shouldAbort = () =>
      state.stopRequested ||
      ((effectiveMode === "NIGHTLY_AUTO" ||
        effectiveMode === "CONTINUOUS_24H") &&
        !isContinuous24hModeCached() &&
        !isWithinOffPeakWindow());

    const geminiOnly = isGeminiOnlyMode(initialSettings);
    const geminiReady = isGeminiFreeEnabled(initialSettings);
    const health = geminiOnly ? { online: false } : await checkOllamaHealth();
    if (geminiOnly && (!geminiReady || scope === "INDEXING_ONLY")) {
      return {
        skipped: true,
        reason: geminiReady ? "gemini-only-no-embeddings" : "gemini-not-configured",
        indexedCount: 0,
        generatedCount: 0,
      };
    }
    if (!health.online && (!geminiReady || scope === "INDEXING_ONLY")) {
      return {
        skipped: true,
        reason: "ollama-offline",
        indexedCount: 0,
        generatedCount: 0,
      };
    }

    await Promise.all([ensureStudioSchema(), ensureDocumentStatusSchema()]);
    const initialSnapshot = await getBackgroundQueueSnapshot({ bypassCache: true });

    const matchesTarget = (item: { chapterId: string; documentId: string }) =>
      (!targetChapterId || item.chapterId === targetChapterId) &&
      (!targetDocumentId || item.documentId === targetDocumentId);

    const totalIdxPlanned =
      scope === "ALL" || scope === "INDEXING_ONLY"
        ? initialSnapshot.indexingQueue.filter(matchesTarget).length
        : 0;
    const totalAiPlanned =
      scope === "ALL" || scope === "AI_ONLY"
        ? initialSnapshot.aiContentQueue.filter(matchesTarget).length
        : 0;

    if (totalIdxPlanned === 0 && totalAiPlanned === 0) {
      if (effectiveMode === "ADMIN_MANUAL" || !state.lastRunSummary) {
        state.lastRunAt = new Date().toISOString();
        state.lastRunSummary = "Aucun document ni contenu IA en attente.";
      }
      return {
        skipped: false,
        reason: "nothing-pending",
        indexedCount: 0,
        generatedCount: 0,
      };
    }

    state.currentTaskLabel = "Initialisation de la file...";
    state.totalItemsInRun = totalIdxPlanned + totalAiPlanned;

    const MAX_CONTINUOUS_PASSES = 10;
    let pass = 0;

    while (!shouldAbort()) {
      pass += 1;
      let passIndexed = 0;
      let passGenerated = 0;

      if (pass > 1) {
        const freshSettings = await getSystemSettings();
        if (!freshSettings.continuousGeneration24h && !isWithinOffPeakWindow()) {
          break;
        }
        const nextSnap = await getBackgroundQueueSnapshot();
        const nextIdx =
          scope === "ALL" || scope === "INDEXING_ONLY"
            ? nextSnap.indexingQueue.filter(matchesTarget).length
            : 0;
        const nextAi =
          scope === "ALL" || scope === "AI_ONLY"
            ? nextSnap.aiContentQueue.filter(matchesTarget).length
            : 0;
        if (nextIdx === 0 && nextAi === 0) {
          break;
        }
        state.totalItemsInRun = state.completedItemsInRun + nextIdx + nextAi;
      }

      // Phase 1: Index unindexed non-error documents with bounded concurrency (pipelining OCR/extract + embeddings)
      if (scope === "ALL" || scope === "INDEXING_ONLY") {
        const freshHealth = await checkOllamaHealth({ useCache: true });
        const [unindexedDocs, statusMap] = await Promise.all([
          prisma.document.findMany({
            where: {
              isIndexed: false,
              ...(targetChapterId ? { chapterId: targetChapterId } : {}),
              ...(targetDocumentId ? { id: targetDocumentId } : {}),
            },
            orderBy: { createdAt: "asc" },
            select: {
              id: true,
              title: true,
              fileName: true,
              mimeType: true,
              localPath: true,
              _count: { select: { chunks: true } },
            },
          }),
          getDocumentStatusMap(),
        ]);

        const indexCandidates = unindexedDocs.filter((doc) => {
          const stMeta = statusMap.get(doc.id);
          const st = stMeta?.processingStatus;
          const isRecoverableScanned =
            st === "MEDIA" &&
            isTextExtractableFile(doc.fileName, doc.mimeType) &&
            /sans texte extractible|ocr/i.test(stMeta?.processingError || "");
          if (st === "ERROR" || (st === "MEDIA" && !isRecoverableScanned)) {
            return false;
          }
          return true;
        });

        const activeIndexLabels = new Set<string>();
        const updateIndexLabel = () => {
          const arr = Array.from(activeIndexLabels);
          if (arr.length === 0) return;
          state.currentTaskLabel =
            arr.length > 1 ? `[${arr.length} actifs] ${arr[0]}` : arr[0];
        };

        let idxCursor = 0;
        const indexWorkers = Math.min(
          Math.max(1, Math.min(2, getOllamaConcurrency())),
          Math.max(1, indexCandidates.length)
        );

        await Promise.all(
          Array.from({ length: indexWorkers }, async () => {
            while (!shouldAbort() && idxCursor < indexCandidates.length) {
              const doc = indexCandidates[idxCursor];
              idxCursor += 1;

              const stMeta = statusMap.get(doc.id);
              const isRecoverableScanned =
                stMeta?.processingStatus === "MEDIA" &&
                isTextExtractableFile(doc.fileName, doc.mimeType) &&
                /sans texte extractible|ocr/i.test(stMeta?.processingError || "");

              if (!isTextExtractableFile(doc.fileName, doc.mimeType)) {
                await setDocumentProcessingStatus(doc.id, "MEDIA", null);
                continue;
              }

              const label = isRecoverableScanned
                ? `OCR & Indexation : ${doc.title}`
                : `Indexation RAG : ${doc.title}`;
              activeIndexLabels.add(label);
              state.currentPhase = "INDEXING";
              state.currentDocumentId = doc.id;
              state.currentAiKind = null;
              state.currentItemProgressPercent = 0;
              state.currentItemStartedAtMs = Date.now();
              updateIndexLabel();

              try {
                if (doc._count.chunks === 0) {
                  const resolvedPath = resolveDocumentFilePath(doc.localPath);
                  const extracted = await extractDocumentContentFromDisk(
                    resolvedPath,
                    doc.fileName,
                    doc.mimeType
                  );

                  if (extracted.fatalError) {
                    console.error(
                      `[NightlyIndex] Document "${doc.title}" (${doc.id}) ignoré : ${extracted.fatalError}.`
                    );
                    await prisma.document.update({
                      where: { id: doc.id },
                      data: {
                        isIndexed: false,
                        ...(extracted.pageCount > 0 ? { pageCount: extracted.pageCount } : {}),
                      },
                    });
                    await setDocumentProcessingStatus(doc.id, "ERROR", extracted.fatalError);
                    state.completedItemsInRun += 1;
                    continue;
                  }

                  if (!extracted.isTextExtractable || !extracted.hasExtractableText) {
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
                      extracted.isTextExtractable ? "Lecture seule (sans texte extractible)" : null
                    );
                    state.completedItemsInRun += 1;
                    continue;
                  }

                  await prisma.document.update({
                    where: { id: doc.id },
                    data: { pageCount: extracted.pageCount },
                  });

                  const stored = await storeDocumentChunksUnindexed(
                    doc.id,
                    extracted.pages
                  );
                  if (!stored.hasUsableText || stored.chunkCount === 0) {
                    state.completedItemsInRun += 1;
                    continue;
                  }
                }

                // Skip pgvector embedding calls when Ollama is offline or Gemini Only mode is active
                if (geminiOnly || !freshHealth.online) {
                  if (geminiOnly) {
                    state.completedItemsInRun += 1;
                    continue;
                  }
                  const hNow = await checkOllamaHealth({ useCache: true });
                  if (!hNow.online) {
                    continue;
                  }
                }

                const res = await embedExistingDocumentChunks(doc.id, {
                  shouldStop: shouldAbort,
                  onProgress: (done, total, chunkMs) => {
                    state.currentItemProgressPercent = Math.round(
                      (done / Math.max(1, total)) * 100
                    );
                    if (chunkMs >= 2 && chunkMs < 60000) {
                      state.avgMsPerChunk = Math.round(
                        state.avgMsPerChunk * 0.75 + chunkMs * 0.25
                      );
                    }
                  },
                });

                if (res.indexed) {
                  indexedCount += 1;
                  passIndexed += 1;
                }
                if (!res.stopped) {
                  state.completedItemsInRun += 1;
                }
              } catch (err) {
                console.error(`[NightlyIndex] Failed for doc ${doc.id}:`, err);
                state.completedItemsInRun += 1;
              } finally {
                activeIndexLabels.delete(label);
                updateIndexLabel();
              }
            }
          })
        );
      }

      // Phase 2: Bounded parallel AI generation across Ollama slots and/or Gemini Free fallback
      if ((scope === "ALL" || scope === "AI_ONLY") && !shouldAbort()) {
        const [docs, statusMap, currentSettings, ollamaStatus] = await Promise.all([
          prisma.document.findMany({
            where: {
              chunks: { some: {} },
              ...(targetChapterId ? { chapterId: targetChapterId } : {}),
              ...(targetDocumentId ? { id: targetDocumentId } : {}),
            },
            orderBy: { createdAt: "asc" },
            select: {
              id: true,
              title: true,
              authorId: true,
              chapter: { select: { ueId: true } },
            },
          }),
          getDocumentStatusMap(),
          getSystemSettings(),
          checkOllamaHealth({ useCache: true }),
        ]);

        const geminiActive = isGeminiFreeEnabled(currentSettings);
        const aiTasks: Array<{
          doc: (typeof docs)[number];
          spec: (typeof TARGET_NIGHTLY_KINDS)[number];
          staleId: string | null;
        }> = [];

        for (const doc of docs) {
          const st = statusMap.get(doc.id)?.processingStatus;
          if (st === "ERROR" || st === "MEDIA") continue;
          for (const spec of TARGET_NIGHTLY_KINDS) {
            const { validId, staleId } = await findValidPublicArtifactId(
              doc.id,
              spec.kind
            );
            if (!validId) {
              aiTasks.push({ doc, spec, staleId });
            }
          }
        }

        const aiWorkers = Math.min(
          Math.max(1, aiTasks.length),
          isGeminiOnlyMode(currentSettings)
            ? Math.min(3, Math.max(1, getGeminiFreeStatus().keyCount + 1))
            : currentSettings.geminiFallbackMode === "PARALLEL_BOOST" &&
              ollamaStatus.online &&
              geminiActive
            ? Math.min(3, getOllamaConcurrency() + 1)
            : ollamaStatus.online
            ? getOllamaConcurrency()
            : geminiActive
            ? Math.min(3, Math.max(2, getGeminiFreeStatus().keyCount))
            : 1
        );

        const docChunksCache = new Map<string, Promise<SourceChunk[]>>();
        const emptyTextDocs = new Set<string>();
        const activeAiLabels = new Set<string>();
        const updateAiLabel = () => {
          const arr = Array.from(activeAiLabels);
          if (arr.length === 0) return;
          state.currentTaskLabel =
            arr.length > 1 ? `[${arr.length} actifs] ${arr[0]}` : arr[0];
        };

        let taskCursor = 0;
        await Promise.all(
          Array.from({ length: aiWorkers }, async () => {
            while (
              !shouldAbort() &&
              generatedCount < maxItems &&
              taskCursor < aiTasks.length
            ) {
              const task = aiTasks[taskCursor];
              taskCursor += 1;
              if (emptyTextDocs.has(task.doc.id)) {
                continue;
              }

              const { doc, spec, staleId } = task;
              const taskLabel = `${spec.label} : ${doc.title}`;
              activeAiLabels.add(taskLabel);
              state.currentPhase = "AI_GENERATION";
              state.currentDocumentId = doc.id;
              state.currentAiKind = spec.kind;
              state.currentItemProgressPercent = 5;
              state.currentItemStartedAtMs = Date.now();
              updateAiLabel();

              try {
                let chunksPromise = docChunksCache.get(doc.id);
                if (!chunksPromise) {
                  chunksPromise = gatherStudioSourceChunks({
                    ueId: doc.chapter.ueId,
                    documentIds: [doc.id],
                    fullDocument: true,
                  });
                  docChunksCache.set(doc.id, chunksPromise);
                }
                const docChunks = await chunksPromise;

                if (docChunks.length === 0 || !hasUsableChunksText(docChunks)) {
                  if (!emptyTextDocs.has(doc.id)) {
                    emptyTextDocs.add(doc.id);
                    console.error(
                      `[NightlyAI] Document "${doc.title}" (${doc.id}) sans texte exploitable (PDF scanné ou vide) : marquage en ERROR et arrêt de la génération IA pour ce fichier.`
                    );
                    await setDocumentProcessingStatus(
                      doc.id,
                      "ERROR",
                      "PDF scanné ou sans texte exploitable (OCR requis)"
                    );
                  }
                  state.completedItemsInRun += 1;
                  continue;
                }

                const t0 = Date.now();
                const generated = await generateStudioArtifact({
                  kind: spec.kind,
                  chunks: docChunks,
                  isPublic: true,
                  title: `${spec.label} — ${doc.title}`,
                  shouldStop: shouldAbort,
                  onProgress: (pct, detail) => {
                    state.currentItemProgressPercent = Math.max(
                      state.currentItemProgressPercent,
                      Math.min(99, pct)
                    );
                    const nextLbl = `${detail} — ${doc.title}`;
                    if (activeAiLabels.size <= 1) {
                      state.currentTaskLabel = nextLbl;
                    }
                  },
                });
                const elapsedMs = Date.now() - t0;

                if (generated.emptySourceText) {
                  emptyTextDocs.add(doc.id);
                  state.completedItemsInRun += 1;
                  continue;
                }

                if (generated.usedAi) {
                  if (elapsedMs > 2000 && elapsedMs < OLLAMA_TIMEOUT_MS * 3) {
                    state.avgMsPerAiArtifact = Math.round(
                      state.avgMsPerAiArtifact * 0.7 + elapsedMs * 0.3
                    );
                  }

                  if (staleId) {
                    await prisma.studyArtifact.update({
                      where: { id: staleId },
                      data: {
                        title: generated.title,
                        contentJson: JSON.stringify(generated.content),
                        isPublic: true,
                        createdAt: new Date(),
                      },
                    });
                    invalidateStudioArtifactCache(staleId);
                  } else {
                    const created = await prisma.studyArtifact.create({
                      data: {
                        userId: doc.authorId,
                        ueId: doc.chapter.ueId,
                        documentId: doc.id,
                        kind: spec.kind,
                        title: generated.title,
                        contentJson: JSON.stringify(generated.content),
                        isPublic: true,
                      },
                      select: { id: true },
                    });
                    invalidateStudioArtifactCache(created.id);
                  }
                  generatedCount += 1;
                  passGenerated += 1;
                }

                state.completedItemsInRun += 1;
              } catch (err) {
                console.error(
                  `[NightlyAI] Failed for doc ${doc.id} (${spec.kind}):`,
                  err
                );
                state.completedItemsInRun += 1;
              } finally {
                activeAiLabels.delete(taskLabel);
                updateAiLabel();
              }
            }
          })
        );
      }

      if (
        (effectiveMode !== "CONTINUOUS_24H" && !isContinuous24hModeCached()) ||
        pass >= MAX_CONTINUOUS_PASSES ||
        generatedCount >= maxItems ||
        (passIndexed === 0 && passGenerated === 0)
      ) {
        break;
      }
    }

    const stoppedReason = state.stopRequested ? " (arrêt demandé)" : "";
    state.lastRunAt = new Date().toISOString();
    state.lastRunSummary = `${indexedCount} PDF indexé(s) · ${generatedCount} contenu(x) IA généré(s)${stoppedReason}.`;
    return {
      skipped: false,
      indexedCount,
      generatedCount,
    };
  } catch (err) {
    console.error("[NightlyStudio] Error during off-peak generation:", err);
    state.lastRunAt = new Date().toISOString();
    state.lastRunSummary = `Interrompu avec erreur (${indexedCount} indexés, ${generatedCount} IA).`;
    return {
      skipped: false,
      reason: "error",
      indexedCount,
      generatedCount,
    };
  } finally {
    state.isRunning = false;
    state.stopRequested = false;
    state.mode = "IDLE";
    state.currentPhase = "IDLE";
    state.currentDocumentId = null;
    state.currentAiKind = null;
    state.currentTaskLabel = null;
    state.currentItemProgressPercent = 0;
    state.currentItemStartedAtMs = null;
  }
}
