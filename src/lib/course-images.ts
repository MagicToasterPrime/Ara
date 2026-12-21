import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";
import JSZip from "jszip";
import { getFileExtension, getFileKind } from "@/lib/file-types";
import { checkOcrToolsAvailable } from "@/lib/ocr";
import { extractPdfPages, normalizePdfExtractedText } from "@/lib/pdf";
import { getUploadDir, resolveDocumentFilePath } from "@/lib/storage";

const execFileAsync = promisify(execFile);

const MAX_EXTRACT_SOURCE_BYTES = 150 * 1024 * 1024;
const MAX_IMAGES_PER_DOC = 36;
const MANIFEST_VERSION = 2;

export interface OverlayTextBox {
  text: string;
  xPercent: number;
  yPercent: number;
  wPercent: number;
  hPercent: number;
}

export interface ExtractedCourseImage {
  id: string;
  documentId: string;
  documentTitle: string;
  fileName: string;
  ueId: string;
  ueCode: string;
  ueTitle: string;
  chapterTitle: string;
  pageNumber: number;
  imageFileName: string;
  imageUrl: string;
  mimeType: string;
  width: number;
  height: number;
  byteSize: number;
  slideTitle: string;
  caption: string;
  contextText: string;
  kindHint: "PHOTO" | "SCHEMA";
  overlayBoxes?: OverlayTextBox[];
}

export interface CourseImageDocInput {
  id: string;
  title: string;
  fileName: string;
  mimeType?: string;
  localPath: string;
  chapterTitle: string;
  ueId: string;
  ueCode: string;
  ueTitle: string;
}

interface StoredManifest {
  version: number;
  sourceSize: number;
  sourceMtimeMs: number;
  images: ExtractedCourseImage[];
}

const SCHEMA_HINT_RE =
  /\b(?:sch[eé]ma|diagramme|coupe|l[eé]gende|anatomie|organigramme|cycle|voie|cascade|topographie|ext[eé]rieur|squelette|vascularisation|innervation|appareil|coupes?|histologi(?:e|que))\b/i;

const CAPTION_LINE_RE =
  /^(?:fig(?:ure)?\.?|sch[eé]ma|planche|coupe|diagramme|tableau|photo(?:graphie)?)\s*[\d.:a-zA-Z-]*/i;

const DECORATIVE_MEDIA_NAME_RE =
  /(?:logo|watermark|filigrane|banner|bandeau|footer|header|pied|entete|background|wallpaper|master|theme|inrae|inra\b|cnrs|inserm|cirad|anses|vetagro|oniris|enva|envt|envl|universit|ministere|republique|marianne|copyright|creative.?commons)/i;

const COVER_OR_INSTITUTION_SLIDE_RE =
  /^(?:plan|sommaire|merci|questions?\s*\??|bibliographie|r[eé]f[eé]rences|remerciements?|cr[eé]dits|table\s+des\s+mati[eè]res|objectifs?\s+p[eé]dagogiques)$/i;

