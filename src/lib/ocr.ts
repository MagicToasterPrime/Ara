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

    const cores = Math.max(1, os.cpus()?.length || 2);
    const renderWorkers =
      safeMaxPages > 12 ? Math.min(4, Math.max(1, cores - 1)) : 1;

    const pageEntries: Array<{ pageNumber: number; file: string }> = [];
    if (renderWorkers <= 1) {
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
      for (const name of entries) {
        const m = /^page-(\d+)\.png$/i.exec(name);
        if (m) {
          pageEntries.push({
            pageNumber: Number.parseInt(m[1], 10) || 1,
            file: name,
          });
        }
      }
    } else {
      const span = Math.ceil(safeMaxPages / renderWorkers);
      const ranges: Array<{ idx: number; start: number; end: number }> = [];
      for (let c = 0; c < renderWorkers; c += 1) {
        const start = c * span + 1;
        if (start > safeMaxPages) break;
        const end = Math.min(safeMaxPages, start + span - 1);
        ranges.push({ idx: c, start, end });
      }
      await Promise.all(
        ranges.map((r) =>
          execFileAsync(
            "pdftoppm",
            [
              "-png",
              "-gray",
              "-r",
              "180",
              "-f",
              String(r.start),
              "-l",
              String(r.end),
              pdfPath,
              path.join(workDir, `p${r.start}`),
            ],
            { timeout: 240_000, maxBuffer: 16 * 1024 * 1024 }
          )
        )
      );
      const entries = await fsp.readdir(workDir);
      for (const r of ranges) {
        const chunkFiles = entries
          .filter((name) => new RegExp(`^p${r.start}-\\d+\\.png$`, "i").test(name))
          .sort((a, b) => {
            const na = Number.parseInt(a.split("-").pop() || "0", 10) || 0;
            const nb = Number.parseInt(b.split("-").pop() || "0", 10) || 0;
            return na - nb;
          });
        for (let localIdx = 0; localIdx < chunkFiles.length; localIdx += 1) {
          const suffixNum =
            Number.parseInt(chunkFiles[localIdx].split("-").pop() || "0", 10) || 0;
          const resolvedPageNum =
            suffixNum >= r.start && suffixNum <= r.end
              ? suffixNum
              : r.start + localIdx;
          pageEntries.push({
            pageNumber: resolvedPageNum,
            file: chunkFiles[localIdx],
          });
        }
      }
    }

    pageEntries.sort((a, b) => a.pageNumber - b.pageNumber);

    const pageResults: Array<OcrExtractedPage | null> = new Array(
      pageEntries.length
    ).fill(null);

    let cursor = 0;
    const workerCount = Math.min(
      Math.max(2, Math.min(6, Math.max(2, cores - 1))),
      Math.max(1, pageEntries.length)
    );
    const tesseractEnv = { ...process.env, OMP_THREAD_LIMIT: "1" };

    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < pageEntries.length) {
          const i = cursor;
          cursor += 1;
          const { file, pageNumber } = pageEntries[i];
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
                  {
                    timeout: 60_000,
                    maxBuffer: 8 * 1024 * 1024,
                    env: tesseractEnv,
                  }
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
