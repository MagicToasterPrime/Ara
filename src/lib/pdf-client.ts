export interface PdfTextBoxItem {
  text: string;
  xPercent: number;
  yPercent: number;
  wPercent: number;
  hPercent: number;
  fontSize?: number;
}

export interface IllustratedPdfPageCapture {
  documentId: string;
  documentTitle: string;
  pageNumber: number;
  base64: string;
  pdfTextBoxes: PdfTextBoxItem[];
}

export async function renderPdfPageToDataUrl(
  documentId: string,
  pageNumber = 1,
  maxWidth = 1000
): Promise<string | null> {
  if (typeof window === "undefined") return null;

  try {
    const pdfjsLib = await import("pdfjs-dist");
    pdfjsLib.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.js";

    const loadingTask = pdfjsLib.getDocument({
      url: `/api/files/${documentId}`,
      withCredentials: true,
    });
    const doc = await loadingTask.promise;
    const clampedPage = Math.max(1, Math.min(pageNumber, doc.numPages));
    const page = await doc.getPage(clampedPage);

    const baseViewport = page.getViewport({ scale: 1 });
    const scale = Math.min(2, maxWidth / baseViewport.width);
    const viewport = page.getViewport({ scale });

    const canvas = document.createElement("canvas");
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      await doc.destroy();
      return null;
    }

    await page.render({ canvasContext: ctx, viewport }).promise;
    const dataUrl = canvas.toDataURL("image/jpeg", 0.85);
    await doc.destroy();
    return dataUrl;
  } catch (err) {
    console.warn("[pdf-client] Page capture warning:", err);
    return null;
  }
}

export async function extractPdfPageTextBoxes(
  documentId: string,
  pageNumber = 1
): Promise<PdfTextBoxItem[]> {
  if (typeof window === "undefined") return [];

  try {
    const pdfjsLib = await import("pdfjs-dist");
    pdfjsLib.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.js";

    const loadingTask = pdfjsLib.getDocument({
      url: `/api/files/${documentId}`,
      withCredentials: true,
    });
    const doc = await loadingTask.promise;
    const clampedPage = Math.max(1, Math.min(pageNumber, doc.numPages));
    const page = await doc.getPage(clampedPage);
    const viewport = page.getViewport({ scale: 1 });
    const textContent = await page.getTextContent();

    const boxes: PdfTextBoxItem[] = [];
    for (const item of textContent.items) {
      if (!("str" in item) || !item.str.trim()) continue;
      const tx = pdfjsLib.Util.transform(viewport.transform, item.transform);
      const fontSize =
        Math.hypot(item.transform[0] || 0, item.transform[1] || 0) ||
        Math.abs(item.height || 10);
      const h = Math.max(8, Math.abs(item.height || fontSize) * 1.15);
      const w = Math.max(10, item.width || fontSize * item.str.length * 0.5);
      const x = tx[4];
      const y = tx[5] - h * 0.85;

      boxes.push({
        text: item.str.trim(),
        xPercent: Number(
          Math.max(0, Math.min(100, (x / viewport.width) * 100)).toFixed(2)
        ),
        yPercent: Number(
          Math.max(0, Math.min(100, (y / viewport.height) * 100)).toFixed(2)
        ),
        wPercent: Number(
          Math.max(0.5, Math.min(100, (w / viewport.width) * 100)).toFixed(2)
        ),
        hPercent: Number(
          Math.max(0.5, Math.min(100, (h / viewport.height) * 100)).toFixed(2)
        ),
        fontSize: Number(fontSize.toFixed(1)),
      });
    }

    await doc.destroy();
    return boxes;
  } catch (err) {
    console.warn("[pdf-client] Text boxes extraction warning:", err);
    return [];
  }
}

