import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface OcrToolsStatus {
  available: boolean;
  hasPdftoppm: boolean;
  hasPdfimages: boolean;
  hasTesseract: boolean;
}

export interface OcrExtractedPage {
  pageNumber: number;
  text: string;
  imageCount: number;
  rawTextLength: number;
}

const globalForOcr = globalThis as typeof globalThis & {
  __araOcrToolsCache?: { status: OcrToolsStatus; checkedAt: number };
};

async function commandExists(bin: string, args: string[]): Promise<boolean> {
  try {
    await execFileAsync(bin, args, { timeout: 5000 });
    return true;
  } catch (err) {
    // Some CLI tools (e.g. pdftoppm -v / pdfimages -v on some builds) write version info to stderr and exit non-zero
    if (err && typeof err === "object") {
      const code = "code" in err ? (err as { code?: unknown }).code : undefined;
      if (code === "ENOENT") return false;
      const stdout =
        "stdout" in err ? String((err as { stdout?: unknown }).stdout || "") : "";
      const stderr =
        "stderr" in err ? String((err as { stderr?: unknown }).stderr || "") : "";
      if (stdout.trim().length > 0 || stderr.trim().length > 0) {
        return true;
      }
    }
    return false;
  }
}

export async function checkOcrToolsAvailable(): Promise<OcrToolsStatus> {
  const cached = globalForOcr.__araOcrToolsCache;
  if (cached && Date.now() - cached.checkedAt < 60_000) {
    return cached.status;
  }

  const [hasPdftoppm, hasPdfimages, hasTesseract] = await Promise.all([
    commandExists("pdftoppm", ["-v"]),
    commandExists("pdfimages", ["-v"]),
    commandExists("tesseract", ["--version"]),
  ]);

  const status: OcrToolsStatus = {
    available: hasPdftoppm && hasTesseract,
    hasPdftoppm,
    hasPdfimages,
    hasTesseract,
  };
  globalForOcr.__araOcrToolsCache = { status, checkedAt: Date.now() };
  return status;
}

function basicNormalizeText(raw: string): string {
  return raw
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/[ \t]*\n[ \t]*/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function countAlnumChars(text: string): number {
  const m = text.match(/[a-zA-ZÀ-ÿ0-9]/g);
  return m ? m.length : 0;
}

/**
 * Fallback OCR pipeline (`pdftoppm` -> grayscale PNG 180dpi -> `tesseract` CLI or WASM) for scanned PDFs.
 * Runs page OCR with bounded concurrency (3 workers) and always cleans up its temp folder.
 */
async function recognizeImageWithWasmFallback(imgPath: string): Promise<string> {
  try {
    const imgBuf = await fsp.readFile(imgPath);
    const { createWorker, PSM } = await import("tesseract.js");
    const worker = await createWorker(["fra", "eng"]).catch(() =>
      createWorker("eng")
    );
    try {
      await worker.setParameters({
        tessedit_pageseg_mode: PSM.AUTO,
      });
      const res = await worker.recognize(imgBuf);
      return res?.data?.text || "";
    } finally {
      await worker.terminate().catch(() => null);
    }
  } catch {
    return "";
  }
}

export async function extractPdfTextViaOcr(
  buffer: Buffer,
  maxPages = 120,
  normalizeFn: (raw: string) => string = basicNormalizeText
): Promise<{
  used: boolean;
  pages: OcrExtractedPage[];
  totalTextChars: number;
}> {
  const tools = await checkOcrToolsAvailable();
  if (!tools.hasPdftoppm) {
    return { used: false, pages: [], totalTextChars: 0 };
  }

  const safeMaxPages = Math.max(1, Math.min(150, maxPages || 120));
  const workDir = path.join(os.tmpdir(), `ara-ocr-${crypto.randomUUID()}`);

  try {
    await fsp.mkdir(workDir, { recursive: true });
    const pdfPath = path.join(workDir, "input.pdf");
    await fsp.writeFile(pdfPath, buffer);

    await execFileAsync(
      "pdftoppm",
      [
        "-png",
        "-gray",
        "-r",
        "180",
        "-f",
        "1",
        "-l",
        String(safeMaxPages),
        pdfPath,
        path.join(workDir, "page"),
      ],
      { timeout: 240_000, maxBuffer: 16 * 1024 * 1024 }
    );

    const entries = await fsp.readdir(workDir);
    const pngFiles = entries
      .filter((name) => /^page-\d+\.png$/i.test(name))
      .sort((a, b) => {
        const na = Number.parseInt(a.replace(/\D+/g, ""), 10) || 0;
        const nb = Number.parseInt(b.replace(/\D+/g, ""), 10) || 0;
        return na - nb;
      });

    const pageResults: Array<OcrExtractedPage | null> = new Array(
      pngFiles.length
    ).fill(null);

    let cursor = 0;
    const workerCount = Math.min(3, pngFiles.length);

    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < pngFiles.length) {
          const i = cursor;
          cursor += 1;
          const file = pngFiles[i];
          const pageNumMatch = file.match(/(\d+)/);
          const pageNumber = pageNumMatch
            ? Number.parseInt(pageNumMatch[1], 10)
            : i + 1;
          const imgPath = path.join(workDir, file);

          let ocrRaw = "";
          if (tools.hasTesseract) {
            for (const attempt of [
              { lang: "fra+eng", psm: "3" },
              { lang: "fra+eng", psm: "6" },
              { lang: "eng", psm: "3" },
            ]) {
              try {
                const res = await execFileAsync(
                  "tesseract",
                  [imgPath, "stdout", "-l", attempt.lang, "--psm", attempt.psm],
                  { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 }
                );
                if (countAlnumChars(res.stdout || "") >= 12) {
                  ocrRaw = res.stdout || "";
                  break;
                }
                if (!ocrRaw && res.stdout) ocrRaw = res.stdout;
              } catch {
                // Try next mode
              }
            }
          }

          if (!ocrRaw.trim()) {
            ocrRaw = await recognizeImageWithWasmFallback(imgPath);
          }

          const cleaned = normalizeFn(ocrRaw);
          const charLen = countAlnumChars(cleaned);
          if (charLen > 0) {
            pageResults[i] = {
              pageNumber,
              text: cleaned,
              imageCount: 1,
              rawTextLength: charLen,
            };
          }
        }
      })
    );

    const pages = pageResults.filter(
      (p): p is OcrExtractedPage => p !== null
    );
    const totalTextChars = pages.reduce((sum, p) => sum + p.rawTextLength, 0);

    return {
      used: true,
      pages,
      totalTextChars,
    };
  } catch (err) {
    console.warn(
      "[OCR] Erreur lors de la conversion/OCR du PDF:",
      err instanceof Error ? err.message : err
    );
    return { used: false, pages: [], totalTextChars: 0 };
  } finally {
    await fsp.rm(workDir, { recursive: true, force: true }).catch(() => null);
  }
}
