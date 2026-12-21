import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";
import {
  callAzureLunaStructured,
  type AzureBatchRequestSpec,
  type AzureUsageStats,
} from "@/lib/azure-foundry";
import {
  extractCourseImagesFromDocument,
  type CourseImageDocInput,
} from "@/lib/course-images";
import { getFileKind } from "@/lib/file-types";
import { ensureNightBatchSchema } from "@/lib/night-batch-schema";
import { prisma } from "@/lib/prisma";
import { extractOcrBoxesFromImageBuffer } from "@/lib/schema-occlusion";
import { getUploadDir, resolveDocumentFilePath } from "@/lib/storage";
import type { SystemSettings } from "@/lib/system-settings";

const execFileAsync = promisify(execFile);

export type VisualAssetType =
  | "schema_a_legender"
  | "photo_clinique_lesion"
  | "histologie_imagerie"
  | "arbre_decisionnel"
  | "tableau_graphique"
  | "decoratif_a_ignorer";

export interface NormalizedTextBox {
  text: string;
  xPercent: number;
  yPercent: number;
  wPercent: number;
  hPercent: number;
}

export interface StoredVisualAsset {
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
  assetType: VisualAssetType | "unqualified";
  caption: string;
  isOcclusionCandidate: boolean;
  rawTextBoxes: NormalizedTextBox[];
  qualifiedByModel: string | null;
}

export interface SomMaskItem {
  id: string;
  index: number;
  xPercent: number;
  yPercent: number;
  wPercent: number;
  hPercent: number;
  label: string;
  hint: string;
  explanation: string;
  mergedBoxIds: number[];
}

export interface SomQualificationResponse {
  type: VisualAssetType;
  caption: string;
  is_occlusion_candidate: boolean;
}

export interface SomOcclusionResponse {
  title: string;
  global_explanation: string;
  labels: Array<{
    box_ids: number[];
    clean_label: string;
    hint: string;
    explanation: string;
  }>;
}

export const AZURE_QUALIFY_ASSET_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  properties: {
    type: {
      type: "string",
      enum: [
        "schema_a_legender",
        "photo_clinique_lesion",
        "histologie_imagerie",
        "arbre_decisionnel",
        "tableau_graphique",
        "decoratif_a_ignorer",
      ],
    },
    caption: {
      type: "string",
      description:
        "Légende pédagogique concise en français décrivant exactement le sujet scientifique représenté (ou 'Image décorative' si décoratif).",
    },
    is_occlusion_candidate: {
      type: "boolean",
      description:
        "true uniquement si l'image est un schéma/planche/coupe comportant des légendes textuelles pertinentes à masquer et faire deviner.",
    },
  },
  required: ["type", "caption", "is_occlusion_candidate"],
};

export const AZURE_SOM_OCCLUSION_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  properties: {
    title: {
      type: "string",
      description: "Titre académique concis du schéma à légender.",
    },
    global_explanation: {
      type: "string",
      description:
        "Synthèse fonctionnelle ou anatomique courte du schéma complet (1 à 2 phrases).",
    },
    labels: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          box_ids: {
            type: "array",
            items: { type: "integer" },
            description:
              "Numéros exacts (#1, #2...) des boîtes OCR qui composent cette légende (ex: [4, 5] si la légende tient sur 2 lignes).",
          },
          clean_label: {
            type: "string",
            description:
              "Libellé exact et orthographié correctement de la structure anatomique/légende (sans fautes d'OCR).",
          },
          hint: {
            type: "string",
            description: "Indice court (3 à 8 mots) sans donner la réponse.",
          },
          explanation: {
            type: "string",
            description:
              "Explication courte du rôle physiologique ou anatomique de cette structure.",
          },
        },
        required: ["box_ids", "clean_label", "hint", "explanation"],
      },
    },
  },
  required: ["title", "global_explanation", "labels"],
};

function getPythonBinCandidates(): string[] {
  const cwd = process.cwd();
  const candidates = [
    path.join(cwd, ".venv-vision", "bin", "python"),
    path.join(cwd, ".venv-vision", "Scripts", "python.exe"),
    "python3",
  ];
  return candidates.filter((c) => c === "python3" || fs.existsSync(c));
}