const INSTITUTION_MENTION_RE =
  /\b(?:inrae?|cnrs|inserm|cirad|anses|vetagro|oniris|enva|envt|envl|r[eé]publique\s+fran[cç]aise|minist[eè]re\s+de|umr\s*\d*|unit[eé]\s+mixte)\b/i;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const lenBuf = Buffer.allocUnsafe(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.allocUnsafe(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

export function encodeRawRgbOrGrayToPng(
  width: number,
  height: number,
  channels: 1 | 3 | 4,
  rawPixels: Buffer
): Buffer {
  const expectedMin = width * height * channels;
  if (width <= 0 || height <= 0 || rawPixels.length < expectedMin) {
    throw new Error("Tampon pixels invalide pour encodage PNG.");
  }
  const stride = width * channels;
  const scanlines = Buffer.allocUnsafe((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const dstOff = y * (stride + 1);
    scanlines[dstOff] = 0; // PNG filter type 0 (None)
    rawPixels.copy(scanlines, dstOff + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // Bit depth
  ihdr[9] = channels === 1 ? 0 : channels === 3 ? 2 : 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = zlib.deflateSync(scanlines, { level: 6 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function unfilterPngScanlines(
  filtered: Buffer,
  width: number,
  height: number,
  channels: number
): Buffer | null {
  const bpp = channels;
  const stride = width * bpp;
  const rowBytes = stride + 1;
  if (filtered.length < rowBytes * height) return null;

  const out = Buffer.allocUnsafe(stride * height);
  for (let y = 0; y < height; y += 1) {
    const srcStart = y * rowBytes;
    const filterType = filtered[srcStart];
    const dstStart = y * stride;
    const prevStart = (y - 1) * stride;

    for (let x = 0; x < stride; x += 1) {
      const raw = filtered[srcStart + 1 + x];
      const a = x >= bpp ? out[dstStart + x - bpp] : 0;
      const b = y > 0 ? out[prevStart + x] : 0;
      const c = y > 0 && x >= bpp ? out[prevStart + x - bpp] : 0;

      let val = raw;
      if (filterType === 1) val = (raw + a) & 0xff;
      else if (filterType === 2) val = (raw + b) & 0xff;
      else if (filterType === 3) val = (raw + ((a + b) >> 1)) & 0xff;
      else if (filterType === 4) val = (raw + paethPredictor(a, b, c)) & 0xff;
      out[dstStart + x] = val;
    }
  }
  return out;
}

function decodePngPixelsForAnalysis(
  buf: Buffer
): { width: number; height: number; colorType: number; pixels: Buffer } | null {
  if (
    buf.length < 33 ||
    buf[0] !== 0x89 ||
    buf[1] !== 0x50 ||
    buf[2] !== 0x4e ||
    buf[3] !== 0x47
  ) {
    return null;
  }

  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let colorType = 2;
  let interlace = 0;
  const idatChunks: Buffer[] = [];

  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString("ascii");
    const dataStart = pos + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > buf.length) break;

    if (type === "IHDR" && len >= 13) {
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
      interlace = buf[dataStart + 12];
    } else if (type === "IDAT") {
      idatChunks.push(buf.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }
    pos = dataEnd + 4;
  }

  if (
    width <= 0 ||
    height <= 0 ||
    width * height > 24_000_000 ||
    bitDepth !== 8 ||
    interlace !== 0 ||
    idatChunks.length === 0
  ) {
    return null;
  }

  const channels =
    colorType === 0
      ? 1
      : colorType === 2
      ? 3
      : colorType === 4
      ? 2
      : colorType === 6
      ? 4
      : 0;
  if (channels === 0) return null;

  try {
    const inflated = zlib.inflateSync(Buffer.concat(idatChunks));
    const pixels = unfilterPngScanlines(inflated, width, height, channels);
    if (!pixels) return null;
    return { width, height, colorType, pixels };
  } catch {
    return null;
  }
}

export function analyzeImageVisualQuality(
  buf: Buffer,
  dims: { width: number; height: number; mimeType: string }
): { usable: boolean; reason?: string } {
  const pixelArea = dims.width * dims.height;
  if (pixelArea <= 0) return { usable: false, reason: "dimensions nulles" };

  if (dims.mimeType === "image/png") {
    const decoded = decodePngPixelsForAnalysis(buf);
    if (decoded) {
      const { width, height, colorType, pixels } = decoded;
      const channels =
        colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 4 ? 2 : 4;

      const sampleAt = (px: number, py: number) => {
        const idx = (py * width + px) * channels;
        if (channels === 1) {
          const v = pixels[idx];
          return { r: v, g: v, b: v, a: 255 };
        }
        if (channels === 2) {
          const v = pixels[idx];
          return { r: v, g: v, b: v, a: pixels[idx + 1] };
        }
        if (channels === 3) {
          return {
            r: pixels[idx],
            g: pixels[idx + 1],
            b: pixels[idx + 2],
            a: 255,
          };
        }
        return {
          r: pixels[idx],
          g: pixels[idx + 1],
          b: pixels[idx + 2],
          a: pixels[idx + 3],
        };
      };

      const corner = sampleAt(0, 0);
      const stepX = Math.max(1, Math.floor(width / 56));
      const stepY = Math.max(1, Math.floor(height / 56));

      let totalSamples = 0;
      let uniformSamples = 0;
      let opaqueSamples = 0;
      let edgeSamples = 0;
      const colorBuckets = new Set<number>();

      for (let y = 0; y < height; y += stepY) {
        let prevLum = -1;
        for (let x = 0; x < width; x += stepX) {
          const p = sampleAt(x, y);
          totalSamples += 1;
          if (p.a < 28) {
            uniformSamples += 1;
            continue;
          }
          opaqueSamples += 1;
          const lum = (p.r * 299 + p.g * 587 + p.b * 114) / 1000;
          const isNearCorner =
            corner.a >= 28 &&
            Math.abs(p.r - corner.r) <= 10 &&
            Math.abs(p.g - corner.g) <= 10 &&
            Math.abs(p.b - corner.b) <= 10;
          const isNearWhite = lum >= 244 && Math.max(p.r, p.g, p.b) - Math.min(p.r, p.g, p.b) <= 14;
          if (isNearCorner || isNearWhite) {
            uniformSamples += 1;
          }
          if (prevLum >= 0 && Math.abs(lum - prevLum) >= 18) {
            edgeSamples += 1;
          }
          prevLum = lum;

          const bucket =
            ((p.r >> 4) << 8) | ((p.g >> 4) << 4) | (p.b >> 4);
          colorBuckets.add(bucket);
        }
      }

      if (totalSamples > 0) {
        const opaqueRatio = opaqueSamples / totalSamples;
        const uniformRatio = uniformSamples / totalSamples;
        const edgeRatio = edgeSamples / totalSamples;

        if (opaqueRatio < 0.05) {
          return { usable: false, reason: "image quasi transparente" };
        }
        if (uniformRatio >= 0.985 && edgeRatio < 0.004) {
          return { usable: false, reason: "page blanche ou fond uni" };
        }
        if (edgeRatio < 0.008 && colorBuckets.size <= 3) {
          return { usable: false, reason: "décoration plate sans contenu" };
        }
      }
      return { usable: true };
    }
  }

  // Fallback heuristic for JPEG / WebP: blank white or solid slides compress extremely tightly
  const bytesPerPixel = buf.byteLength / pixelArea;
  if (pixelArea >= 140_000 && bytesPerPixel < 0.016) {
    return { usable: false, reason: "aplat blanc compressé" };
  }
  return { usable: true };
}

export function parseImageDimensions(buf: Buffer): {
  width: number;
  height: number;
  mimeType: string;
  ext: string;
} | null {
  if (!buf || buf.length < 16) return null;

  // PNG
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf.length >= 24
  ) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width > 0 && height > 0) {
      return { width, height, mimeType: "image/png", ext: "png" };
    }
  }

  // GIF
  if (
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38
  ) {
    const width = buf.readUInt16LE(6);
    const height = buf.readUInt16LE(8);
    if (width > 0 && height > 0) {
      return { width, height, mimeType: "image/gif", ext: "gif" };
    }
  }

  // WebP
  if (
    buf.length >= 30 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    const tag = buf.subarray(12, 16).toString("ascii");
    if (tag === "VP8 " && buf.length >= 30) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      if (width > 0 && height > 0) {
        return { width, height, mimeType: "image/webp", ext: "webp" };
      }
    } else if (tag === "VP8L" && buf.length >= 25 && buf[20] === 0x2f) {
      const packed = buf.readUInt32LE(21);
      const width = (packed & 0x3fff) + 1;
      const height = ((packed >> 14) & 0x3fff) + 1;
      if (width > 0 && height > 0) {
        return { width, height, mimeType: "image/webp", ext: "webp" };
      }
    } else if (tag === "VP8X" && buf.length >= 30) {
      const width = 1 + buf.readUIntLE(24, 3);
      const height = 1 + buf.readUIntLE(27, 3);
      if (width > 0 && height > 0) {
        return { width, height, mimeType: "image/webp", ext: "webp" };
      }
    }
  }

  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let pos = 2;
    while (pos + 4 < buf.length) {
      if (buf[pos] !== 0xff) {
        pos += 1;
        continue;
      }
      while (pos < buf.length && buf[pos] === 0xff) pos += 1;
      if (pos >= buf.length) break;
      const marker = buf[pos];
      pos += 1;

      if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
        continue;
      }
      if (pos + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(pos);
      if (segLen < 2 || pos + segLen > buf.length) break;

      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && pos + 7 < buf.length) {
        const height = buf.readUInt16BE(pos + 3);
        const width = buf.readUInt16BE(pos + 5);
        if (width > 0 && height > 0) {
          return { width, height, mimeType: "image/jpeg", ext: "jpg" };
        }
      }
      pos += segLen;
    }
  }

  return null;
}

export function getExtractedImagesDir(documentId: string): string {
  const safeId = documentId.replace(/[^a-zA-Z0-9_-]/g, "");
  return path.join(getUploadDir(), "_extracted", safeId || "unknown");
}

export function resolveExtractedImagePath(
  documentId: string,
  imageFileName: string
): string {
  if (!/^[a-zA-Z0-9._-]+$/.test(imageFileName)) {
    throw new Error("Nom d'image invalide");
  }
  const dir = path.resolve(getExtractedImagesDir(documentId));
  const resolved = path.resolve(dir, imageFileName);
  if (!resolved.startsWith(dir + path.sep)) {
    throw new Error("Accès image hors répertoire");
  }
  return resolved;
}

export async function readExtractedImageBuffer(
  documentId: string,
  imageFileName: string
): Promise<{ buffer: Buffer; mimeType: string } | null> {
  try {
    const filePath = resolveExtractedImagePath(documentId, imageFileName);
    const buffer = await fsp.readFile(filePath);
    const ext = getFileExtension(imageFileName);
    const mimeType =
      ext === "png"
        ? "image/png"
        : ext === "jpg" || ext === "jpeg"
        ? "image/jpeg"
        : ext === "webp"
        ? "image/webp"
        : ext === "gif"
        ? "image/gif"
        : parseImageDimensions(buffer)?.mimeType || "application/octet-stream";
    return { buffer, mimeType };
  } catch {
    return null;
  }
}

export async function deleteExtractedCourseImages(
  documentId: string
): Promise<void> {
  const dir = getExtractedImagesDir(documentId);
  await fsp.rm(dir, { recursive: true, force: true }).catch(() => null);
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    });
}