export async function extractIllustratedPdfPagesForAi(
  documentId: string,
  documentTitle: string,
  maxPages = 6
): Promise<IllustratedPdfPageCapture[]> {
  if (typeof window === "undefined") return [];

  try {
    const pdfjsLib = await import("pdfjs-dist");
    pdfjsLib.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.js";

    const loadingTask = pdfjsLib.getDocument({
      url: `/api/files/${documentId}`,
      withCredentials: true,
    });
    const doc = await loadingTask.promise;
    const totalPages = doc.numPages;

    const scored: Array<{ pageNumber: number; score: number }> = [];
    const scanCap = Math.min(totalPages, 35);

    for (let p = 1; p <= scanCap; p += 1) {
      const page = await doc.getPage(p);
      const tc = await page.getTextContent();
      const runs = tc.items.filter(
        (it): it is typeof it & { str: string } =>
          "str" in it && it.str.trim().length > 0
      );
      const fullText = runs.map((r) => r.str).join(" ");
      const words = fullText.trim().split(/\s+/).filter(Boolean).length;

      let hasImageOp = false;
      try {
        const ops = await page.getOperatorList();
        const OPS = pdfjsLib.OPS;
        hasImageOp = ops.fnArray.some(
          (fn) =>
            fn === OPS.paintImageXObject ||
            fn === OPS.paintInlineImageXObject ||
            fn === OPS.paintImageMaskXObject
        );
      } catch {
        hasImageOp = false;
      }

      const isAdminOrCover =
        /\b(?:sommaire|plan\s+du\s+cours|merci|questions?\s*\??|bibliographie|r[eé]f[eé]rences|remerciements)\b/i.test(
          fullText
        ) && words < 55;
      const isInstitutionCover =
        p === 1 &&
        /\b(?:inrae?|cnrs|vetagro|oniris|enva|envt|minist[eè]re|universit[eé])\b/i.test(
          fullText
        ) &&
        words < 70;

      if (isAdminOrCover || isInstitutionCover) continue;
      if (!hasImageOp && words === 0) continue;

      let score = 0;
      if (hasImageOp) score += 10;
      if (
        /\b(?:fig(?:ure)?\.?|sch[eé]ma|diagramme|l[eé]gende|anatomie|coupe|race|photo)\b/i.test(
          fullText
        )
      ) {
        score += 9;
      }
      if (runs.length >= 3 && runs.length <= 28 && words <= 140) {
        score += 5;
      }
      if (p === 1 && words < 45 && !hasImageOp) score -= 8;
      if (words > 360) score -= 6;
      if (score > 0) {
        scored.push({ pageNumber: p, score });
      }
    }

    scored.sort((a, b) => b.score - a.score || a.pageNumber - b.pageNumber);
    const chosen = scored.slice(0, maxPages).sort((a, b) => a.pageNumber - b.pageNumber);

    const results: IllustratedPdfPageCapture[] = [];
    for (const item of chosen) {
      const page = await doc.getPage(item.pageNumber);
      const baseViewport = page.getViewport({ scale: 1 });
      const scale = Math.min(1.8, 1000 / baseViewport.width);
      const viewport = page.getViewport({ scale });
      const canvas = document.createElement("canvas");
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      const ctx = canvas.getContext("2d");
      if (!ctx) continue;

      await page.render({ canvasContext: ctx, viewport }).promise;

      // Skip blank or near-empty white pages before uploading
      try {
        const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        const step = Math.max(4, Math.floor((canvas.width * canvas.height) / 2500)) * 4;
        let sampled = 0;
        let nonWhite = 0;
        for (let idx = 0; idx + 2 < imgData.length; idx += step) {
          sampled += 1;
          const r = imgData[idx];
          const g = imgData[idx + 1];
          const b = imgData[idx + 2];
          if (r < 240 || g < 240 || b < 240) {
            nonWhite += 1;
          }
        }
        if (sampled > 0 && nonWhite / sampled < 0.015) {
          continue;
        }
      } catch {
        // Ignore pixel check failure on tainted canvas
      }

      const base64 = canvas.toDataURL("image/jpeg", 0.85);

      const tc = await page.getTextContent();
      const pdfTextBoxes: PdfTextBoxItem[] = [];
      for (const it of tc.items) {
        if (!("str" in it) || !it.str.trim()) continue;
        const tx = pdfjsLib.Util.transform(baseViewport.transform, it.transform);
        const fontSize =
          Math.hypot(it.transform[0] || 0, it.transform[1] || 0) ||
          Math.abs(it.height || 10);
        const h = Math.max(8, Math.abs(it.height || fontSize) * 1.15);
        const w = Math.max(10, it.width || fontSize * it.str.length * 0.5);
        pdfTextBoxes.push({
          text: it.str.trim(),
          xPercent: Number(
            Math.max(0, Math.min(100, (tx[4] / baseViewport.width) * 100)).toFixed(2)
          ),
          yPercent: Number(
            Math.max(
              0,
              Math.min(100, ((tx[5] - h * 0.85) / baseViewport.height) * 100)
            ).toFixed(2)
          ),
          wPercent: Number(
            Math.max(0.5, Math.min(100, (w / baseViewport.width) * 100)).toFixed(2)
          ),
          hPercent: Number(
            Math.max(0.5, Math.min(100, (h / baseViewport.height) * 100)).toFixed(2)
          ),
          fontSize: Number(fontSize.toFixed(1)),
        });
      }

      results.push({
        documentId,
        documentTitle,
        pageNumber: item.pageNumber,
        base64,
        pdfTextBoxes,
      });
    }

    await doc.destroy();
    return results;
  } catch (err) {
    console.warn("[pdf-client] Illustrated pages extraction warning:", err);
    return [];
  }
}
