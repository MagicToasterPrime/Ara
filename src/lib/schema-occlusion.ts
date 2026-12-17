import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { parseImageDimensions } from "@/lib/course-images";
import { checkOcrToolsAvailable } from "@/lib/ocr";
import {
  callOllamaVisionJson,
  checkOllamaHealth,
  resolveOllamaVisionModel,
} from "@/lib/ollama";
import { normalizeTextForMatch } from "@/lib/question-grading";
import type { OcclusionMask, SpoilerMaskRect } from "@/lib/quiz-types";
import { parseOllamaJsonWithRecovery } from "@/lib/revisions";
import { getUploadDir } from "@/lib/storage";

const execFileAsync = promisify(execFile);

export interface RawDetectedTextBox {
  text: string;
  xPercent: number;
  yPercent: number;
  wPercent: number;
  hPercent: number;
  confidence?: number;
  fontSize?: number;
}

export type OcclusionEngine =
  | "PDF_VECTOR"
  | "TESSERACT_CLI"
  | "TESSERACT_WASM";

const CAPTION_NOISE_RE =
  /^(?:fig(?:ure)?\.?|sch[eé]ma|planche|tableau|source|d['’]apr[eè]s|l[eé]gende)\b/i;
const WATERMARK_NOISE_RE =
  /(?:https?:\/\/|www\.|@|©|\boniris\b|\benva\b|\bvetagro\b|\buniversit[eé]\b|\bpage\s+\d+\b|\bdiapo\s+\d+\b)/i;
const PURE_NUM_UNIT_RE =
  /^(?:[IVXLCDM]+|\d+(?:[.,]\d+)?\s*(?:%|cm|mm|µm|um|km|kg|g|mg|ml|l|j|h|s|°c)?)$/i;

interface MutableBox {
  text: string;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

const ocrBoxCache = new Map<
  string,
  { engine: "TESSERACT_CLI" | "TESSERACT_WASM"; boxes: RawDetectedTextBox[] }
>();

type TesseractWorkerInstance = {
  setParameters: (params: Record<string, string>) => Promise<unknown>;
  recognize: (
    image: Buffer,
    options?: Record<string, unknown>,
    output?: { tsv?: boolean; blocks?: boolean }
  ) => Promise<{
    data: {
      tsv?: string | null;
      blocks?: Array<{
        paragraphs?: Array<{
          lines?: Array<{
            words?: Array<{
              text?: string;
              confidence?: number;
              bbox?: { x0: number; y0: number; x1: number; y1: number };
            }>;
          }>;
        }>;
      }> | null;
    };
  }>;
  terminate: () => Promise<unknown>;
};

const globalForWasmOcr = globalThis as typeof globalThis & {
  __araOcrWasmMutex?: Promise<void>;
  __araOcrWasmWorker?: TesseractWorkerInstance | null;
  __araOcrWasmIdleTimer?: ReturnType<typeof setTimeout> | null;
};

function withWasmOcrLock<T>(task: () => Promise<T>): Promise<T> {
  const prev = globalForWasmOcr.__araOcrWasmMutex || Promise.resolve();
  const next = prev.then(task, task);
  globalForWasmOcr.__araOcrWasmMutex = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

function scheduleWasmWorkerShutdown() {
  if (globalForWasmOcr.__araOcrWasmIdleTimer) {
    clearTimeout(globalForWasmOcr.__araOcrWasmIdleTimer);
  }
  globalForWasmOcr.__araOcrWasmIdleTimer = setTimeout(() => {
    const w = globalForWasmOcr.__araOcrWasmWorker;
    globalForWasmOcr.__araOcrWasmWorker = null;
    globalForWasmOcr.__araOcrWasmIdleTimer = null;
    if (w) {
      void w.terminate().catch(() => null);
    }
  }, 120_000);
}

async function getWasmOcrWorker(): Promise<TesseractWorkerInstance | null> {
  if (globalForWasmOcr.__araOcrWasmWorker) {
    scheduleWasmWorkerShutdown();
    return globalForWasmOcr.__araOcrWasmWorker;
  }

  try {
    const { createWorker, PSM } = await import("tesseract.js");
    const cachePath = path.join(getUploadDir(), "_ocr_cache");
    await fsp.mkdir(cachePath, { recursive: true });

    let worker: TesseractWorkerInstance;
    try {
      worker = (await createWorker(["fra", "eng"], 1, {
        cachePath,
      })) as unknown as TesseractWorkerInstance;
    } catch {
      worker = (await createWorker("eng", 1, {
        cachePath,
      })) as unknown as TesseractWorkerInstance;
    }

    await worker.setParameters({
      tessedit_pageseg_mode: String(PSM.SPARSE_TEXT),
    });

    globalForWasmOcr.__araOcrWasmWorker = worker;
    scheduleWasmWorkerShutdown();
    return worker;
  } catch (err) {
    console.warn("[SchemaOcclusion] tesseract.js WASM init failed:", err);
    return null;
  }
}

function parseTsvToPercentBoxes(
  tsv: string,
  fallbackW?: number,
  fallbackH?: number
): RawDetectedTextBox[] {
  const lines = tsv.split(/\r?\n/).filter(Boolean);
  let pageW = fallbackW || 0;
  let pageH = fallbackH || 0;

  interface TsvRow {
    left: number;
    top: number;
    width: number;
    height: number;
    conf: number;
    text: string;
  }
  const rows: TsvRow[] = [];

  for (const line of lines) {
    const cols = line.split("\t");
    if (cols.length < 12) continue;
    const level = Number.parseInt(cols[0], 10);
    const left = Number.parseFloat(cols[6]);
    const top = Number.parseFloat(cols[7]);
    const width = Number.parseFloat(cols[8]);
    const height = Number.parseFloat(cols[9]);
    const conf = Number.parseFloat(cols[10]);
    const text = cols.slice(11).join("\t").trim();

    if (level === 1 && width > 0 && height > 0) {
      pageW = width;
      pageH = height;
      continue;
    }

    if (
      level === 5 &&
      text.length >= 1 &&
      conf >= 38 &&
      width >= 5 &&
      height >= 5
    ) {
      rows.push({ left, top, width, height, conf, text });
    }
  }

  if (pageW <= 0 || pageH <= 0) return [];

  return rows.map((r) => ({
    text: r.text,
    xPercent: Math.max(0, Math.min(100, (r.left / pageW) * 100)),
    yPercent: Math.max(0, Math.min(100, (r.top / pageH) * 100)),
    wPercent: Math.max(0.5, Math.min(100, (r.width / pageW) * 100)),
    hPercent: Math.max(0.5, Math.min(100, (r.height / pageH) * 100)),
    confidence: r.conf,
  }));
}

export async function extractOcrBoxesFromImageBuffer(
  imageBuffer: Buffer
): Promise<{
  engine: "TESSERACT_CLI" | "TESSERACT_WASM";
  boxes: RawDetectedTextBox[];
}> {
  const sha = crypto.createHash("sha1").update(imageBuffer).digest("hex");
  const cached = ocrBoxCache.get(sha);
  if (cached) return cached;

  const dims = parseImageDimensions(imageBuffer);
  const tools = await checkOcrToolsAvailable();

  if (tools.hasTesseract) {
    const workDir = path.join(os.tmpdir(), `ara-schema-${crypto.randomUUID()}`);
    try {
      await fsp.mkdir(workDir, { recursive: true });
      const ext = dims?.ext || "png";
      const imgPath = path.join(workDir, `input.${ext}`);
      await fsp.writeFile(imgPath, imageBuffer);

      let tsv = "";
      try {
        const res = await execFileAsync(
          "tesseract",
          [imgPath, "stdout", "-l", "fra+eng", "--psm", "11", "tsv"],
          { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 }
        );
        tsv = res.stdout || "";
      } catch {
        const res = await execFileAsync(
          "tesseract",
          [imgPath, "stdout", "-l", "eng", "--psm", "11", "tsv"],
          { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 }
        );
        tsv = res.stdout || "";
      }

      const boxes = parseTsvToPercentBoxes(tsv, dims?.width, dims?.height);
      const out = { engine: "TESSERACT_CLI" as const, boxes };
      if (ocrBoxCache.size > 60) ocrBoxCache.clear();
      ocrBoxCache.set(sha, out);
      return out;
    } catch (err) {
      console.warn("[SchemaOcclusion] CLI tesseract failed, trying WASM:", err);
    } finally {
      await fsp.rm(workDir, { recursive: true, force: true }).catch(() => null);
    }
  }

  // Path B: Pure-JS WASM tesseract.js fallback
  const boxes = await withWasmOcrLock(async () => {
    const worker = await getWasmOcrWorker();
    if (!worker) return [] as RawDetectedTextBox[];

    try {
      const ret = await worker.recognize(
        imageBuffer,
        {},
        { tsv: true, blocks: true }
      );
      scheduleWasmWorkerShutdown();

      if (ret.data.tsv) {
        const parsed = parseTsvToPercentBoxes(
          ret.data.tsv,
          dims?.width,
          dims?.height
        );
        if (parsed.length > 0) return parsed;
      }

      if (dims && Array.isArray(ret.data.blocks)) {
        const words: RawDetectedTextBox[] = [];
        for (const block of ret.data.blocks) {
          for (const para of block.paragraphs || []) {
            for (const line of para.lines || []) {
              for (const w of line.words || []) {
                const text = (w.text || "").trim();
                const bb = w.bbox;
                if (!text || !bb || (w.confidence ?? 0) < 38) continue;
                const wPx = bb.x1 - bb.x0;
                const hPx = bb.y1 - bb.y0;
                if (wPx < 5 || hPx < 5) continue;
                words.push({
                  text,
                  xPercent: Math.max(0, Math.min(100, (bb.x0 / dims.width) * 100)),
                  yPercent: Math.max(0, Math.min(100, (bb.y0 / dims.height) * 100)),
                  wPercent: Math.max(0.5, Math.min(100, (wPx / dims.width) * 100)),
                  hPercent: Math.max(0.5, Math.min(100, (hPx / dims.height) * 100)),
                  confidence: w.confidence,
                });
              }
            }
          }
        }
        return words;
      }
      return [];
    } catch (err) {
      console.warn("[SchemaOcclusion] WASM recognize error:", err);
      return [];
    }
  });

  const out = { engine: "TESSERACT_WASM" as const, boxes };
  if (ocrBoxCache.size > 60) ocrBoxCache.clear();
  ocrBoxCache.set(sha, out);
  return out;
}

export function groupAndFilterSchemaLabels(
  rawWords: RawDetectedTextBox[],
  options?: { maxMasks?: number }
): OcclusionMask[] {
  const maxMasks = Math.max(2, Math.min(14, options?.maxMasks ?? 10));
  const cleanWords = rawWords
    .filter((w) => {
      const t = w.text.trim();
      if (!t || w.wPercent <= 0 || w.hPercent <= 0) return false;
      if (w.wPercent > 65 || w.hPercent > 35) return false;
      return true;
    })
    .map((w) => ({
      text: w.text.trim(),
      x0: Math.max(0, Math.min(100, w.xPercent)),
      y0: Math.max(0, Math.min(100, w.yPercent)),
      x1: Math.max(0, Math.min(100, w.xPercent + w.wPercent)),
      y1: Math.max(0, Math.min(100, w.yPercent + w.hPercent)),
    }));

  if (cleanWords.length === 0) return [];

  // Sort roughly top-to-bottom, left-to-right
  cleanWords.sort((a, b) => {
    const cyA = (a.y0 + a.y1) / 2;
    const cyB = (b.y0 + b.y1) / 2;
    const hRef = Math.min(a.y1 - a.y0, b.y1 - b.y0) * 0.6;
    if (Math.abs(cyA - cyB) > Math.max(1.2, hRef)) return cyA - cyB;
    return a.x0 - b.x0;
  });

  // 1. Merge adjacent words on the same horizontal line
  const lineBoxes: MutableBox[] = [];
  for (const w of cleanWords) {
    const wH = w.y1 - w.y0;
    const wCy = (w.y0 + w.y1) / 2;
    let merged = false;

    for (const box of lineBoxes) {
      const bH = box.y1 - box.y0;
      const bCy = (box.y0 + box.y1) / 2;
      const maxH = Math.max(wH, bH);
      if (Math.abs(wCy - bCy) <= Math.max(0.8, maxH * 0.68)) {
        const gap = w.x0 - box.x1;
        if (gap >= -0.9 && gap <= Math.max(2.6, maxH * 2.1)) {
          box.text = `${box.text} ${w.text}`.replace(/\s+/g, " ").trim();
          box.x0 = Math.min(box.x0, w.x0);
          box.y0 = Math.min(box.y0, w.y0);
          box.x1 = Math.max(box.x1, w.x1);
          box.y1 = Math.max(box.y1, w.y1);
          merged = true;
          break;
        }
      }
    }

    if (!merged) {
      lineBoxes.push({ ...w });
    }
  }

  // 2. Merge tightly stacked short 2-line labels (e.g. "Veine cave\ncaudale")
  const stacked: MutableBox[] = [];
  for (const cur of lineBoxes) {
    let absorbed = false;
    for (const prev of stacked) {
      if (prev.text.length > 24 || cur.text.length > 24) continue;
      if (prev.text.split(/\s+/).length + cur.text.split(/\s+/).length > 5) {
        continue;
      }
      const gapY = cur.y0 - prev.y1;
      const maxH = Math.max(prev.y1 - prev.y0, cur.y1 - cur.y0);
      if (gapY < -0.5 || gapY > Math.max(1.2, maxH * 0.65)) continue;

      const overlapX = Math.max(
        0,
        Math.min(prev.x1, cur.x1) - Math.max(prev.x0, cur.x0)
      );
      const minW = Math.min(prev.x1 - prev.x0, cur.x1 - cur.x0);
      if (minW > 0 && overlapX >= minW * 0.42) {
        prev.text = `${prev.text} ${cur.text}`.replace(/\s+/g, " ").trim();
        prev.x0 = Math.min(prev.x0, cur.x0);
        prev.y0 = Math.min(prev.y0, cur.y0);
        prev.x1 = Math.max(prev.x1, cur.x1);
        prev.y1 = Math.max(prev.y1, cur.y1);
        absorbed = true;
        break;
      }
    }
    if (!absorbed) stacked.push({ ...cur });
  }

  // 3. Filter noise & score diagram labels
  interface ScoredCandidate {
    box: MutableBox;
    cleanText: string;
    xPercent: number;
    yPercent: number;
    wPercent: number;
    hPercent: number;
    score: number;
  }

  const scored: ScoredCandidate[] = [];
  for (const b of stacked) {
    const clean = b.text
      .replace(/^[\d•\-–.)]+\s*/, (m) =>
        // Strip isolated leading bullet/index like "1. " when followed by label text
        b.text.length > m.length + 2 ? "" : m
      )
      .replace(/\s+/g, " ")
      .trim();

    if (clean.length < 3 || clean.length > 48) continue;
    const alphaMatches = clean.match(/[a-zA-ZÀ-ÿ]/g);
    if (!alphaMatches || alphaMatches.length < 2) continue;
    const words = clean.split(/\s+/).filter(Boolean);
    if (words.length > 7) continue;

    if (PURE_NUM_UNIT_RE.test(clean)) continue;
    if (CAPTION_NOISE_RE.test(clean)) continue;
    if (WATERMARK_NOISE_RE.test(clean)) continue;

    const padX = 0.55;
    const padY = 0.45;
    const xPercent = Math.max(0, b.x0 - padX);
    const yPercent = Math.max(0, b.y0 - padY);
    const wPercent = Math.max(
      3.2,
      Math.min(100 - xPercent, b.x1 - b.x0 + padX * 2)
    );
    const hPercent = Math.max(
      2.2,
      Math.min(100 - yPercent, b.y1 - b.y0 + padY * 2)
    );

    if (wPercent > 52 || hPercent > 22) continue;
    // Slide headers or bottom footers
    if (yPercent < 8.5 && (hPercent > 5.8 || wPercent > 42)) continue;
    if (yPercent > 93.5) continue;

    let score = 10;
    if (words.length >= 1 && words.length <= 4) score += 4;
    if (clean.length >= 4 && clean.length <= 32) score += 3;
    if (yPercent >= 10 && yPercent <= 88) score += 3;
    if (/[a-zà-ÿ]{4,}/.test(clean)) score += 2;

    scored.push({
      box: b,
      cleanText: clean,
      xPercent: Number(xPercent.toFixed(2)),
      yPercent: Number(yPercent.toFixed(2)),
      wPercent: Number(wPercent.toFixed(2)),
      hPercent: Number(hPercent.toFixed(2)),
      score,
    });
  }

  scored.sort((a, b) => b.score - a.score);
  const picked = scored.slice(0, maxMasks);

  // Order final masks cleanly top-to-bottom then left-to-right for #1..#N
  picked.sort((a, b) => {
    if (Math.abs(a.yPercent - b.yPercent) > 5) return a.yPercent - b.yPercent;
    return a.xPercent - b.xPercent;
  });

  return picked.map((item, idx) => ({
    id: `mask-${idx + 1}-${crypto.randomUUID().slice(0, 4)}`,
    index: idx + 1,
    xPercent: item.xPercent,
    yPercent: item.yPercent,
    wPercent: item.wPercent,
    hPercent: item.hPercent,
    label: item.cleanText,
  }));
}

const OCCLUSION_CURATION_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    keep: {
      type: "array",
      items: {
        type: "object",
        properties: {
          index: { type: "integer" },
          cleanLabel: { type: "string" },
        },
        required: ["index", "cleanLabel"],
      },
    },
    prompt: { type: "string" },
    explanation: { type: "string" },
  },
  required: ["keep", "prompt", "explanation"],
};

export async function detectSchemaOcclusions(params: {
  imageBuffer: Buffer;
  imageBase64?: string;
  mimeType?: string;
  pdfTextBoxes?: RawDetectedTextBox[];
  contextText?: string;
  slideTitle?: string;
  useAiRefinement?: boolean;
  maxMasks?: number;
  shouldStop?: () => boolean;
}): Promise<{
  masks: OcclusionMask[];
  suggestedPrompt: string;
  explanation: string;
  usedVisionAi: boolean;
  engine: OcclusionEngine;
}> {
  let engine: OcclusionEngine = "TESSERACT_WASM";
  let candidates: OcclusionMask[] = [];

  if (params.pdfTextBoxes && params.pdfTextBoxes.length >= 2) {
    const vectorMasks = groupAndFilterSchemaLabels(params.pdfTextBoxes, {
      maxMasks: params.maxMasks,
    });
    if (vectorMasks.length >= 2) {
      candidates = vectorMasks;
      engine = "PDF_VECTOR";
    }
  }

  if (candidates.length < 2) {
    const ocrRes = await extractOcrBoxesFromImageBuffer(params.imageBuffer);
    engine = ocrRes.engine;
    candidates = groupAndFilterSchemaLabels(ocrRes.boxes, {
      maxMasks: params.maxMasks,
    });
  }

  const defaultTopic = params.slideTitle?.trim() || "ce schéma du cours";
  let suggestedPrompt = `Légendez les ${candidates.length} zones masquées sur ${defaultTopic} :`;
  let explanation = `Schéma à légender (${candidates.map((m) => `#${m.index} ${m.label}`).join(", ")}).`;
  let usedVisionAi = false;

  if (params.useAiRefinement !== false && candidates.length >= 2) {
    const health = await checkOllamaHealth({ useCache: true });
    const visionModel = resolveOllamaVisionModel(health);
    if (visionModel) {
      const mime =
        params.mimeType ||
        parseImageDimensions(params.imageBuffer)?.mimeType ||
        "image/png";
      const imageBase64 =
        params.imageBase64 ||
        `data:${mime};base64,${params.imageBuffer.toString("base64")}`;

      const candidateSummary = candidates.map((c) => ({
        index: c.index,
        rawLabel: c.label,
        xPercent: c.xPercent,
        yPercent: c.yPercent,
      }));

      const curated = await callOllamaVisionJson<{
        keep?: Array<{ index?: number; cleanLabel?: string }>;
        prompt?: string;
        explanation?: string;
      }>({
        imageBase64,
        system:
          "Tu es un enseignant vétérinaire qui transforme des schémas de cours en exercices d'anatomie/physiologie à légender.",
        prompt: `Voici une image de schéma et les zones texte détectées automatiquement :\n${JSON.stringify(
          candidateSummary
        )}\n${
          params.contextText
            ? `Contexte du cours : ${params.contextText.slice(0, 700)}\n`
            : ""
        }\nMission :
1. Sélectionne uniquement les indices qui sont de vraies légendes anatomiques/scientifiques du schéma (rejette les titres de diapositive, numéros de page, sources ou crédits).
2. Corrige les fautes d'OCR dans "cleanLabel" (ex: orthographe française exacte, 1 à 5 mots).
3. Rédige une consigne "prompt" claire en français sans révéler les réponses, et une brève "explanation".`,
        format: OCCLUSION_CURATION_SCHEMA,
        numPredict: 900,
        shouldStop: params.shouldStop,
        parseFn: (raw) =>
          parseOllamaJsonWithRecovery(raw, ["keep"]),
      });

      if (curated && Array.isArray(curated.keep)) {
        const refined: OcclusionMask[] = [];
        const usedIdx = new Set<number>();
        for (const item of curated.keep) {
          if (typeof item.index !== "number" || usedIdx.has(item.index)) {
            continue;
          }
          const orig = candidates.find((c) => c.index === item.index);
          const lbl = item.cleanLabel?.trim();
          if (!orig || !lbl || lbl.length < 2) continue;
          usedIdx.add(item.index);
          refined.push({
            ...orig,
            label: lbl,
          });
        }
        if (refined.length >= 2) {
          candidates = refined.map((m, idx) => ({ ...m, index: idx + 1 }));
          usedVisionAi = true;
          if (curated.prompt?.trim()) {
            suggestedPrompt = curated.prompt.trim();
          }
          if (curated.explanation?.trim()) {
            explanation = curated.explanation.trim();
          }
        }
      }
    }
  }

  return {
    masks: candidates,
    suggestedPrompt,
    explanation,
    usedVisionAi,
    engine,
  };
}

export async function detectSpoilerMasksForAnswer(
  imageBuffer: Buffer,
  answerTexts: string[]
): Promise<SpoilerMaskRect[]> {
  const normalizedAnswers = answerTexts
    .flatMap((t) => [t, ...t.split(/[()/]+/)])
    .map((t) => normalizeTextForMatch(t))
    .filter((t) => t.length >= 4);

  if (normalizedAnswers.length === 0) return [];

  const ocrRes = await extractOcrBoxesFromImageBuffer(imageBuffer);
  if (ocrRes.boxes.length === 0) return [];

  // Group horizontally close words into line segments to match multi-word breed/organ names
  const grouped = groupAndFilterSchemaLabels(ocrRes.boxes, { maxMasks: 14 });
  const spoilers: SpoilerMaskRect[] = [];

  for (const box of grouped) {
    const normBox = normalizeTextForMatch(box.label);
    if (normBox.length < 3) continue;
    const isSpoiler = normalizedAnswers.some(
      (ans) =>
        normBox === ans ||
        (normBox.length >= 4 && ans.includes(normBox)) ||
        (ans.length >= 4 && normBox.includes(ans))
    );
    if (isSpoiler) {
      spoilers.push({
        xPercent: box.xPercent,
        yPercent: box.yPercent,
        wPercent: box.wPercent,
        hPercent: box.hPercent,
      });
    }
  }

  return spoilers;
}