function resolveZipTarget(baseDir: string, target: string): string {
  if (target.startsWith("/")) return target.slice(1);
  const stack = baseDir.split("/").filter(Boolean);
  for (const seg of target.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") stack.pop();
    else stack.push(seg);
  }
  return stack.join("/");
}

function parseRelsMap(relsXml: string): Map<string, string> {
  const map = new Map<string, string>();
  const relRe = /<Relationship\b[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = relRe.exec(relsXml)) !== null) {
    const tag = m[0];
    const idM = /\bId="([^"]+)"/i.exec(tag);
    const targetM = /\bTarget="([^"]+)"/i.exec(tag);
    if (idM?.[1] && targetM?.[1]) {
      map.set(idM[1], targetM[1]);
    }
  }
  return map;
}

interface RawExtractedCandidate {
  buffer: Buffer;
  pageNumber: number;
  slideTitle: string;
  caption: string;
  contextText: string;
  overlayBoxes?: OverlayTextBox[];
  preferSchemaHint?: boolean;
}

function extractXmlTextLines(
  xml: string,
  paraRe: RegExp,
  textRunRe: RegExp
): string[] {
  const lines: string[] = [];
  let pm: RegExpExecArray | null;
  paraRe.lastIndex = 0;
  while ((pm = paraRe.exec(xml)) !== null) {
    const pBody = pm[0];
    const parts: string[] = [];
    let tm: RegExpExecArray | null;
    textRunRe.lastIndex = 0;
    while ((tm = textRunRe.exec(pBody)) !== null) {
      if (tm[1]) parts.push(decodeXmlEntities(tm[1]));
    }
    const line = parts.join("").replace(/\s+/g, " ").trim();
    if (line) lines.push(line);
  }
  return lines;
}