async function computeDHash64Node(imgBuf: Buffer): Promise<string> {
  const raw = await sharp(imgBuf)
    .grayscale()
    .resize(9, 8, { fit: "fill" })
    .raw()
    .toBuffer();

  let bits = BigInt(0);
  let bitIdx = 0;
  for (let y = 0; y < 8; y += 1) {
    const off = y * 9;
    for (let x = 0; x < 8; x += 1) {
      if (raw[off + x] > raw[off + x + 1]) {
        bits |= BigInt(1) << BigInt(bitIdx);
      }
      bitIdx += 1;
    }
  }
  return bits.toString(16).padStart(16, "0");
}

function hammingDistanceHex64(a: string, b: string): number {
  try {
    let x = BigInt("0x" + a) ^ BigInt("0x" + b);
    let dist = 0;
    while (x > BigInt(0)) {
      dist += Number(x & BigInt(1));
      x >>= BigInt(1);
    }
    return dist;
  } catch {
    return 64;
  }
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function cleanBoxList(raw: NormalizedTextBox[]): NormalizedTextBox[] {
  const filtered: NormalizedTextBox[] = [];
  for (const b of raw) {
    const txt = b.text.replace(/\s+/g, " ").trim();
    if (txt.length < 2 || txt.length > 85) continue;
    if (b.wPercent > 58 || b.hPercent > 18) continue;
    filtered.push({
      text: txt,
      xPercent: Number(Math.max(0, Math.min(99.5, b.xPercent)).toFixed(2)),
      yPercent: Number(Math.max(0, Math.min(99.5, b.yPercent)).toFixed(2)),
      wPercent: Number(Math.max(0.5, Math.min(99, b.wPercent)).toFixed(2)),
      hPercent: Number(Math.max(0.5, Math.min(99, b.hPercent)).toFixed(2)),
    });
  }
  return filtered.slice(0, 48);
}

/**
 * Step A (Local 0€): Extracts & filters visual course assets (WebP <= 1280px,
 * >= 150x150, dHash/MD5 deduplication > 3 pages) and geometric text boxes.
 */
export async function extractAndFilterCourseVisualAssets(params: {
  doc: CourseImageDocInput;
  forceRefresh?: boolean;
}): Promise<{
  assets: StoredVisualAsset[];
  pythonPagesText?: Array<{ pageNumber: number; text: string }>;
}> {
  await ensureNightBatchSchema();
  const { doc, forceRefresh = false } = params;

  if (!forceRefresh) {
    const existing = await prisma.$queryRaw<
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
        assetType: string;
        caption: string;
        isOcclusionCandidate: boolean;
        rawTextBoxesJson: string;
        qualifiedByModel: string | null;
      }>
    >`
      SELECT "id", "documentId", "pageNumber", "fileName", "imageUrl", "mimeType",
             "width", "height", "byteSize", "md5Hash", "dHash64", "assetType",
             "caption", "isOcclusionCandidate", "rawTextBoxesJson", "qualifiedByModel"
      FROM "CourseVisualAsset"
      WHERE "documentId" = ${doc.id}
      ORDER BY "pageNumber" ASC, "fileName" ASC
    `;

    if (existing.length > 0) {
      return {
        assets: existing.map((r) => {
          let boxes: NormalizedTextBox[] = [];
          try {
            boxes = JSON.parse(r.rawTextBoxesJson || "[]") as NormalizedTextBox[];
          } catch {
            boxes = [];
          }
          return {
            id: r.id,
            documentId: r.documentId,
            pageNumber: Number(r.pageNumber),
            fileName: r.fileName,
            imageUrl: r.imageUrl,
            mimeType: r.mimeType,
            width: Number(r.width),
            height: Number(r.height),
            byteSize: Number(r.byteSize),
            md5Hash: r.md5Hash,
            dHash64: r.dHash64,
            assetType: (r.assetType || "unqualified") as StoredVisualAsset["assetType"],
            caption: r.caption || "",
            isOcclusionCandidate: Boolean(r.isOcclusionCandidate),
            rawTextBoxes: boxes,
            qualifiedByModel: r.qualifiedByModel,
          };
        }),
      };
    }
  }

  const resolvedPath = resolveDocumentFilePath(doc.localPath);
  const outDir = path.join(getUploadDir(), "_extracted", doc.id);
  await fsp.mkdir(outDir, { recursive: true });

  const kind = getFileKind(doc.fileName, doc.mimeType);
  let pythonPagesText: Array<{ pageNumber: number; text: string }> | undefined;

  const builtAssets: Array<{
    pageNumber: number;
    fileName: string;
    width: number;
    height: number;
    byteSize: number;
    md5Hash: string;
    dHash64: string;
    rawTextBoxes: NormalizedTextBox[];
  }> = [];

  // Prefer PyMuPDF + RapidOCR Python helper for PDFs when installed on Ubuntu VPS
  if (kind === "PDF") {
    const pyScript = path.join(process.cwd(), "scripts", "extract_pdf_assets.py");
    if (fs.existsSync(pyScript)) {
      for (const pyBin of getPythonBinCandidates()) {
        try {
          const { stdout } = await execFileAsync(
            pyBin,
            [
              pyScript,
              "--pdf",
              resolvedPath,
              "--out-dir",
              outDir,
              "--doc-id",
              doc.id,
            ],
            { timeout: 180_000, maxBuffer: 64 * 1024 * 1024 }
          );
          const parsed = JSON.parse(stdout) as {
            ok?: boolean;
            pagesText?: Array<{ pageNumber: number; text: string }>;
            assets?: Array<{
              pageNumber: number;
              fileName: string;
              width: number;
              height: number;
              byteSize: number;
              md5Hash: string;
              dHash64: string;
              rawTextBoxes: NormalizedTextBox[];
            }>;
          };
          if (parsed.ok && Array.isArray(parsed.assets)) {
            pythonPagesText = parsed.pagesText;
            for (const a of parsed.assets) {
              builtAssets.push({
                ...a,
                rawTextBoxes: cleanBoxList(a.rawTextBoxes || []),
              });
            }
            break;
          }
        } catch {
          // Try next python candidate or fall back cleanly to pure-Node sharp pipeline
        }
      }
    }
  }

  // Fallback pure-Node pipeline (Windows dev or non-PDF formats: PPTX, DOCX, IMAGE)
  if (builtAssets.length === 0) {
    const nodeImgs = await extractCourseImagesFromDocument(doc);
    const interim: Array<{
      pageNumber: number;
      webpBuf: Buffer;
      width: number;
      height: number;
      md5Hash: string;
      dHash64: string;
      rawTextBoxes: NormalizedTextBox[];
    }> = [];

    for (const ni of nodeImgs) {
      try {
        const srcPath = path.join(outDir, ni.imageFileName);
        const srcBuf = await fsp.readFile(srcPath);
        const pipeline = sharp(srcBuf)
          .rotate()
          .resize({ width: 1280, withoutEnlargement: true })
          .webp({ quality: 80 });
        const { data: webpBuf, info } = await pipeline.toBuffer({
          resolveWithObject: true,
        });

        if (info.width < 150 || info.height < 150) continue;
        const ratio = info.width / Math.max(1, info.height);
        if (ratio > 4.2 || ratio < 1 / 4.2) continue;

        const md5Hash = crypto.createHash("md5").update(webpBuf).digest("hex");
        const dHash64 = await computeDHash64Node(webpBuf);

        let rawBoxes: NormalizedTextBox[] = [];
        if (ni.overlayBoxes && ni.overlayBoxes.length >= 2) {
          rawBoxes = ni.overlayBoxes.map((b) => ({
            text: b.text,
            xPercent: b.xPercent,
            yPercent: b.yPercent,
            wPercent: b.wPercent,
            hPercent: b.hPercent,
          }));
        } else {
          const ocr = await extractOcrBoxesFromImageBuffer(webpBuf);
          rawBoxes = ocr.boxes.map((b) => ({
            text: b.text,
            xPercent: b.xPercent,
            yPercent: b.yPercent,
            wPercent: b.wPercent,
            hPercent: b.hPercent,
          }));
        }

        interim.push({
          pageNumber: ni.pageNumber,
          webpBuf,
          width: info.width,
          height: info.height,
          md5Hash,
          dHash64,
          rawTextBoxes: cleanBoxList(rawBoxes),
        });
      } catch {
        // Skip unreadable image
      }
    }

    // Filter repeated logos/headers across > 3 pages via MD5 + perceptual dHash64
    const pagesByMd5 = new Map<string, Set<number>>();
    for (const item of interim) {
      const s = pagesByMd5.get(item.md5Hash) || new Set<number>();
      s.add(item.pageNumber);
      pagesByMd5.set(item.md5Hash, s);
    }

    const totalPages = Math.max(
      1,
      interim.reduce((m, x) => Math.max(m, x.pageNumber), 1)
    );

    for (const item of interim) {
      if (totalPages > 3) {
        if ((pagesByMd5.get(item.md5Hash)?.size || 0) > 3) continue;
        const simPages = new Set(
          interim
            .filter((o) => hammingDistanceHex64(item.dHash64, o.dHash64) <= 4)
            .map((o) => o.pageNumber)
        );
        if (simPages.size > 3) continue;
      }

      const fileName = `luna-p${String(item.pageNumber).padStart(3, "0")}-${String(
        builtAssets.length + 1
      ).padStart(2, "0")}.webp`;
      await fsp.writeFile(path.join(outDir, fileName), item.webpBuf);
      builtAssets.push({
        pageNumber: item.pageNumber,
        fileName,
        width: item.width,
        height: item.height,
        byteSize: item.webpBuf.byteLength,
        md5Hash: item.md5Hash,
        dHash64: item.dHash64,
        rawTextBoxes: item.rawTextBoxes,
      });
    }
  }

  // Persist freshly extracted CourseVisualAsset rows
  await prisma.$executeRaw`
    DELETE FROM "CourseVisualAsset" WHERE "documentId" = ${doc.id}
  `;

  const storedAssets: StoredVisualAsset[] = [];
  for (const ba of builtAssets) {
    const id = `cva-${crypto.randomUUID()}`;
    const imageUrl = `/api/documents/${doc.id}/images/${ba.fileName}`;
    const boxesJson = JSON.stringify(ba.rawTextBoxes);
    await prisma.$executeRaw`
      INSERT INTO "CourseVisualAsset" (
        "id", "documentId", "pageNumber", "fileName", "imageUrl", "mimeType",
        "width", "height", "byteSize", "md5Hash", "dHash64", "assetType",
        "caption", "isOcclusionCandidate", "rawTextBoxesJson"
      )
      VALUES (
        ${id}, ${doc.id}, ${ba.pageNumber}, ${ba.fileName}, ${imageUrl}, 'image/webp',
        ${ba.width}, ${ba.height}, ${ba.byteSize}, ${ba.md5Hash}, ${ba.dHash64},
        'unqualified', '', false, ${boxesJson}
      )
    `;
    storedAssets.push({
      id,
      documentId: doc.id,
      pageNumber: ba.pageNumber,
      fileName: ba.fileName,
      imageUrl,
      mimeType: "image/webp",
      width: ba.width,
      height: ba.height,
      byteSize: ba.byteSize,
      md5Hash: ba.md5Hash,
      dHash64: ba.dHash64,
      assetType: "unqualified",
      caption: "",
      isOcclusionCandidate: false,
      rawTextBoxes: ba.rawTextBoxes,
      qualifiedByModel: null,
    });
  }

  return { assets: storedAssets, pythonPagesText };
}

