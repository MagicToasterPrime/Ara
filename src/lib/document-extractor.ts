import fsp from "node:fs/promises";
import JSZip from "jszip";
import mammoth from "mammoth";
import {
  getFileExtension,
  getFileKind,
  isTextExtractableFile,
  type FileKind,
} from "@/lib/file-types";
import {
  extractPdfPages,
  getMeaningfulTextLength,
  hasUsableExtractedText,
  normalizePdfExtractedText,
  type ExtractedPdfPage,
} from "@/lib/pdf";

const MAX_TEXT_EXTRACT_BYTES = 150 * 1024 * 1024; // 150 Mo

export interface DocumentExtractionResult {
  kind: FileKind;
  isTextExtractable: boolean;
  pageCount: number;
  pages: ExtractedPdfPage[];
  hasExtractableText: boolean;
  needsOcr?: boolean;
  fatalError?: string;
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

function splitTextIntoVirtualPages(
  rawText: string,
  targetChars = 2200
): ExtractedPdfPage[] {
  const normalized = normalizePdfExtractedText(rawText);
  if (!normalized) return [];

  const paragraphs = normalized.split(/\n+/);
  const pages: ExtractedPdfPage[] = [];
  let current = "";

  for (const para of paragraphs) {
    const clean = para.trim();
    if (!clean) continue;
    if (current && current.length + clean.length + 1 > targetChars) {
      pages.push({
        pageNumber: pages.length + 1,
        text: current,
        rawTextLength: getMeaningfulTextLength(current),
      });
      current = clean;
    } else {
      current = current ? `${current}\n${clean}` : clean;
    }
  }

  if (current) {
    pages.push({
      pageNumber: pages.length + 1,
      text: current,
      rawTextLength: getMeaningfulTextLength(current),
    });
  }

  return pages;
}

function extractXmlParagraphText(
  xml: string,
  paragraphTagRegex: RegExp,
  textRunRegex: RegExp
): string {
  const lines: string[] = [];
  let pMatch: RegExpExecArray | null;
  while ((pMatch = paragraphTagRegex.exec(xml)) !== null) {
    const pBody = pMatch[0];
    const parts: string[] = [];
    let tMatch: RegExpExecArray | null;
    textRunRegex.lastIndex = 0;
    while ((tMatch = textRunRegex.exec(pBody)) !== null) {
      if (tMatch[1]) parts.push(decodeXmlEntities(tMatch[1]));
    }
    const line = parts.join("").replace(/\s+/g, " ").trim();
    if (line) lines.push(line);
  }
  return lines.join("\n");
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

async function extractPptxOrOdp(
  buffer: Buffer,
  ext: string
): Promise<{ pageCount: number; pages: ExtractedPdfPage[] }> {
  const zip = await JSZip.loadAsync(buffer);

  if (ext === "odp") {
    const contentFile = zip.file("content.xml");
    if (!contentFile) return { pageCount: 1, pages: [] };
    const xml = await contentFile.async("string");
    const pageChunks = xml.split(/<draw:page\b[^>]*>/i).slice(1);
    const pages: ExtractedPdfPage[] = [];
    for (let i = 0; i < pageChunks.length; i += 1) {
      const slideXml = pageChunks[i].split(/<\/draw:page>/i)[0] || "";
      const text = normalizePdfExtractedText(
        extractXmlParagraphText(
          slideXml,
          /<text:p\b[^>]*>[\s\S]*?<\/text:p>/gi,
          /<text:s[^>]*\/>|>([^<]+)</gi
        )
      );
      if (text) {
        pages.push({
          pageNumber: i + 1,
          text,
          rawTextLength: getMeaningfulTextLength(text),
        });
      }
    }
    return { pageCount: Math.max(1, pageChunks.length), pages };
  }

  // PPTX / PPSX: resolve exact slide order via presentation.xml + presentation.xml.rels
  let slidePaths: string[] = [];
  const presXmlFile = zip.file("ppt/presentation.xml");
  const presRelsFile = zip.file("ppt/_rels/presentation.xml.rels");

  if (presXmlFile && presRelsFile) {
    const [presXml, presRelsXml] = await Promise.all([
      presXmlFile.async("string"),
      presRelsFile.async("string"),
    ]);
    const relsMap = parseRelsMap(presRelsXml);
    const sldIdRe = /<p:sldId\b[^>]*r:id="([^"]+)"[^>]*\/?>/gi;
    let m: RegExpExecArray | null;
    while ((m = sldIdRe.exec(presXml)) !== null) {
      const target = relsMap.get(m[1]);
      if (target) {
        slidePaths.push(resolveZipTarget("ppt", target));
      }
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

  const pages: ExtractedPdfPage[] = [];

  for (let i = 0; i < slidePaths.length; i += 1) {
    const slidePath = slidePaths[i];
    const slideFile = zip.file(slidePath);
    if (!slideFile) continue;

    const slideXml = await slideFile.async("string");
    let slideText = extractXmlParagraphText(
      slideXml,
      /<a:p\b[^>]*>[\s\S]*?<\/a:p>/gi,
      /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/gi
    );

    // Optional speaker notes
    const baseName = slidePath.split("/").pop() || "";
    const relsPath = `ppt/slides/_rels/${baseName}.rels`;
    const slideRelsFile = zip.file(relsPath);
    if (slideRelsFile) {
      const slideRelsXml = await slideRelsFile.async("string");
      const rels = parseRelsMap(slideRelsXml);
      for (const target of Array.from(rels.values())) {
        if (target.includes("notesSlide")) {
          const notesPath = resolveZipTarget("ppt/slides", target);
          const notesFile = zip.file(notesPath);
          if (notesFile) {
            const notesXml = await notesFile.async("string");
            const notesText = extractXmlParagraphText(
              notesXml,
              /<a:p\b[^>]*>[\s\S]*?<\/a:p>/gi,
              /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/gi
            );
            if (notesText) {
              slideText = slideText
                ? `${slideText}\n[Notes] ${notesText}`
                : notesText;
            }
          }
        }
      }
    }

    const cleaned = normalizePdfExtractedText(slideText);
    if (cleaned) {
      pages.push({
        pageNumber: i + 1,
        text: cleaned,
        rawTextLength: getMeaningfulTextLength(cleaned),
      });
    }
  }

  return {
    pageCount: Math.max(1, slidePaths.length),
    pages,
  };
}

async function extractDocxOrOdt(
  buffer: Buffer,
  ext: string
): Promise<{ pageCount: number; pages: ExtractedPdfPage[] }> {
  if (ext === "odt") {
    const zip = await JSZip.loadAsync(buffer);
    const contentFile = zip.file("content.xml");
    if (!contentFile) return { pageCount: 1, pages: [] };
    const xml = await contentFile.async("string");
    const lines: string[] = [];
    const blockRe = /<(?:text:h|text:p)\b[^>]*>([\s\S]*?)<\/(?:text:h|text:p)>/gi;
    let m: RegExpExecArray | null;
    while ((m = blockRe.exec(xml)) !== null) {
      const stripped = decodeXmlEntities(m[1].replace(/<[^>]+>/g, " "))
        .replace(/\s+/g, " ")
        .trim();
      if (stripped) lines.push(stripped);
    }
    const pages = splitTextIntoVirtualPages(lines.join("\n"));
    return { pageCount: Math.max(1, pages.length), pages };
  }

  const res = await mammoth.extractRawText({ buffer });
  const pages = splitTextIntoVirtualPages(res.value || "");
  return { pageCount: Math.max(1, pages.length), pages };
}

function colLettersToIndex(letters: string): number {
  let idx = 0;
  for (let i = 0; i < letters.length; i += 1) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return Math.max(0, idx - 1);
}

async function extractSpreadsheet(
  buffer: Buffer,
  ext: string
): Promise<{ pageCount: number; pages: ExtractedPdfPage[] }> {
  if (ext === "csv" || ext === "tsv") {
    const slice = buffer.subarray(0, Math.min(buffer.byteLength, 256 * 1024));
    const text = slice.toString("utf8");
    const lines = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const pages: ExtractedPdfPage[] = [];
    for (let i = 0; i < lines.length; i += 60) {
      const chunk = normalizePdfExtractedText(lines.slice(i, i + 60).join("\n"));
      if (chunk) {
        pages.push({
          pageNumber: pages.length + 1,
          text: chunk,
          rawTextLength: getMeaningfulTextLength(chunk),
        });
      }
    }
    return { pageCount: Math.max(1, pages.length), pages };
  }

  const zip = await JSZip.loadAsync(buffer);
  if (ext === "ods") {
    const contentFile = zip.file("content.xml");
    if (!contentFile) return { pageCount: 1, pages: [] };
    const xml = await contentFile.async("string");
    const tables = xml.split(/<table:table\b[^>]*>/i).slice(1);
    const pages: ExtractedPdfPage[] = [];
    for (let i = 0; i < tables.length; i += 1) {
      const tableBody = tables[i].split(/<\/table:table>/i)[0] || "";
      const rowLines: string[] = [];
      const rowRe = /<table:table-row\b[^>]*>([\s\S]*?)<\/table:table-row>/gi;
      let rm: RegExpExecArray | null;
      while ((rm = rowRe.exec(tableBody)) !== null && rowLines.length < 400) {
        const cells: string[] = [];
        const cellRe = /<table:table-cell\b[^>]*>([\s\S]*?)<\/table:table-cell>/gi;
        let cm: RegExpExecArray | null;
        while ((cm = cellRe.exec(rm[1])) !== null) {
          const val = decodeXmlEntities(cm[1].replace(/<[^>]+>/g, " "))
            .replace(/\s+/g, " ")
            .trim();
          if (val) cells.push(val);
        }
        if (cells.length > 0) rowLines.push(cells.join(" | "));
      }
      const txt = normalizePdfExtractedText(rowLines.join("\n"));
      if (txt) {
        pages.push({
          pageNumber: i + 1,
          text: txt,
          rawTextLength: getMeaningfulTextLength(txt),
        });
      }
    }
    return { pageCount: Math.max(1, tables.length), pages };
  }

  // XLSX: sharedStrings + workbook + worksheets
  const sharedStrings: string[] = [];
  const ssFile = zip.file("xl/sharedStrings.xml");
  if (ssFile) {
    const ssXml = await ssFile.async("string");
    const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/gi;
    let m: RegExpExecArray | null;
    while ((m = siRe.exec(ssXml)) !== null) {
      const tParts: string[] = [];
      const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/gi;
      let tm: RegExpExecArray | null;
      while ((tm = tRe.exec(m[1])) !== null) {
        tParts.push(decodeXmlEntities(tm[1]));
      }
      sharedStrings.push(tParts.join(""));
    }
  }

  const sheetNames: string[] = [];
  const wbFile = zip.file("xl/workbook.xml");
  if (wbFile) {
    const wbXml = await wbFile.async("string");
    const sheetRe = /<sheet\b[^>]*name="([^"]+)"[^>]*\/?>/gi;
    let m: RegExpExecArray | null;
    while ((m = sheetRe.exec(wbXml)) !== null) {
      sheetNames.push(decodeXmlEntities(m[1]));
    }
  }