function extractTitleAndCaptionFromLines(lines: string[]): {
  slideTitle: string;
  caption: string;
} {
  let slideTitle = "";
  let caption = "";
  for (const line of lines) {
    const clean = line.replace(/^#{1,4}\s*/, "").trim();
    if (!clean) continue;
    if (!caption && CAPTION_LINE_RE.test(clean)) {
      caption = clean.slice(0, 140);
    }
    if (
      !slideTitle &&
      clean.length >= 2 &&
      clean.length <= 95 &&
      !/^\[REP[ÈE]RE/i.test(clean) &&
      !/^\d+\s*\/\s*\d+$/.test(clean)
    ) {
      slideTitle = clean;
    }
  }
  return { slideTitle, caption };
}

function extractEmuBox(
  xml: string
): { x: number; y: number; w: number; h: number } | null {
  const offM = /<a:off\b[^>]*x="(-?\d+)"[^>]*y="(-?\d+)"[^>]*\/?>/i.exec(xml);
  const extM = /<a:ext\b[^>]*cx="(\d+)"[^>]*cy="(\d+)"[^>]*\/?>/i.exec(xml);
  if (!offM || !extM) return null;
  const x = Number.parseFloat(offM[1]);
  const y = Number.parseFloat(offM[2]);
  const w = Number.parseFloat(extM[1]);
  const h = Number.parseFloat(extM[2]);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    return null;
  }
  return { x, y, w, h };
}

async function extractPptxOrOdpCandidates(
  buffer: Buffer,
  ext: string
): Promise<{ totalPages: number; candidates: RawExtractedCandidate[] }> {
  const zip = await JSZip.loadAsync(buffer);
  const candidates: RawExtractedCandidate[] = [];

  if (ext === "odp") {
    const contentFile = zip.file("content.xml");
    if (!contentFile) return { totalPages: 1, candidates };
    const xml = await contentFile.async("string");
    const pageChunks = xml.split(/<draw:page\b[^>]*>/i).slice(1);

    for (let i = 0; i < pageChunks.length; i += 1) {
      const slideXml = pageChunks[i].split(/<\/draw:page>/i)[0] || "";
      const lines = extractXmlTextLines(
        slideXml,
        /<text:p\b[^>]*>[\s\S]*?<\/text:p>/gi,
        />([^<]+)</gi
      );
      const { slideTitle, caption } = extractTitleAndCaptionFromLines(lines);
      const contextText = normalizePdfExtractedText(lines.join("\n"));

      const imgRe = /xlink:href="([^"]+)"/gi;
      let im: RegExpExecArray | null;
      const seenPaths = new Set<string>();
      while ((im = imgRe.exec(slideXml)) !== null) {
        const entryPath = im[1].replace(/^\//, "");
        if (DECORATIVE_MEDIA_NAME_RE.test(entryPath)) continue;
        if (seenPaths.has(entryPath)) continue;
        seenPaths.add(entryPath);
        const file = zip.file(entryPath);
        if (!file) continue;
        const imgBuf = Buffer.from(await file.async("uint8array"));
        candidates.push({
          buffer: imgBuf,
          pageNumber: i + 1,
          slideTitle,
          caption,
          contextText,
        });
      }
    }

    return { totalPages: Math.max(1, pageChunks.length), candidates };
  }

  // Collect media inherited from slideMasters / slideLayouts (university/INRAE headers, backgrounds)
  const masterMediaPaths = new Set<string>();
  for (const relName of Object.keys(zip.files)) {
    if (
      /^ppt\/slide(?:Masters|Layouts)\/_rels\/[^/]+\.rels$/i.test(relName)
    ) {
      const relFile = zip.file(relName);
      if (!relFile) continue;
      const rels = parseRelsMap(await relFile.async("string"));
      const baseDir = relName.replace(/\/_rels\/[^/]+$/, "");
      for (const target of Array.from(rels.values())) {
        if (/\.(?:png|jpe?g|gif|webp|emf|wmf|svg)$/i.test(target)) {
          masterMediaPaths.add(resolveZipTarget(baseDir, target).toLowerCase());
        }
      }
    }
  }

  // PPTX / PPSX
  let slideWidth = 9144000;
  let slideHeight = 5143500;
  let slidePaths: string[] = [];
  const presFile = zip.file("ppt/presentation.xml");
  const presRelsFile = zip.file("ppt/_rels/presentation.xml.rels");
  if (presFile && presRelsFile) {
    const [presXml, presRelsXml] = await Promise.all([
      presFile.async("string"),
      presRelsFile.async("string"),
    ]);
    const sldSzM = /<p:sldSz\b[^>]*cx="(\d+)"[^>]*cy="(\d+)"/i.exec(presXml);
    if (sldSzM) {
      slideWidth = Math.max(1, Number.parseInt(sldSzM[1], 10) || slideWidth);
      slideHeight = Math.max(1, Number.parseInt(sldSzM[2], 10) || slideHeight);
    }
    const relsMap = parseRelsMap(presRelsXml);
    const sldIdRe = /<p:sldId\b[^>]*r:id="([^"]+)"[^>]*\/?>/gi;
    let m: RegExpExecArray | null;
    while ((m = sldIdRe.exec(presXml)) !== null) {
      const target = relsMap.get(m[1]);
      if (target) slidePaths.push(resolveZipTarget("ppt", target));
    }
  }

  if (slidePaths.length === 0) {
    slidePaths = Object.keys(zip.files)
      .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
      .sort((a, b) => {
        const na = Number.parseInt(/slide(\d+)\.xml/i.exec(a)?.[1] || "0", 10);
        const nb = Number.parseInt(/slide(\d+)\.xml/i.exec(b)?.[1] || "0", 10);
        return na - nb;
      });
  }

  for (let i = 0; i < slidePaths.length; i += 1) {
    const slidePath = slidePaths[i];
    const slideFile = zip.file(slidePath);
    if (!slideFile) continue;

    const slideXml = await slideFile.async("string");
    const baseName = slidePath.split("/").pop() || "";
    const relsFile = zip.file(`ppt/slides/_rels/${baseName}.rels`);
    const relsMap = relsFile
      ? parseRelsMap(await relsFile.async("string"))
      : new Map<string, string>();

    let explicitTitle = "";
    const allLines: string[] = [];
    const positionedLabels: Array<{
      text: string;
      box: { x: number; y: number; w: number; h: number };
    }> = [];

    const spRe = /<p:sp\b[^>]*>([\s\S]*?)<\/p:sp>/gi;
    let spM: RegExpExecArray | null;
    while ((spM = spRe.exec(slideXml)) !== null) {
      const spXml = spM[1];
      const isTitleShape = /<p:ph\b[^>]*type="(?:title|ctrTitle)"/i.test(spXml);
      const spLines = extractXmlTextLines(
        spXml,
        /<a:p\b[^>]*>[\s\S]*?<\/a:p>/gi,
        /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/gi
      );
      if (spLines.length === 0) continue;
      for (const l of spLines) allLines.push(l);
      if (isTitleShape && !explicitTitle) {
        explicitTitle = spLines.join(" ").trim();
      } else {
        const joined = spLines.join(" ").trim();
        const box = extractEmuBox(spXml);
        if (box && joined.length >= 2 && joined.length <= 45) {
          positionedLabels.push({ text: joined, box });
        }
      }
    }

    // Speaker notes
    let notesText = "";
    for (const target of Array.from(relsMap.values())) {
      if (!target.includes("notesSlide")) continue;
      const notesPath = resolveZipTarget("ppt/slides", target);
      const notesFile = zip.file(notesPath);
      if (!notesFile) continue;
      const notesLines = extractXmlTextLines(
        await notesFile.async("string"),
        /<a:p\b[^>]*>[\s\S]*?<\/a:p>/gi,
        /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/gi
      );
      if (notesLines.length > 0) {
        notesText = notesLines.join("\n");
      }
    }

    const { slideTitle: fallbackTitle, caption } =
      extractTitleAndCaptionFromLines(allLines);
    const slideTitle = explicitTitle || fallbackTitle;
    const contextText = normalizePdfExtractedText(
      [...allLines, notesText ? `[Notes] ${notesText}` : ""].filter(Boolean).join("\n")
    );

    const picRe = /<p:pic\b[^>]*>([\s\S]*?)<\/p:pic>/gi;
    let picM: RegExpExecArray | null;
    const slidePics: Array<{
      imgBuf: Buffer;
      box: { x: number; y: number; w: number; h: number } | null;
    }> = [];
    const seenZipPaths = new Set<string>();

    while ((picM = picRe.exec(slideXml)) !== null) {
      const picXml = picM[1];
      const picNameM = /<p:cNvPr\b[^>]*name="([^"]+)"/i.exec(picXml);
      const picName = picNameM?.[1] || "";
      const blipM = /<a:blip\b[^>]*r:embed="([^"]+)"/i.exec(picXml);
      if (!blipM?.[1]) continue;
      const target = relsMap.get(blipM[1]);
      if (!target) continue;
      const mediaPath = resolveZipTarget("ppt/slides", target);
      if (masterMediaPaths.has(mediaPath.toLowerCase())) continue;
      if (
        DECORATIVE_MEDIA_NAME_RE.test(mediaPath) ||
        DECORATIVE_MEDIA_NAME_RE.test(picName)
      ) {
        continue;
      }
      if (seenZipPaths.has(mediaPath)) continue;
      seenZipPaths.add(mediaPath);
      const entry = zip.file(mediaPath);
      if (!entry) continue;
      const box = extractEmuBox(picXml);
      if (box) {
        const slideArea = slideWidth * slideHeight;
        const picAreaRatio = (box.w * box.h) / slideArea;
        const topRatio = box.y / slideHeight;
        const bottomRatio = (box.y + box.h) / slideHeight;
        // Skip small corner/header/footer logos even if unique
        if (picAreaRatio < 0.065 && (topRatio < 0.18 || bottomRatio > 0.82)) {
          continue;
        }
      }
      const imgBuf = Buffer.from(await entry.async("uint8array"));
      slidePics.push({ imgBuf, box });
    }

    const slideArea = slideWidth * slideHeight;
    const filteredSlidePics =
      slidePics.length > 1
        ? slidePics.filter((p) => {
            if (!p.box) return true;
            const areaRatio = (p.box.w * p.box.h) / slideArea;
            // Full-slide background decoration behind real content photos
            return areaRatio < 0.88;
          })
        : slidePics;

    for (const pic of filteredSlidePics) {
      let overlayBoxes: OverlayTextBox[] | undefined;
      if (slidePics.length === 1 && pic.box && positionedLabels.length >= 2) {
        const b = pic.box;
        const marginX = b.w * 0.04;
        const marginY = b.h * 0.04;
        const overlapping = positionedLabels.filter(({ box }) => {
          const cx = box.x + box.w / 2;
          const cy = box.y + box.h / 2;
          return (
            cx >= b.x - marginX &&
            cx <= b.x + b.w + marginX &&
            cy >= b.y - marginY &&
            cy <= b.y + b.h + marginY
          );
        });
        if (overlapping.length >= 2) {
          overlayBoxes = overlapping.slice(0, 14).map(({ text, box }) => ({
            text,
            xPercent: Number(
              Math.max(0, Math.min(98, ((box.x - b.x) / b.w) * 100)).toFixed(2)
            ),
            yPercent: Number(
              Math.max(0, Math.min(98, ((box.y - b.y) / b.h) * 100)).toFixed(2)
            ),
            wPercent: Number(
              Math.max(3, Math.min(60, (box.w / b.w) * 100)).toFixed(2)
            ),
            hPercent: Number(
              Math.max(2, Math.min(25, (box.h / b.h) * 100)).toFixed(2)
            ),
          }));
        }
      }

      candidates.push({
        buffer: pic.imgBuf,
        pageNumber: i + 1,
        slideTitle,
        caption,
        contextText,
        overlayBoxes,
      });
    }
  }

  return { totalPages: Math.max(1, slidePaths.length), candidates };
}

