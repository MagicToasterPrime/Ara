"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import JSZip from "jszip";
import {
  ChevronLeft,
  ChevronRight,
  ImagePlus,
  LayoutGrid,
  List,
  Loader2,
  Search,
  Sparkles,
  StickyNote,
} from "lucide-react";
import { useSpix } from "@/components/SpixContext";
import { getFileExtension } from "@/lib/file-types";

interface SlideTextBlock {
  textLines: Array<{ text: string; level: number; bold: boolean }>;
  isTitle: boolean;
  box?: { xPct: number; yPct: number; wPct: number; hPct: number };
}

interface SlideImageItem {
  url: string;
  box?: { xPct: number; yPct: number; wPct: number; hPct: number };
}

interface SlideTableItem {
  rows: string[][];
}

interface ParsedSlide {
  index: number;
  title: string;
  blocks: SlideTextBlock[];
  images: SlideImageItem[];
  tables: SlideTableItem[];
  notes: string;
  rawText: string;
}

interface PptxSlideViewerProps {
  documentId: string;
  title?: string;
  fileName: string;
  initialSlide?: number;
  onCreateQuizFromCapture?: (imageDataUrl: string, slideNumber: number) => void;
  onSlideChange?: (slide: number, totalSlides: number) => void;
}

function decodeXml(raw: string): string {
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

function resolveZipPath(baseDir: string, target: string): string {
  if (target.startsWith("/")) return target.slice(1);
  const stack = baseDir.split("/").filter(Boolean);
  for (const seg of target.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") stack.pop();
    else stack.push(seg);
  }
  return stack.join("/");
}

function parseRels(xml: string): Map<string, string> {
  const map = new Map<string, string>();
  const re = /<Relationship\b[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    const idM = /\bId="([^"]+)"/i.exec(m[0]);
    const targetM = /\bTarget="([^"]+)"/i.exec(m[0]);
    if (idM?.[1] && targetM?.[1]) map.set(idM[1], targetM[1]);
  }
  return map;
}

function extractBoxPercent(
  xml: string,
  slideW: number,
  slideH: number
): { xPct: number; yPct: number; wPct: number; hPct: number } | undefined {
  const offM = /<a:off\b[^>]*x="(-?\d+)"[^>]*y="(-?\d+)"[^>]*\/?>/i.exec(xml);
  const extM = /<a:ext\b[^>]*cx="(\d+)"[^>]*cy="(\d+)"[^>]*\/?>/i.exec(xml);
  if (!offM || !extM || slideW <= 0 || slideH <= 0) return undefined;
  const x = Number.parseFloat(offM[1]);
  const y = Number.parseFloat(offM[2]);
  const w = Number.parseFloat(extM[1]);
  const h = Number.parseFloat(extM[2]);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    return undefined;
  }
  return {
    xPct: Math.max(0, Math.min(95, (x / slideW) * 100)),
    yPct: Math.max(0, Math.min(95, (y / slideH) * 100)),
    wPct: Math.max(5, Math.min(100, (w / slideW) * 100)),
    hPct: Math.max(4, Math.min(100, (h / slideH) * 100)),
  };
}

function parseParagraphs(
  xml: string
): Array<{ text: string; level: number; bold: boolean }> {
  const out: Array<{ text: string; level: number; bold: boolean }> = [];
  const pRe = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/gi;
  let pm: RegExpExecArray | null;
  while ((pm = pRe.exec(xml)) !== null) {
    const body = pm[1];
    const lvlM = /<a:pPr\b[^>]*\blvl="(\d+)"/i.exec(body);
    const level = lvlM ? Number.parseInt(lvlM[1], 10) : 0;
    const bold = /\bb="1"/i.test(body);
    const parts: string[] = [];
    const tRe = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/gi;
    let tm: RegExpExecArray | null;
    while ((tm = tRe.exec(body)) !== null) {
      parts.push(decodeXml(tm[1]));
    }
    const line = parts.join("").replace(/\s+/g, " ").trim();
    if (line) out.push({ text: line, level, bold });
  }
  return out;
}

function guessImageMime(pathStr: string): string {
  const ext = getFileExtension(pathStr);
  if (ext === "png") return "image/png";
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
  if (ext === "webp") return "image/webp";
  if (ext === "gif") return "image/gif";
  if (ext === "svg") return "image/svg+xml";
  return "application/octet-stream";
}