  const sheetFiles = Object.keys(zip.files)
    .filter((f) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(f))
    .sort((a, b) => {
      const na = Number.parseInt(/sheet(\d+)\.xml/i.exec(a)?.[1] || "0", 10);
      const nb = Number.parseInt(/sheet(\d+)\.xml/i.exec(b)?.[1] || "0", 10);
      return na - nb;
    });

  const pages: ExtractedPdfPage[] = [];
  for (let i = 0; i < sheetFiles.length; i += 1) {
    const file = zip.file(sheetFiles[i]);
    if (!file) continue;
    const xml = await file.async("string");
    const title = sheetNames[i] || `Feuille ${i + 1}`;
    const rowsText: string[] = [];

    const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/gi;
    let rm: RegExpExecArray | null;
    while ((rm = rowRe.exec(xml)) !== null && rowsText.length < 400) {
      const rowCells: string[] = [];
      const cellRe = /<c\b([^>]*)>([\s\S]*?)<\/c>/gi;
      let cm: RegExpExecArray | null;
      while ((cm = cellRe.exec(rm[1])) !== null) {
        const attrs = cm[1];
        const body = cm[2];
        const refM = /\br="([A-Z]+)\d+"/i.exec(attrs);
        const typeM = /\bt="([^"]+)"/i.exec(attrs);
        const cellType = typeM?.[1] || "";

        let val = "";
        if (cellType === "inlineStr") {
          const tParts: string[] = [];
          const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/gi;
          let tm: RegExpExecArray | null;
          while ((tm = tRe.exec(body)) !== null) {
            tParts.push(decodeXmlEntities(tm[1]));
          }
          val = tParts.join("");
        } else {
          const vMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/i.exec(body);
          if (vMatch?.[1]) {
            if (cellType === "s") {
              const idx = Number.parseInt(vMatch[1], 10);
              val = sharedStrings[idx] ?? "";
            } else {
              val = decodeXmlEntities(vMatch[1]);
            }
          }
        }

        const cleanVal = val.replace(/\s+/g, " ").trim();
        if (cleanVal) {
          if (refM?.[1]) {
            const colIdx = colLettersToIndex(refM[1]);
            rowCells[colIdx] = cleanVal;
          } else {
            rowCells.push(cleanVal);
          }
        }
      }