async function extractDocxOrOdtCandidates(
  buffer: Buffer,
  ext: string
): Promise<{ totalPages: number; candidates: RawExtractedCandidate[] }> {
  const zip = await JSZip.loadAsync(buffer);
  const candidates: RawExtractedCandidate[] = [];

  if (ext === "odt") {
    const contentFile = zip.file("content.xml");
    if (!contentFile) return { totalPages: 1, candidates };
    const xml = await contentFile.async("string");
    const blockRe =
      /<(text:h|text:p|draw:image)\b([^>]*)>([\s\S]*?)<\/(?:text:h|text:p|draw:image)>|<(draw:image)\b([^>]*)\/>/gi;
    let charAcc = 0;
    let currentHeading = "";
    const recentParas: string[] = [];
    let m: RegExpExecArray | null;
    while ((m = blockRe.exec(xml)) !== null) {
      const tagName = (m[1] || m[4] || "").toLowerCase();
      if (tagName === "draw:image") {
        const attrs = m[2] || m[5] || "";
        const hrefM = /xlink:href="([^"]+)"/i.exec(attrs);
        if (hrefM?.[1]) {
          const entryPath = hrefM[1].replace(/^\//, "");
          if (DECORATIVE_MEDIA_NAME_RE.test(entryPath)) continue;
          const file = zip.file(entryPath);
          if (file) {
            const pageNumber = Math.max(1, Math.floor(charAcc / 2200) + 1);
            const ctx = recentParas.slice(-4).join("\n");
            const { slideTitle, caption } = extractTitleAndCaptionFromLines(
              recentParas.slice(-4)
            );
            candidates.push({
              buffer: Buffer.from(await file.async("uint8array")),
              pageNumber,
              slideTitle: currentHeading || slideTitle,
              caption,
              contextText: ctx,
            });
          }
        }
      } else {
        const txt = decodeXmlEntities((m[3] || "").replace(/<[^>]+>/g, " "))
          .replace(/\s+/g, " ")
          .trim();
        if (txt) {
          charAcc += txt.length;
          if (tagName === "text:h" && txt.length <= 100) currentHeading = txt;
          recentParas.push(txt);
          if (recentParas.length > 8) recentParas.shift();
        }
      }
    }
    return {
      totalPages: Math.max(1, Math.floor(charAcc / 2200) + 1),
      candidates,
    };
  }

  // DOCX
  const docFile = zip.file("word/document.xml");
  const relsFile = zip.file("word/_rels/document.xml.rels");
  if (!docFile || !relsFile) return { totalPages: 1, candidates };

  const [docXml, relsXml] = await Promise.all([
    docFile.async("string"),
    relsFile.async("string"),
  ]);
  const relsMap = parseRelsMap(relsXml);

  const pRe = /<w:p\b[^>]*>([\s\S]*?)<\/w:p>/gi;
  let pm: RegExpExecArray | null;
  let charAcc = 0;
  let currentHeading = "";

  interface ParaItem {
    text: string;
    pageNumber: number;
    heading: string;
    rIds: string[];
  }
  const paras: ParaItem[] = [];

  while ((pm = pRe.exec(docXml)) !== null) {
    const pXml = pm[1];
    const isHeading = /<w:pStyle\b[^>]*w:val="(?:Heading|Titre|Subtitle|Heading\d)/i.test(
      pXml
    );
    const parts: string[] = [];
    const tRe = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>/gi;
    let tm: RegExpExecArray | null;
    while ((tm = tRe.exec(pXml)) !== null) {
      parts.push(decodeXmlEntities(tm[1]));
    }
    const text = parts.join("").replace(/\s+/g, " ").trim();
    if (text) {
      charAcc += text.length;
      if (isHeading && text.length <= 100) currentHeading = text;
    }

    const rIds: string[] = [];
    const embedRe = /(?:r:embed|r:id)="([^"]+)"/gi;
    let em: RegExpExecArray | null;
    while ((em = embedRe.exec(pXml)) !== null) {
      if (em[1]) rIds.push(em[1]);
    }

    if (text || rIds.length > 0) {
      paras.push({
        text,
        pageNumber: Math.max(1, Math.floor(charAcc / 2200) + 1),
        heading: currentHeading,
        rIds,
      });
    }
  }

  for (let i = 0; i < paras.length; i += 1) {
    const p = paras[i];
    if (p.rIds.length === 0) continue;
    const neighborLines = paras
      .slice(Math.max(0, i - 3), Math.min(paras.length, i + 3))
      .map((x) => x.text)
      .filter(Boolean);
    const { slideTitle, caption } = extractTitleAndCaptionFromLines(
      neighborLines
    );
    const ctx = normalizePdfExtractedText(neighborLines.join("\n"));

    for (const rId of p.rIds) {
      const target = relsMap.get(rId);
      if (!target) continue;
      const mediaPath = resolveZipTarget("word", target);
      if (DECORATIVE_MEDIA_NAME_RE.test(mediaPath)) continue;
      const entry = zip.file(mediaPath);
      if (!entry) continue;
      candidates.push({
        buffer: Buffer.from(await entry.async("uint8array")),
        pageNumber: p.pageNumber,
        slideTitle: p.heading || slideTitle,
        caption,
        contextText: ctx,
      });
    }
  }

  return {
    totalPages: Math.max(1, Math.floor(charAcc / 2200) + 1),
    candidates,
  };
}

/**
 * Pure-Node fallback to map PDF page numbers to image XObject IDs and decode DCTDecode (JPEG)
 * and FlateDecode RGB/Gray 8-bit images using linear O(N) Buffer scanning.
 */