/**
 * Generates an in-memory Set-of-Mark annotated copy with numbered boxes (#1..#N).
 * Never touches or overwrites the clean stored image on disk.
 */
export async function renderSetOfMarkOverlayBuffer(
  cleanImageBuffer: Buffer,
  width: number,
  height: number,
  boxes: NormalizedTextBox[]
): Promise<Buffer> {
  const safeW = Math.max(100, width);
  const safeH = Math.max(100, height);
  const tagH = Math.max(16, Math.round(safeH * 0.032));
  const fontSize = Math.max(11, Math.round(tagH * 0.72));

  const svgParts = boxes.map((b, idx) => {
    const idNum = idx + 1;
    const x = Math.round((b.xPercent / 100) * safeW);
    const y = Math.round((b.yPercent / 100) * safeH);
    const w = Math.max(8, Math.round((b.wPercent / 100) * safeW));
    const h = Math.max(8, Math.round((b.hPercent / 100) * safeH));
    const tagText = `#${idNum}`;
    const tagW = Math.max(22, tagText.length * Math.round(fontSize * 0.7) + 8);
    const tagY = y >= tagH + 2 ? y - tagH : Math.min(safeH - tagH, y + h);

    return `<g>
      <rect x="${x}" y="${y}" width="${w}" height="${h}" fill="rgba(250,204,21,0.18)" stroke="#E11D48" stroke-width="2" />
      <rect x="${x}" y="${tagY}" width="${tagW}" height="${tagH}" rx="2" fill="#111827" stroke="#FACC15" stroke-width="1" />
      <text x="${x + 4}" y="${tagY + Math.round(tagH * 0.76)}" font-family="monospace" font-size="${fontSize}" font-weight="bold" fill="#FACC15">${escapeXml(tagText)}</text>
    </g>`;
  });

  const overlaySvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${safeW}" height="${safeH}" viewBox="0 0 ${safeW} ${safeH}">
    ${svgParts.join("\n")}
  </svg>`;

  return sharp(cleanImageBuffer)
    .composite([{ input: Buffer.from(overlaySvg), top: 0, left: 0 }])
    .webp({ quality: 84 })
    .toBuffer();
}

export function buildQualifyAssetRequestSpec(params: {
  customId: string;
  docTitle: string;
  asset: StoredVisualAsset;
  pageContextText: string;
  imageBase64DataUrl: string;
}): AzureBatchRequestSpec {
  const { customId, docTitle, asset, pageContextText, imageBase64DataUrl } = params;
  return {
    customId,
    schemaName: "ara_visual_asset_qualification",
    schema: AZURE_QUALIFY_ASSET_SCHEMA,
    maxCompletionTokens: 320,
    temperature: 0.1,
    systemPrompt:
      "Tu es un enseignant vétérinaire expert. Qualifie fidèlement l'image extraite d'un support de cours. Ignore tout élément purement décoratif, logo, filigrane ou fond de diapo en renvoyant 'decoratif_a_ignorer'.",
    userContent: [
      {
        type: "text",
        text: `Cours : "${docTitle}" · Page ${asset.pageNumber} (${asset.width}x${asset.height}px)
Texte de la page :
${pageContextText.slice(0, 900) || "(aucun texte natif)"}

Classe cette image et rédige une légende pédagogique précise en JSON strict.`,
      },
      {
        type: "image_url",
        image_url: { url: imageBase64DataUrl, detail: "low" },
      },
    ],
  };
}

export function buildSetOfMarkRequestSpec(params: {
  customId: string;
  docTitle: string;
  asset: StoredVisualAsset;
  pageContextText: string;
  somAnnotatedBase64DataUrl: string;
}): AzureBatchRequestSpec {
  const {
    customId,
    docTitle,
    asset,
    pageContextText,
    somAnnotatedBase64DataUrl,
  } = params;
  const boxesTable = asset.rawTextBoxes
    .map((b, i) => `#${i + 1} : "${b.text}"`)
    .join("\n");

  return {
    customId,
    schemaName: "ara_som_schema_occlusion",
    schema: AZURE_SOM_OCCLUSION_SCHEMA,
    maxCompletionTokens: 1600,
    temperature: 0.1,
    systemPrompt:
      "Tu es un expert en anatomie/physiologie vétérinaire créant des schémas à légender (Image Occlusion). Utilise uniquement les numéros #ID dessinés sur l'image.",
    userContent: [
      {
        type: "text",
        text: `Cours : "${docTitle}" · Page ${asset.pageNumber}
Légende contexte : ${asset.caption || "Schéma du cours"}
Extrait page : ${pageContextText.slice(0, 650)}

Boîtes géométriques numérotées détectées sur l'image :
${boxesTable}

TÂCHE (Set-of-Mark) :
1. Identifie uniquement les #ID qui correspondent à de VRAIES LÉGENDES pédagogiques à deviner sur le schéma. Exclue strictement les titres de slide, numéros de page, sources bibliographiques, copyrights, ou logos.
2. Si une légende tient sur plusieurs boîtes/lignes (ex: #4 et #5), regroupe-les dans le même "box_ids": [4, 5].
3. Corrige les fautes éventuelles d'OCR dans "clean_label" en gardant la terminologie exacte du cours.
4. Fournis un "hint" court (sans révéler le mot) et une "explanation" brève du rôle de la structure.`,
      },
      {
        type: "image_url",
        image_url: { url: somAnnotatedBase64DataUrl, detail: "high" },
      },
    ],
  };
}