export function PptxSlideViewer({
  documentId,
  title,
  fileName,
  initialSlide = 1,
  onCreateQuizFromCapture,
  onSlideChange,
}: PptxSlideViewerProps) {
  const { triggerSpixImagePrompt, userAiAndSpixEnabled } = useSpix();
  const [slides, setSlides] = useState<ParsedSlide[]>([]);
  const [aspectRatio, setAspectRatio] = useState<number>(16 / 9);
  const [currentSlide, setCurrentSlide] = useState<number>(
    Math.max(1, initialSlide)
  );
  const [viewMode, setViewMode] = useState<"SLIDES" | "OUTLINE">("SLIDES");
  const [filterQuery, setFilterQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const createdUrls: string[] = [];

    async function load() {
      setLoading(true);
      setError(null);
      try {
        const res = await fetch(`/api/files/${documentId}`, {
          cache: "force-cache",
        });
        if (!res.ok) throw new Error("Impossible de charger la présentation.");
        const ab = await res.arrayBuffer();
        const zip = await JSZip.loadAsync(ab);
        const ext = getFileExtension(fileName);

        const mediaCache = new Map<string, string>();
        const getMediaUrl = async (zipPath: string): Promise<string | null> => {
          if (mediaCache.has(zipPath)) return mediaCache.get(zipPath)!;
          const entry = zip.file(zipPath);
          if (!entry) return null;
          const blob = new Blob([await entry.async("arraybuffer")], {
            type: guessImageMime(zipPath),
          });
          const url = URL.createObjectURL(blob);
          createdUrls.push(url);
          mediaCache.set(zipPath, url);
          return url;
        };

        if (ext === "odp") {
          const contentFile = zip.file("content.xml");
          if (!contentFile) throw new Error("Présentation ODP invalide.");
          const xml = await contentFile.async("string");
          const pageChunks = xml.split(/<draw:page\b[^>]*>/i).slice(1);
          const parsedSlides: ParsedSlide[] = [];

          for (let i = 0; i < pageChunks.length; i += 1) {
            const slideXml = pageChunks[i].split(/<\/draw:page>/i)[0] || "";
            const lines: Array<{ text: string; level: number; bold: boolean }> =
              [];
            const pRe = /<text:p\b[^>]*>([\s\S]*?)<\/text:p>/gi;
            let pm: RegExpExecArray | null;
            while ((pm = pRe.exec(slideXml)) !== null) {
              const t = decodeXml(pm[1].replace(/<[^>]+>/g, " "))
                .replace(/\s+/g, " ")
                .trim();
              if (t) lines.push({ text: t, level: 0, bold: false });
            }

            const images: SlideImageItem[] = [];
            const imgRe = /xlink:href="([^"]+)"/gi;
            let im: RegExpExecArray | null;
            while ((im = imgRe.exec(slideXml)) !== null) {
              const mediaUrl = await getMediaUrl(im[1]);
              if (mediaUrl) images.push({ url: mediaUrl });
            }

            const title = lines[0]?.text || `Diapo ${i + 1}`;
            const rest = lines.slice(1);
            parsedSlides.push({
              index: i + 1,
              title,
              blocks: rest.length > 0 ? [{ textLines: rest, isTitle: false }] : [],
              images,
              tables: [],
              notes: "",
              rawText: lines.map((l) => l.text).join(" "),
            });
          }

          if (!active) return;
          setSlides(parsedSlides);
          setCurrentSlide((prev) =>
            Math.max(1, Math.min(prev, Math.max(1, parsedSlides.length)))
          );
          return;
        }

        // PPTX / PPSX
        let slideW = 9144000; // 10 inches default
        let slideH = 5143500; // 5.625 inches default (16:9)
        let slidePaths: string[] = [];

        const presFile = zip.file("ppt/presentation.xml");
        const presRelsFile = zip.file("ppt/_rels/presentation.xml.rels");
        if (presFile) {
          const presXml = await presFile.async("string");
          const szM = /<p:sldSz\b[^>]*cx="(\d+)"[^>]*cy="(\d+)"/i.exec(
            presXml
          );
          if (szM) {
            const w = Number.parseFloat(szM[1]);
            const h = Number.parseFloat(szM[2]);
            if (w > 0 && h > 0) {
              slideW = w;
              slideH = h;
            }
          }
          if (presRelsFile) {
            const relsMap = parseRels(await presRelsFile.async("string"));
            const sldIdRe = /<p:sldId\b[^>]*r:id="([^"]+)"[^>]*\/?>/gi;
            let m: RegExpExecArray | null;
            while ((m = sldIdRe.exec(presXml)) !== null) {
              const t = relsMap.get(m[1]);
              if (t) slidePaths.push(resolveZipPath("ppt", t));
            }
          }
        }

        if (slidePaths.length === 0) {
          slidePaths = Object.keys(zip.files)
            .filter((n) => /^ppt\/slides\/slide\d+\.xml$/i.test(n))
            .sort((a, b) => {
              const na = Number.parseInt(/slide(\d+)\.xml/i.exec(a)?.[1] || "0", 10);
              const nb = Number.parseInt(/slide(\d+)\.xml/i.exec(b)?.[1] || "0", 10);
              return na - nb;
            });
        }

        const parsedSlides: ParsedSlide[] = [];
        for (let i = 0; i < slidePaths.length; i += 1) {
          const slidePath = slidePaths[i];
          const slideEntry = zip.file(slidePath);
          if (!slideEntry) continue;
          const slideXml = await slideEntry.async("string");

          const baseName = slidePath.split("/").pop() || "";
          const relsEntry = zip.file(`ppt/slides/_rels/${baseName}.rels`);
          const relsMap = relsEntry
            ? parseRels(await relsEntry.async("string"))
            : new Map<string, string>();

          // Text shapes
          const blocks: SlideTextBlock[] = [];
          let slideTitle = "";
          const spRe = /<p:sp\b[^>]*>([\s\S]*?)<\/p:sp>/gi;
          let spM: RegExpExecArray | null;
          while ((spM = spRe.exec(slideXml)) !== null) {
            const spXml = spM[1];
            const textLines = parseParagraphs(spXml);
            if (textLines.length === 0) continue;
            const isTitle =
              /<p:ph\b[^>]*type="(?:title|ctrTitle)"/i.test(spXml);
            if (isTitle && !slideTitle) {
              slideTitle = textLines.map((l) => l.text).join(" ");
            }
            blocks.push({
              textLines,
              isTitle,
              box: extractBoxPercent(spXml, slideW, slideH),
            });
          }

          // Tables
          const tables: SlideTableItem[] = [];
          const tblRe = /<a:tbl\b[^>]*>([\s\S]*?)<\/a:tbl>/gi;
          let tblM: RegExpExecArray | null;
          while ((tblM = tblRe.exec(slideXml)) !== null) {
            const rows: string[][] = [];
            const trRe = /<a:tr\b[^>]*>([\s\S]*?)<\/a:tr>/gi;
            let trM: RegExpExecArray | null;
            while ((trM = trRe.exec(tblM[1])) !== null) {
              const cells: string[] = [];
              const tcRe = /<a:tc\b[^>]*>([\s\S]*?)<\/a:tc>/gi;
              let tcM: RegExpExecArray | null;
              while ((tcM = tcRe.exec(trM[1])) !== null) {
                const cellPars = parseParagraphs(tcM[1]);
                cells.push(cellPars.map((p) => p.text).join(" "));
              }
              if (cells.length > 0) rows.push(cells);
            }
            if (rows.length > 0) tables.push({ rows });
          }

          // Pictures
          const images: SlideImageItem[] = [];
          const picRe = /<p:pic\b[^>]*>([\s\S]*?)<\/p:pic>/gi;
          let picM: RegExpExecArray | null;
          while ((picM = picRe.exec(slideXml)) !== null) {
            const picXml = picM[1];
            const blipM = /<a:blip\b[^>]*r:embed="([^"]+)"/i.exec(picXml);
            if (!blipM?.[1]) continue;
            const target = relsMap.get(blipM[1]);
            if (!target) continue;
            const resolvedMedia = resolveZipPath("ppt/slides", target);
            const url = await getMediaUrl(resolvedMedia);
            if (url) {
              images.push({
                url,
                box: extractBoxPercent(picXml, slideW, slideH),
              });
            }
          }

          // Speaker notes
          let notes = "";
          for (const target of Array.from(relsMap.values())) {
            if (!target.includes("notesSlide")) continue;
            const notesPath = resolveZipPath("ppt/slides", target);
            const notesFile = zip.file(notesPath);
            if (!notesFile) continue;
            const notesXml = await notesFile.async("string");
            const notesPars = parseParagraphs(notesXml);
            if (notesPars.length > 0) {
              notes = notesPars.map((p) => p.text).join("\n");
            }
          }

          const rawText = [
            ...blocks.flatMap((b) => b.textLines.map((l) => l.text)),
            ...tables.flatMap((t) => t.rows.flat()),
            notes,
          ]
            .join(" ")
            .trim();

          parsedSlides.push({
            index: i + 1,
            title:
              slideTitle ||
              blocks[0]?.textLines[0]?.text ||
              `Diapo ${i + 1}`,
            blocks,
            images,
            tables,
            notes,
            rawText,
          });
        }

        if (!active) return;
        setAspectRatio(Math.max(1.1, Math.min(2.2, slideW / slideH)));
        setSlides(parsedSlides);
        setCurrentSlide((prev) =>
          Math.max(1, Math.min(prev, Math.max(1, parsedSlides.length)))
        );
      } catch (err) {
        if (active) {
          setError(
            err instanceof Error
              ? err.message
              : "Impossible de lire cette présentation."
          );
        }
      } finally {
        if (active) setLoading(false);
      }
    }

    void load();
    return () => {
      active = false;
      for (const u of createdUrls) URL.revokeObjectURL(u);
    };
  }, [documentId, fileName]);

  useEffect(() => {
    if (slides.length > 0) {
      onSlideChange?.(currentSlide, slides.length);
    }
  }, [currentSlide, slides.length, onSlideChange]);

  const goTo = useCallback(
    (n: number) => {
      setCurrentSlide(Math.max(1, Math.min(Math.max(1, slides.length), n)));
    },
    [slides.length]
  );

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA")) return;
      if (e.key === "ArrowLeft") goTo(currentSlide - 1);
      else if (e.key === "ArrowRight") goTo(currentSlide + 1);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [currentSlide, goTo]);

  const filteredSlides = useMemo(() => {
    const q = filterQuery.trim().toLowerCase();
    if (!q) return slides;
    return slides.filter(
      (s) =>
        s.title.toLowerCase().includes(q) || s.rawText.toLowerCase().includes(q)
    );
  }, [slides, filterQuery]);

  if (loading) {
    return (
      <div className="flex h-[460px] items-center justify-center bg-paper font-mono text-xs uppercase tracking-wider text-stone">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
        <span>Chargement des diapositives...</span>
      </div>
    );
  }

  if (error || slides.length === 0) {
    return (
      <div className="bg-paper p-8 text-center font-mono text-xs text-carmine">
        {error || "Aucune diapositive trouvée."}
      </div>
    );
  }

  const activeSlide = slides[currentSlide - 1] || slides[0];
  const hasAbsoluteLayout =
    activeSlide.tables.length === 0 &&
    (activeSlide.blocks.length > 0 || activeSlide.images.length > 0) &&
    activeSlide.blocks.every((b) => Boolean(b.box)) &&
    activeSlide.images.every((img) => Boolean(img.box));

  async function readSlideImageDataUrl(): Promise<string | null> {
    const firstImg = activeSlide?.images[0];
    if (!firstImg?.url) return null;
    try {
      const res = await fetch(firstImg.url);
      const blob = await res.blob();
      return await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = reject;
        reader.readAsDataURL(blob);
      });
    } catch {
      return null;
    }
  }

  return (
    <div className="flex flex-col bg-paper">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-paper px-4 py-2">
        <div className="flex items-center gap-1.5">
          {viewMode === "SLIDES" && (
            <>
              <button
                type="button"
                onClick={() => goTo(currentSlide - 1)}
                disabled={currentSlide <= 1}
                className="inline-flex items-center gap-1 border border-border bg-card px-2 py-1 font-mono text-[11px] text-ink hover:border-ink disabled:opacity-40"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
                <span>Préc.</span>
              </button>
              <span className="px-2 font-mono text-xs font-bold text-ink">
                {currentSlide} / {slides.length}
              </span>
              <button
                type="button"
                onClick={() => goTo(currentSlide + 1)}
                disabled={currentSlide >= slides.length}
                className="inline-flex items-center gap-1 border border-border bg-card px-2 py-1 font-mono text-[11px] text-ink hover:border-ink disabled:opacity-40"
              >
                <span>Suiv.</span>
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </>
          )}
          {viewMode === "OUTLINE" && (
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3 w-3 -translate-y-1/2 text-stone" />
              <input
                type="text"
                value={filterQuery}
                onChange={(e) => setFilterQuery(e.target.value)}
                placeholder="Filtrer les diapos..."
                className="w-56 border border-border bg-card py-1 pl-7 pr-2 text-xs text-ink focus:border-ink focus:outline-none"
              />
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {viewMode === "SLIDES" && activeSlide.images.length > 0 && (
            <>
              {userAiAndSpixEnabled && (
                <button
                  type="button"
                  onClick={async () => {
                    const dataUrl = await readSlideImageDataUrl();
                    if (dataUrl) {
                      triggerSpixImagePrompt({
                        imageDataUrl: dataUrl,
                        pageNumber: activeSlide.index,
                        prompt: `Explique ce visuel (${title || fileName}, diapo ${activeSlide.index}).`,
                      });
                    }
                  }}
                  className="inline-flex items-center gap-1 border border-ink bg-ink px-2 py-1 font-mono text-[10px] uppercase text-card"
                >
                  <Sparkles className="h-3 w-3" />
                  <span>Spix</span>
                </button>
              )}
              {onCreateQuizFromCapture && (
                <button
                  type="button"
                  onClick={async () => {
                    const dataUrl = await readSlideImageDataUrl();
                    if (dataUrl) {
                      onCreateQuizFromCapture(dataUrl, activeSlide.index);
                    }
                  }}
                  className="inline-flex items-center gap-1 border border-border bg-card px-2 py-1 font-mono text-[10px] uppercase text-ink hover:border-ink"
                >
                  <ImagePlus className="h-3 w-3" />
                  <span>Quiz schéma</span>
                </button>
              )}
            </>
          )}
          <div className="flex border border-border bg-card">
            <button
              type="button"
              onClick={() => setViewMode("SLIDES")}
              className={`inline-flex items-center gap-1 px-2.5 py-1 font-mono text-[10px] uppercase tracking-wider ${
                viewMode === "SLIDES" ? "bg-ink text-card" : "text-stone hover:text-ink"
              }`}
            >
              <LayoutGrid className="h-3 w-3" />
              <span>Diapos</span>
            </button>
            <button
              type="button"
              onClick={() => setViewMode("OUTLINE")}
              className={`inline-flex items-center gap-1 px-2.5 py-1 font-mono text-[10px] uppercase tracking-wider ${
                viewMode === "OUTLINE" ? "bg-ink text-card" : "text-stone hover:text-ink"
              }`}
            >
              <List className="h-3 w-3" />
              <span>Plan ({slides.length})</span>
            </button>
          </div>
        </div>
      </div>

      {viewMode === "SLIDES" ? (
        <div className="grid grid-cols-1 lg:grid-cols-12">
          {/* Slide List Sidebar */}
          <div className="max-h-[540px] divide-y divide-border overflow-y-auto border-b border-border bg-card lg:col-span-3 lg:border-b-0 lg:border-r">
            {slides.map((s) => (
              <button
                key={s.index}
                type="button"
                onClick={() => goTo(s.index)}
                className={`flex w-full items-start gap-2 px-3 py-2 text-left transition-colors ${
                  s.index === currentSlide
                    ? "bg-pinned font-semibold text-ink"
                    : "hover:bg-paper text-stone"
                }`}
              >
                <span className="mt-0.5 font-mono text-[10px] font-bold text-ink">
                  {String(s.index).padStart(2, "0")}
                </span>
                <span className="line-clamp-2 text-xs text-ink">{s.title}</span>
              </button>
            ))}
          </div>

          {/* Active Slide Stage */}
          <div className="space-y-4 p-4 sm:p-6 lg:col-span-9">
            <div
              className="relative mx-auto w-full max-w-4xl overflow-hidden border border-ink bg-white p-5 sm:p-7"
              style={{ minHeight: "340px", aspectRatio: String(aspectRatio) }}
            >
              {hasAbsoluteLayout ? (
                <div className="relative h-full w-full">
                  {activeSlide.images.map((img, i) =>
                    img.box ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        key={i}
                        src={img.url}
                        alt={`Visuel diapo ${activeSlide.index}`}
                        className="absolute object-contain"
                        style={{
                          left: `${img.box.xPct}%`,
                          top: `${img.box.yPct}%`,
                          width: `${img.box.wPct}%`,
                          height: `${img.box.hPct}%`,
                        }}
                      />
                    ) : null
                  )}
                  {activeSlide.blocks.map((blk, i) => {
                    const style = blk.box
                      ? {
                          left: `${blk.box.xPct}%`,
                          top: `${blk.box.yPct}%`,
                          width: `${blk.box.wPct}%`,
                        }
                      : undefined;
                    return (
                      <div
                        key={i}
                        className={blk.box ? "absolute overflow-hidden" : "mb-3"}
                        style={style}
                      >
                        {blk.textLines.map((line, li) => (
                          <p
                            key={li}
                            className={
                              blk.isTitle
                                ? "text-base font-bold leading-snug text-ink sm:text-xl"
                                : `text-xs leading-relaxed text-ink sm:text-sm ${
                                    line.bold ? "font-semibold" : ""
                                  }`
                            }
                            style={{ paddingLeft: `${line.level * 12}px` }}
                          >
                            {!blk.isTitle && blk.textLines.length > 1 ? "• " : ""}
                            {line.text}
                          </p>
                        ))}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="space-y-4">
                  <h3 className="border-b border-border pb-2 text-lg font-bold text-ink">
                    {activeSlide.title}
                  </h3>
                  <div className="space-y-2">
                    {activeSlide.blocks.map((blk, bi) => (
                      <div key={bi} className="space-y-1">
                        {blk.textLines.map((line, li) => (
                          <p
                            key={li}
                            className={`text-sm leading-relaxed text-ink ${
                              line.bold ? "font-semibold" : ""
                            }`}
                            style={{ paddingLeft: `${line.level * 14}px` }}
                          >
                            • {line.text}
                          </p>
                        ))}
                      </div>
                    ))}
                  </div>
                  {activeSlide.images.length > 0 && (
                    <div className="grid grid-cols-1 gap-3 pt-2 sm:grid-cols-2">
                      {activeSlide.images.map((img, i) => (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img
                          key={i}
                          src={img.url}
                          alt={`Visuel ${i + 1}`}
                          className="max-h-60 w-full border border-border object-contain bg-paper"
                        />
                      ))}
                    </div>
                  )}
                </div>
              )}

              {activeSlide.tables.length > 0 && (
                <div className="mt-4 space-y-3 overflow-x-auto">
                  {activeSlide.tables.map((tbl, ti) => (
                    <table
                      key={ti}
                      className="w-full border-collapse border border-border bg-white text-xs"
                    >
                      <tbody>
                        {tbl.rows.map((row, ri) => (
                          <tr key={ri} className={ri === 0 ? "bg-paper font-bold" : ""}>
                            {row.map((cell, ci) => (
                              <td
                                key={ci}
                                className="border border-border px-2 py-1 text-ink"
                              >
                                {cell}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  ))}
                </div>
              )}
            </div>

            {activeSlide.notes && (
              <div className="mx-auto max-w-4xl border border-border bg-card p-3.5">
                <p className="mb-1 flex items-center gap-1.5 font-mono text-[10px] font-bold uppercase tracking-wider text-stone">
                  <StickyNote className="h-3 w-3" />
                  <span>Notes de la diapo</span>
                </p>
                <p className="whitespace-pre-wrap text-xs leading-relaxed text-ink">
                  {activeSlide.notes}
                </p>
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="max-h-[600px] divide-y divide-border overflow-y-auto bg-card">
          {filteredSlides.map((s) => (
            <div key={s.index} className="p-4">
              <div className="mb-2 flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => {
                    goTo(s.index);
                    setViewMode("SLIDES");
                  }}
                  className="text-left text-sm font-bold text-ink hover:underline"
                >
                  {String(s.index).padStart(2, "0")}. {s.title}
                </button>
                <span className="font-mono text-[10px] text-stone">
                  Diapo {s.index}
                </span>
              </div>
              <div className="space-y-1 pl-2">
                {s.blocks
                  .filter((b) => !b.isTitle)
                  .flatMap((b) => b.textLines)
                  .map((line, li) => (
                    <p
                      key={li}
                      className="text-xs leading-relaxed text-ink"
                      style={{ paddingLeft: `${line.level * 12}px` }}
                    >
                      • {line.text}
                    </p>
                  ))}
              </div>
              {s.images.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-2">
                  {s.images.map((img, i) => (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      key={i}
                      src={img.url}
                      alt=""
                      onClick={() => {
                        goTo(s.index);
                        setViewMode("SLIDES");
                      }}
                      className="h-24 cursor-pointer border border-border object-contain bg-paper"
                    />
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