function extractPdfImagesPureNode(
  pdfBuffer: Buffer
): Array<{ buffer: Buffer; pageNumber: number }> {
  const latin = pdfBuffer.toString("latin1");
  const pageEntries: Array<{ index: number; xObjRefs: number[] }> = [];
  const objRegex = /(\d+)\s+\d+\s+obj\b/g;

  interface ObjSpan {
    objNum: number;
    headerEnd: number;
    bodyStart: number;
    endObj: number;
    dictText: string;
  }

  const objSpans = new Map<number, ObjSpan>();
  let m: RegExpExecArray | null;
  while ((m = objRegex.exec(latin)) !== null) {
    const objNum = Number.parseInt(m[1], 10);
    const bodyStart = m.index + m[0].length;
    const endObj = latin.indexOf("endobj", bodyStart);
    if (endObj < 0) continue;
    const streamIdx = latin.indexOf("stream", bodyStart);
    const headerEnd = streamIdx > bodyStart && streamIdx < endObj ? streamIdx : endObj;
    const dictText = latin.slice(bodyStart, Math.min(headerEnd, bodyStart + 4096));
    objSpans.set(objNum, { objNum, headerEnd, bodyStart, endObj, dictText });
    objRegex.lastIndex = endObj + 6;
  }

  // First pass: map page dicts & XObject resource dicts
  const pageObjs: Array<{ objNum: number; dictText: string }> = [];
  for (const span of Array.from(objSpans.values())) {
    if (/\/Type\s*\/Page\b(?!s)/.test(span.dictText)) {
      pageObjs.push({ objNum: span.objNum, dictText: span.dictText });
    }
  }

  const xObjPageMap = new Map<number, number>();
  pageObjs.forEach((po, idx) => {
    const pageNum = idx + 1;
    const xObjRefs: number[] = [];
    // Inline /XObject << /Im1 12 0 R >> or indirect /Resources 10 0 R
    let resourceText = po.dictText;
    const resRefM = /\/Resources\s+(\d+)\s+\d+\s+R/.exec(po.dictText);
    if (resRefM) {
      const resSpan = objSpans.get(Number.parseInt(resRefM[1], 10));
      if (resSpan) resourceText += "\n" + resSpan.dictText;
    }
    const xObjRefM = /\/XObject\s+(\d+)\s+\d+\s+R/.exec(resourceText);
    if (xObjRefM) {
      const xSpan = objSpans.get(Number.parseInt(xObjRefM[1], 10));
      if (xSpan) resourceText += "\n" + xSpan.dictText;
    }
    const refRe = /\/[A-Za-z0-9_+.-]+\s+(\d+)\s+\d+\s+R/g;
    let rm: RegExpExecArray | null;
    while ((rm = refRe.exec(resourceText)) !== null) {
      const targetId = Number.parseInt(rm[1], 10);
      if (!xObjPageMap.has(targetId)) {
        xObjPageMap.set(targetId, pageNum);
      }
      xObjRefs.push(targetId);
    }
    pageEntries.push({ index: pageNum, xObjRefs });
  });

  const out: Array<{ buffer: Buffer; pageNumber: number }> = [];
  let fallbackPageCounter = 1;

  for (const span of Array.from(objSpans.values())) {
    if (!/\/Subtype\s*\/Image\b/.test(span.dictText)) continue;
    const endStream = latin.indexOf("endstream", span.headerEnd);
    if (endStream < 0 || endStream > span.endObj) continue;

    let dataStart = span.headerEnd + 6; // after "stream"
    if (pdfBuffer[dataStart] === 0x0d && pdfBuffer[dataStart + 1] === 0x0a) {
      dataStart += 2;
    } else if (pdfBuffer[dataStart] === 0x0a || pdfBuffer[dataStart] === 0x0d) {
      dataStart += 1;
    }
    let dataEnd = endStream;
    while (
      dataEnd > dataStart &&
      (pdfBuffer[dataEnd - 1] === 0x0a || pdfBuffer[dataEnd - 1] === 0x0d)
    ) {
      dataEnd -= 1;
    }
    if (dataEnd <= dataStart) continue;

    const streamBuf = pdfBuffer.subarray(dataStart, dataEnd);
    const pageNumber = xObjPageMap.get(span.objNum) || fallbackPageCounter;
    if (!xObjPageMap.has(span.objNum) && pageObjs.length > 1) {
      fallbackPageCounter = Math.min(pageObjs.length, fallbackPageCounter + 1);
    }

    if (/\/DCTDecode\b/.test(span.dictText)) {
      const soi = streamBuf.indexOf(Buffer.from([0xff, 0xd8]));
      const eoi = streamBuf.lastIndexOf(Buffer.from([0xff, 0xd9]));
      if (soi >= 0 && eoi > soi) {
        out.push({
          buffer: Buffer.from(streamBuf.subarray(soi, eoi + 2)),
          pageNumber,
        });
      }
      continue;
    }

    if (/\/FlateDecode\b/.test(span.dictText)) {
      const wM = /\/Width\s+(\d+)/.exec(span.dictText);
      const hM = /\/Height\s+(\d+)/.exec(span.dictText);
      const bpcM = /\/BitsPerComponent\s+(\d+)/.exec(span.dictText);
      const w = wM ? Number.parseInt(wM[1], 10) : 0;
      const h = hM ? Number.parseInt(hM[1], 10) : 0;
      const bpc = bpcM ? Number.parseInt(bpcM[1], 10) : 8;
      if (w < 130 || h < 100 || bpc !== 8) continue;

      const isRgb = /\/DeviceRGB\b/.test(span.dictText);
      const isGray = /\/DeviceGray\b/.test(span.dictText);
      if (!isRgb && !isGray) continue;
      const channels: 1 | 3 = isRgb ? 3 : 1;

      try {
        let inflated: Buffer = zlib.inflateSync(streamBuf);
        const predM = /\/Predictor\s+(\d+)/.exec(span.dictText);
        const predictor = predM ? Number.parseInt(predM[1], 10) : 1;
        if (predictor >= 10) {
          const unfiltered = unfilterPngScanlines(inflated, w, h, channels);
          if (!unfiltered) continue;
          inflated = unfiltered;
        }
        if (inflated.length >= w * h * channels) {
          const png = encodeRawRgbOrGrayToPng(w, h, channels, inflated);
          out.push({ buffer: png, pageNumber });
        }
      } catch {
        // Ignore compressed masks with unsupported SMask/Indexed palettes
      }
    }
  }

  return out;
}