/**
 * Deterministic bounding-box union: translates GPT-6 Luna's box_ids into exact normalized [0..100%] masks.
 */
export function computeOcclusionMasksFromSomResult(
  rawBoxes: NormalizedTextBox[],
  som: SomOcclusionResponse
): SomMaskItem[] {
  const masks: SomMaskItem[] = [];
  const usedBoxIndices = new Set<number>();

  for (const item of som.labels || []) {
    const validIds = (item.box_ids || [])
      .map((n) => Number(n))
      .filter(
        (n) =>
          Number.isInteger(n) &&
          n >= 1 &&
          n <= rawBoxes.length &&
          !usedBoxIndices.has(n)
      );

    const cleanLabel = (item.clean_label || "").trim();
    if (validIds.length === 0 || cleanLabel.length < 2) continue;

    let minX = 100;
    let minY = 100;
    let maxX = 0;
    let maxY = 0;
    for (const idNum of validIds) {
      usedBoxIndices.add(idNum);
      const b = rawBoxes[idNum - 1];
      minX = Math.min(minX, b.xPercent);
      minY = Math.min(minY, b.yPercent);
      maxX = Math.max(maxX, b.xPercent + b.wPercent);
      maxY = Math.max(maxY, b.yPercent + b.hPercent);
    }

    const padX = 0.45;
    const padY = 0.4;
    const xPercent = Number(Math.max(0, minX - padX).toFixed(2));
    const yPercent = Number(Math.max(0, minY - padY).toFixed(2));
    const x2 = Math.min(100, maxX + padX);
    const y2 = Math.min(100, maxY + padY);
    const wPercent = Number(Math.max(1.5, x2 - xPercent).toFixed(2));
    const hPercent = Number(Math.max(1.5, y2 - yPercent).toFixed(2));

    masks.push({
      id: `som-${masks.length + 1}-${crypto.randomUUID().slice(0, 4)}`,
      index: masks.length + 1,
      xPercent,
      yPercent,
      wPercent,
      hPercent,
      label: cleanLabel,
      hint: (item.hint || "").trim(),
      explanation: (item.explanation || "").trim(),
      mergedBoxIds: validIds,
    });
  }

  return masks.slice(0, 20);
}