      const compact = rowCells.filter((c) => c !== undefined && c !== "");
      if (compact.length > 0) {
        rowsText.push(compact.join(" | "));
      }
    }

    const joined = normalizePdfExtractedText(
      `### Feuille : ${title}\n${rowsText.join("\n")}`
    );
    if (joined) {
      pages.push({
        pageNumber: i + 1,
        text: joined,
        rawTextLength: getMeaningfulTextLength(joined),
      });
    }
  }

  return { pageCount: Math.max(1, sheetFiles.length), pages };
}

function stripRtfBasic(raw: string): string {
  return raw
    .replace(/\\par\b|\\line\b/gi, "\n")
    .replace(/\\'([0-9a-fA-F]{2})/g, (_m, hex) =>
      String.fromCharCode(Number.parseInt(hex, 16))
    )
    .replace(/\{\\[^{}]+\}/g, " ")
    .replace(/\\[a-z]+-?\d* ?/gi, "")
    .replace(/[{}]/g, "");
}

export async function extractDocumentContentFromDisk(
  filePath: string,
  fileName: string,
  mimeType?: string,
  options?: { skipOcr?: boolean }
): Promise<DocumentExtractionResult> {
  const kind = getFileKind(fileName, mimeType);
  const textExtractable = isTextExtractableFile(fileName, mimeType);

  if (!textExtractable) {
    return {
      kind,
      isTextExtractable: false,
      pageCount: 1,
      pages: [],
      hasExtractableText: false,
    };
  }

  try {
    const stat = await fsp.stat(filePath);
    if (stat.size > MAX_TEXT_EXTRACT_BYTES) {
      return {
        kind,
        isTextExtractable: false,
        pageCount: 1,
        pages: [],
        hasExtractableText: false,
      };
    }

    const buffer = await fsp.readFile(filePath);
    const ext = getFileExtension(fileName);

    if (kind === "PDF") {
      const head = buffer.subarray(0, Math.min(1024, buffer.byteLength));
      if (!head.includes(Buffer.from("%PDF-"))) {
        return {
          kind,
          isTextExtractable: true,
          pageCount: 0,
          pages: [],
          hasExtractableText: false,
          fatalError: "PDF invalide ou corrompu.",
        };
      }
      const extracted = await extractPdfPages(buffer, {
        skipOcr: options?.skipOcr,
      });
      if (extracted.parseError) {
        return {
          kind,
          isTextExtractable: true,
          pageCount: 0,
          pages: [],
          hasExtractableText: false,
          fatalError: "PDF corrompu ou chiffré.",
        };
      }
      return {
        kind,
        isTextExtractable: true,
        pageCount: Math.max(1, extracted.pageCount),
        pages: extracted.pages,
        hasExtractableText:
          extracted.hasExtractableText &&
          hasUsableExtractedText(extracted.pages),
        needsOcr: Boolean(extracted.needsOcr),
      };
    }

    if (kind === "PPTX") {
      const res = await extractPptxOrOdp(buffer, ext);
      return {
        kind,
        isTextExtractable: true,
        pageCount: res.pageCount,
        pages: res.pages,
        hasExtractableText: hasUsableExtractedText(res.pages),
      };
    }

    if (kind === "DOCX") {
      const res = await extractDocxOrOdt(buffer, ext);
      return {
        kind,
        isTextExtractable: true,
        pageCount: res.pageCount,
        pages: res.pages,
        hasExtractableText: hasUsableExtractedText(res.pages),
      };
    }

    if (kind === "SPREADSHEET") {
      const res = await extractSpreadsheet(buffer, ext);
      return {
        kind,
        isTextExtractable: true,
        pageCount: res.pageCount,
        pages: res.pages,
        hasExtractableText: hasUsableExtractedText(res.pages),
      };
    }

    // TEXT (.md, .txt, .json, .rtf)
    const slice = buffer.subarray(0, Math.min(buffer.byteLength, 512 * 1024));
    let rawText = slice.toString("utf8");
    if (ext === "rtf") {
      rawText = stripRtfBasic(rawText);
    }
    const pages = splitTextIntoVirtualPages(rawText);
    return {
      kind,
      isTextExtractable: true,
      pageCount: Math.max(1, pages.length),
      pages,
      hasExtractableText: hasUsableExtractedText(pages),
    };
  } catch (err) {
    console.warn(`[Extractor] Extraction warning for ${fileName}:`, err);
    return {
      kind,
      isTextExtractable: textExtractable,
      pageCount: 1,
      pages: [],
      hasExtractableText: false,
    };
  }
}