async function extractPdfCandidates(
  pdfBuffer: Buffer
): Promise<{ totalPages: number; candidates: RawExtractedCandidate[] }> {
  const extracted = await extractPdfPages(pdfBuffer);
  const pageMap = new Map<number, string>();
  for (const p of extracted.pages) {
    pageMap.set(p.pageNumber, p.text);
  }

  const pageMeta = (pageNum: number) => {
    const raw = pageMap.get(pageNum) || "";
    const lines = raw.split(/\n+/).map((l) => l.trim()).filter(Boolean);
    const { slideTitle, caption } = extractTitleAndCaptionFromLines(lines);
    return {
      slideTitle,
      caption,
      contextText: normalizePdfExtractedText(raw),
    };
  };

  const candidates: RawExtractedCandidate[] = [];
  const tools = await checkOcrToolsAvailable();

  if (tools.hasPdfimages) {
    const workDir = path.join(os.tmpdir(), `ara-pdfimg-${crypto.randomUUID()}`);
    try {
      await fsp.mkdir(workDir, { recursive: true });
      const pdfPath = path.join(workDir, "input.pdf");
      await fsp.writeFile(pdfPath, pdfBuffer);
      const outPrefix = path.join(workDir, "img");

      await execFileAsync("pdfimages", ["-png", "-p", pdfPath, outPrefix], {
        timeout: 120_000,
        maxBuffer: 16 * 1024 * 1024,
      });

      const entries = (await fsp.readdir(workDir))
        .filter((n) => /^img-\d+-\d+\.png$/i.test(n))
        .sort();

      const pagesWithRaster = new Set<number>();
      for (const name of entries) {
        const pm = /^img-(\d+)-\d+\.png$/i.exec(name);
        const pageNum = pm ? Number.parseInt(pm[1], 10) : 1;
        const buf = await fsp.readFile(path.join(workDir, name));
        const dims = parseImageDimensions(buf);
        if (dims && dims.width >= 200 && dims.height >= 150) {
          pagesWithRaster.add(pageNum);
        }
        const meta = pageMeta(pageNum);
        candidates.push({
          buffer: buf,
          pageNumber: pageNum,
          ...meta,
        });
      }

      // Render up to 6 schema-heavy pages that lack raster images using pdftoppm
      if (tools.hasPdftoppm) {
        const schemaPages: number[] = [];
        for (const p of extracted.pages) {
          if (schemaPages.length >= 6) break;
          if (!pagesWithRaster.has(p.pageNumber) && SCHEMA_HINT_RE.test(p.text)) {
            schemaPages.push(p.pageNumber);
          }
        }
        let schemaCursor = 0;
        const schemaWorkers = Math.min(
          Math.max(2, Math.min(4, Math.max(2, (os.cpus()?.length || 2) - 2))),
          Math.max(1, schemaPages.length)
        );
        await Promise.all(
          Array.from({ length: schemaWorkers }, async () => {
            while (schemaCursor < schemaPages.length) {
              const pNum = schemaPages[schemaCursor];
              schemaCursor += 1;
              const prefix = path.join(workDir, `render-${pNum}`);
              await execFileAsync(
                "pdftoppm",
                ["-png", "-r", "150", "-f", String(pNum), "-l", String(pNum), pdfPath, prefix],
                { timeout: 45_000, maxBuffer: 8 * 1024 * 1024 }
              ).catch(() => null);
              const rendered = (await fsp.readdir(workDir)).find((n) =>
                n.startsWith(`render-${pNum}-`) && n.endsWith(".png")
              );
              if (rendered) {
                const buf = await fsp.readFile(path.join(workDir, rendered));
                const dims = parseImageDimensions(buf);
                if (dims && analyzeImageVisualQuality(buf, dims).usable) {
                  candidates.push({
                    buffer: buf,
                    pageNumber: pNum,
                    ...pageMeta(pNum),
                    preferSchemaHint: true,
                  });
                }
              }
            }
          })
        );
      }
    } catch (err) {
      console.warn(
        "[CourseImages] pdfimages fallback to pure-Node:",
        err instanceof Error ? err.message : err
      );
    } finally {
      await fsp.rm(workDir, { recursive: true, force: true }).catch(() => null);
    }
  }

  if (candidates.length === 0) {
    const pureImgs = extractPdfImagesPureNode(pdfBuffer);
    for (const item of pureImgs) {
      candidates.push({
        buffer: item.buffer,
        pageNumber: item.pageNumber,
        ...pageMeta(item.pageNumber),
      });
    }
  }

  return { totalPages: Math.max(1, extracted.pageCount), candidates };
}

function classifyImageHint(c: RawExtractedCandidate): "PHOTO" | "SCHEMA" {
  if (c.preferSchemaHint) return "SCHEMA";
  if (c.overlayBoxes && c.overlayBoxes.length >= 2) return "SCHEMA";
  const combined = `${c.slideTitle} ${c.caption} ${c.contextText.slice(0, 400)}`;
  if (SCHEMA_HINT_RE.test(combined)) return "SCHEMA";
  return "PHOTO";
}