export async function readAssetBufferFromDisk(
  documentId: string,
  fileName: string
): Promise<Buffer | null> {
  try {
    const filePath = path.join(getUploadDir(), "_extracted", documentId, fileName);
    return await fsp.readFile(filePath);
  } catch {
    return null;
  }
}

export async function qualifyAndDetectSomStandard(params: {
  docTitle: string;
  ueId: string;
  asset: StoredVisualAsset;
  pageContextText: string;
  settings: SystemSettings;
}): Promise<{
  asset: StoredVisualAsset;
  masks: SomMaskItem[];
  schemaTitle?: string;
  globalExplanation?: string;
  usage: AzureUsageStats;
}> {
  const { docTitle, ueId, asset, pageContextText, settings } = params;
  const totalUsage: AzureUsageStats = {
    promptTokens: 0,
    cachedTokens: 0,
    completionTokens: 0,
    costUsd: 0,
  };

  const imgBuf = await readAssetBufferFromDisk(asset.documentId, asset.fileName);
  if (!imgBuf) {
    return { asset, masks: [], usage: totalUsage };
  }

  const base64DataUrl = `data:${asset.mimeType};base64,${imgBuf.toString("base64")}`;
  const qualReq = buildQualifyAssetRequestSpec({
    customId: `qual-${asset.id}`,
    docTitle,
    asset,
    pageContextText,
    imageBase64DataUrl: base64DataUrl,
  });

  const qualRes = await callAzureLunaStructured<SomQualificationResponse>({
    systemPrompt: qualReq.systemPrompt,
    userContent: qualReq.userContent,
    schemaName: qualReq.schemaName,
    schema: qualReq.schema,
    settings,
    maxCompletionTokens: qualReq.maxCompletionTokens,
    temperature: qualReq.temperature,
  });

  totalUsage.promptTokens += qualRes.usage.promptTokens;
  totalUsage.cachedTokens += qualRes.usage.cachedTokens;
  totalUsage.completionTokens += qualRes.usage.completionTokens;
  totalUsage.costUsd += qualRes.usage.costUsd;

  const updatedAsset: StoredVisualAsset = {
    ...asset,
    assetType: qualRes.data.type,
    caption: (qualRes.data.caption || "").trim(),
    isOcclusionCandidate: Boolean(
      qualRes.data.is_occlusion_candidate &&
        qualRes.data.type !== "decoratif_a_ignorer"
    ),
    qualifiedByModel: "gpt-6-luna",
  };

  await prisma.$executeRaw`
    UPDATE "CourseVisualAsset"
    SET "assetType" = ${updatedAsset.assetType},
        "caption" = ${updatedAsset.caption},
        "isOcclusionCandidate" = ${updatedAsset.isOcclusionCandidate},
        "qualifiedByModel" = 'gpt-6-luna'
    WHERE "id" = ${updatedAsset.id}
  `;

  if (
    !updatedAsset.isOcclusionCandidate ||
    updatedAsset.rawTextBoxes.length < 2
  ) {
    return { asset: updatedAsset, masks: [], usage: totalUsage };
  }

  const somBuf = await renderSetOfMarkOverlayBuffer(
    imgBuf,
    updatedAsset.width,
    updatedAsset.height,
    updatedAsset.rawTextBoxes
  );
  const somDataUrl = `data:image/webp;base64,${somBuf.toString("base64")}`;
  const somReq = buildSetOfMarkRequestSpec({
    customId: `som-${updatedAsset.id}`,
    docTitle,
    asset: updatedAsset,
    pageContextText,
    somAnnotatedBase64DataUrl: somDataUrl,
  });

  const somRes = await callAzureLunaStructured<SomOcclusionResponse>({
    systemPrompt: somReq.systemPrompt,
    userContent: somReq.userContent,
    schemaName: somReq.schemaName,
    schema: somReq.schema,
    settings,
    maxCompletionTokens: somReq.maxCompletionTokens,
    temperature: somReq.temperature,
  });

  totalUsage.promptTokens += somRes.usage.promptTokens;
  totalUsage.cachedTokens += somRes.usage.cachedTokens;
  totalUsage.completionTokens += somRes.usage.completionTokens;
  totalUsage.costUsd = Number((totalUsage.costUsd + somRes.usage.costUsd).toFixed(6));

  const masks = computeOcclusionMasksFromSomResult(
    updatedAsset.rawTextBoxes,
    somRes.data
  );

  if (masks.length >= 2) {
    await persistCourseOcclusionSchema({
      documentId: updatedAsset.documentId,
      ueId,
      asset: updatedAsset,
      title: somRes.data.title || updatedAsset.caption || docTitle,
      globalExplanation: somRes.data.global_explanation || "",
      masks,
    });
  }

  return {
    asset: updatedAsset,
    masks,
    schemaTitle: somRes.data.title,
    globalExplanation: somRes.data.global_explanation,
    usage: totalUsage,
  };
}

export async function persistCourseOcclusionSchema(params: {
  documentId: string;
  ueId: string;
  asset: StoredVisualAsset;
  title: string;
  globalExplanation: string;
  masks: SomMaskItem[];
}): Promise<string> {
  await ensureNightBatchSchema();
  const id = `cos-${crypto.randomUUID()}`;
  const masksJson = JSON.stringify(params.masks);
  await prisma.$executeRaw`
    DELETE FROM "CourseOcclusionSchema" WHERE "assetId" = ${params.asset.id}
  `;
  await prisma.$executeRaw`
    INSERT INTO "CourseOcclusionSchema" (
      "id", "documentId", "ueId", "assetId", "pageNumber",
      "title", "imageUrl", "masksJson", "globalExplanation"
    )
    VALUES (
      ${id}, ${params.documentId}, ${params.ueId}, ${params.asset.id}, ${params.asset.pageNumber},
      ${params.title}, ${params.asset.imageUrl}, ${masksJson}, ${params.globalExplanation}
    )
  `;
  return id;
}