export async function extractCourseImagesFromDocument(
  doc: CourseImageDocInput
): Promise<ExtractedCourseImage[]> {
  if (!doc.localPath) return [];

  let resolvedPath: string;
  let stat: fs.Stats;
  try {
    resolvedPath = resolveDocumentFilePath(doc.localPath);
    stat = await fsp.stat(resolvedPath);
  } catch {
    return [];
  }

  if (stat.size > MAX_EXTRACT_SOURCE_BYTES) return [];

  const cacheDir = getExtractedImagesDir(doc.id);
  const manifestPath = path.join(cacheDir, "manifest.json");
  const sourceMtimeMs = Math.floor(stat.mtimeMs);

  try {
    const rawManifest = await fsp.readFile(manifestPath, "utf8");
    const parsed = JSON.parse(rawManifest) as StoredManifest;
    if (
      parsed.version === MANIFEST_VERSION &&
      parsed.sourceSize === stat.size &&
      parsed.sourceMtimeMs === sourceMtimeMs &&
      Array.isArray(parsed.images)
    ) {
      return parsed.images;
    }
  } catch {
    // Cache miss or stale
  }

  const kind = getFileKind(doc.fileName, doc.mimeType);
  const ext = getFileExtension(doc.fileName);
  let totalPages = 1;
  let rawCandidates: RawExtractedCandidate[] = [];

  try {
    const fileBuf = await fsp.readFile(resolvedPath);
    if (kind === "IMAGE") {
      const cleanTitle = doc.title.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").trim();
      rawCandidates = [
        {
          buffer: fileBuf,
          pageNumber: 1,
          slideTitle: cleanTitle || doc.fileName,
          caption: "",
          contextText: cleanTitle || doc.fileName,
        },
      ];
    } else if (kind === "PPTX") {
      const res = await extractPptxOrOdpCandidates(fileBuf, ext);
      totalPages = res.totalPages;
      rawCandidates = res.candidates;
    } else if (kind === "DOCX") {
      const res = await extractDocxOrOdtCandidates(fileBuf, ext);
      totalPages = res.totalPages;
      rawCandidates = res.candidates;
    } else if (kind === "PDF") {
      const res = await extractPdfCandidates(fileBuf);
      totalPages = res.totalPages;
      rawCandidates = res.candidates;
    }
  } catch (err) {
    console.warn(`[CourseImages] Extraction error on "${doc.fileName}":`, err);
    return [];
  }

  const minBytes = kind === "IMAGE" ? 800 : 3000;
  const minW = kind === "IMAGE" ? 130 : 180;
  const minH = kind === "IMAGE" ? 100 : 130;
  const maxAspect = kind === "IMAGE" ? 5.8 : 3.6;
  const pageSetsBySha = new Map<string, Set<number>>();
  const prepared: Array<{
    candidate: RawExtractedCandidate;
    dims: NonNullable<ReturnType<typeof parseImageDimensions>>;
    sha1: string;
  }> = [];

  const seenShaPage = new Set<string>();

  for (const cand of rawCandidates) {
    if (cand.buffer.byteLength < minBytes) continue;
    const dims = parseImageDimensions(cand.buffer);
    if (!dims) continue;
    if (dims.width < minW || dims.height < minH) continue;
    const ratio = dims.width / dims.height;
    if (ratio > maxAspect || ratio < 1 / maxAspect) continue;

    if (kind !== "IMAGE") {
      if (
        cand.slideTitle &&
        COVER_OR_INSTITUTION_SLIDE_RE.test(cand.slideTitle.trim())
      ) {
        continue;
      }
      if (
        cand.pageNumber === 1 &&
        INSTITUTION_MENTION_RE.test(`${cand.slideTitle} ${cand.contextText}`) &&
        cand.contextText.length < 320
      ) {
        continue;
      }
      const quality = analyzeImageVisualQuality(cand.buffer, dims);
      if (!quality.usable) continue;
    }

    const sha1 = crypto.createHash("sha1").update(cand.buffer).digest("hex");
    const pageKey = `${sha1}:${cand.pageNumber}`;
    if (seenShaPage.has(pageKey)) continue;
    seenShaPage.add(pageKey);

    const pages = pageSetsBySha.get(sha1) || new Set<number>();
    pages.add(cand.pageNumber);
    pageSetsBySha.set(sha1, pages);

    prepared.push({ candidate: cand, dims, sha1 });
  }

  // Filter out repeated slide master logos / header banners
  const filtered = prepared.filter((item) => {
    const pageCount = pageSetsBySha.get(item.sha1)?.size || 0;
    if (totalPages >= 4 && pageCount >= 3) return false;
    if (
      totalPages >= 2 &&
      pageCount >= 2 &&
      Math.min(item.dims.width, item.dims.height) <= 450
    ) {
      return false;
    }
    return true;
  });

  const capped = filtered.slice(0, MAX_IMAGES_PER_DOC);
  await fsp.mkdir(cacheDir, { recursive: true });

  const images: ExtractedCourseImage[] = [];
  for (let idx = 0; idx < capped.length; idx += 1) {
    const item = capped[idx];
    const imageFileName = `img-${String(item.candidate.pageNumber).padStart(3, "0")}-${String(
      idx + 1
    ).padStart(2, "0")}.${item.dims.ext}`;
    const outPath = path.join(cacheDir, imageFileName);
    await fsp.writeFile(outPath, item.candidate.buffer);

    images.push({
      id: `${doc.id}-img-${idx + 1}`,
      documentId: doc.id,
      documentTitle: doc.title,
      fileName: doc.fileName,
      ueId: doc.ueId,
      ueCode: doc.ueCode,
      ueTitle: doc.ueTitle,
      chapterTitle: doc.chapterTitle,
      pageNumber: item.candidate.pageNumber,
      imageFileName,
      imageUrl: `/api/documents/${doc.id}/images/${imageFileName}`,
      mimeType: item.dims.mimeType,
      width: item.dims.width,
      height: item.dims.height,
      byteSize: item.candidate.buffer.byteLength,
      slideTitle: item.candidate.slideTitle,
      caption: item.candidate.caption,
      contextText: item.candidate.contextText.slice(0, 1200),
      kindHint: classifyImageHint(item.candidate),
      overlayBoxes: item.candidate.overlayBoxes,
    });
  }

  const manifest: StoredManifest = {
    version: MANIFEST_VERSION,
    sourceSize: stat.size,
    sourceMtimeMs,
    images,
  };
  await fsp.writeFile(manifestPath, JSON.stringify(manifest), "utf8").catch(() => null);

  return images;
}

export async function extractCourseImagesForDocuments(
  docs: CourseImageDocInput[]
): Promise<ExtractedCourseImage[]> {
  const all: ExtractedCourseImage[] = [];
  for (const doc of docs) {
    const imgs = await extractCourseImagesFromDocument(doc);
    all.push(...imgs);
  }
  return all;
}

export async function saveClientRenderedPageImage(
  doc: CourseImageDocInput,
  input: {
    pageNumber: number;
    base64: string;
    contextText?: string;
    overlayBoxes?: OverlayTextBox[];
  }
): Promise<ExtractedCourseImage | null> {
  const b64Match = /^data:(image\/[a-zA-Z+]+);base64,(.+)$/.exec(input.base64);
  const rawB64 = b64Match ? b64Match[2] : input.base64;
  const buf = Buffer.from(rawB64, "base64");
  const dims = parseImageDimensions(buf);
  if (!dims || dims.width < 180 || dims.height < 130) return null;
  if (!analyzeImageVisualQuality(buf, dims).usable) return null;

  const cacheDir = getExtractedImagesDir(doc.id);
  await fsp.mkdir(cacheDir, { recursive: true });
  const imageFileName = `page-${String(input.pageNumber).padStart(3, "0")}.${dims.ext}`;
  const outPath = path.join(cacheDir, imageFileName);
  await fsp.writeFile(outPath, buf);

  const lines = (input.contextText || "")
    .split(/\n+/)
    .map((l) => l.trim())
    .filter(Boolean);
  const { slideTitle, caption } = extractTitleAndCaptionFromLines(lines);

  return {
    id: `${doc.id}-page-${input.pageNumber}`,
    documentId: doc.id,
    documentTitle: doc.title,
    fileName: doc.fileName,
    ueId: doc.ueId,
    ueCode: doc.ueCode,
    ueTitle: doc.ueTitle,
    chapterTitle: doc.chapterTitle,
    pageNumber: input.pageNumber,
    imageFileName,
    imageUrl: `/api/documents/${doc.id}/images/${imageFileName}`,
    mimeType: dims.mimeType,
    width: dims.width,
    height: dims.height,
    byteSize: buf.byteLength,
    slideTitle: slideTitle || `${doc.title} (p.${input.pageNumber})`,
    caption,
    contextText: (input.contextText || "").slice(0, 1200),
    kindHint:
      (input.overlayBoxes && input.overlayBoxes.length >= 2) ||
      SCHEMA_HINT_RE.test(input.contextText || "")
        ? "SCHEMA"
        : "PHOTO",
    overlayBoxes: input.overlayBoxes,
  };
}
