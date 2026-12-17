"use client";

import { useEffect, useRef, useState } from "react";
import JSZip from "jszip";
import { FileText, Loader2, Search, ZoomIn, ZoomOut } from "lucide-react";
import { getFileExtension } from "@/lib/file-types";

interface DocxViewerProps {
  documentId: string;
  fileName: string;
}

function decodeXml(raw: string): string {
  return raw
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

export function DocxViewer({ documentId, fileName }: DocxViewerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [zoom, setZoom] = useState<number>(100);
  const [mode, setMode] = useState<"RENDER" | "TEXT">("RENDER");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [textChunks, setTextChunks] = useState<string[]>([]);
  const [odtBlocks, setOdtBlocks] = useState<
    Array<{ isHeading: boolean; text: string }>
  >([]);
  const [search, setSearch] = useState("");
  const ext = getFileExtension(fileName);

  useEffect(() => {
    let active = true;

    async function load() {
      setLoading(true);
      setError(null);
      try {
        const res = await fetch(`/api/files/${documentId}`, {
          cache: "force-cache",
        });
        if (!res.ok) throw new Error("Impossible de charger le document.");
        const ab = await res.arrayBuffer();
        if (!active) return;

        if (ext === "odt") {
          const zip = await JSZip.loadAsync(ab);
          const contentFile = zip.file("content.xml");
          if (!contentFile) throw new Error("Fichier ODT invalide.");
          const xml = await contentFile.async("string");
          const blocks: Array<{ isHeading: boolean; text: string }> = [];
          const re = /<(text:h|text:p)\b[^>]*>([\s\S]*?)<\/(?:text:h|text:p)>/gi;
          let m: RegExpExecArray | null;
          while ((m = re.exec(xml)) !== null) {
            const clean = decodeXml(m[2].replace(/<[^>]+>/g, " "))
              .replace(/\s+/g, " ")
              .trim();
            if (clean) {
              blocks.push({ isHeading: m[1].toLowerCase() === "text:h", text: clean });
            }
          }
          if (active) {
            setOdtBlocks(blocks);
            setTextChunks(blocks.map((b) => b.text));
          }
          return;
        }

        // DOCX via docx-preview (loaded dynamically on client)
        if (mode === "RENDER" && containerRef.current) {
          containerRef.current.innerHTML = "";
          const { renderAsync } = await import("docx-preview");
          if (!active || !containerRef.current) return;
          await renderAsync(ab, containerRef.current, undefined, {
            inWrapper: true,
            ignoreWidth: false,
            ignoreHeight: true,
            breakPages: true,
            useBase64URL: true,
          });
        }

        // Also fetch extracted text chunks for fast text view
        const metaRes = await fetch(`/api/documents/${documentId}`, {
          cache: "no-store",
        });
        if (metaRes.ok && active) {
          const data = (await metaRes.json()) as {
            document?: { chunks?: Array<{ content: string }> };
          };
          if (data.document?.chunks) {
            setTextChunks(data.document.chunks.map((c) => c.content));
          }
        }
      } catch (err) {
        if (active) {
          setError(
            err instanceof Error
              ? err.message
              : "Impossible d'afficher ce document Word."
          );
        }
      } finally {
        if (active) setLoading(false);
      }
    }

    void load();
    return () => {
      active = false;
    };
  }, [documentId, ext, mode]);

  const filteredText = search.trim()
    ? textChunks.filter((c) =>
        c.toLowerCase().includes(search.trim().toLowerCase())
      )
    : textChunks;

  return (
    <div className="flex flex-col bg-paper">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-paper px-4 py-2">
        <div className="flex items-center gap-1.5">
          {mode === "RENDER" && ext !== "odt" && (
            <>
              <button
                type="button"
                onClick={() => setZoom((z) => Math.max(70, z - 15))}
                className="border border-border bg-card p-1 text-ink hover:border-ink"
                title="Zoom -"
              >
                <ZoomOut className="h-3.5 w-3.5" />
              </button>
              <span className="px-1.5 font-mono text-[11px] text-ink">
                {zoom}%
              </span>
              <button
                type="button"
                onClick={() => setZoom((z) => Math.min(150, z + 15))}
                className="border border-border bg-card p-1 text-ink hover:border-ink"
                title="Zoom +"
              >
                <ZoomIn className="h-3.5 w-3.5" />
              </button>
            </>
          )}

          {mode === "TEXT" && (
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3 w-3 -translate-y-1/2 text-stone" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Rechercher..."
                className="w-48 border border-border bg-card py-1 pl-7 pr-2 text-xs text-ink focus:border-ink focus:outline-none"
              />
            </div>
          )}
        </div>

        <button
          type="button"
          onClick={() => setMode((m) => (m === "RENDER" ? "TEXT" : "RENDER"))}
          className="inline-flex items-center gap-1 border border-border bg-card px-2.5 py-1 font-mono text-[10px] uppercase tracking-wider text-ink hover:border-ink"
        >
          <FileText className="h-3 w-3" />
          <span>{mode === "RENDER" ? "Texte brut" : "Mise en page"}</span>
        </button>
      </div>

      {loading && (
        <div className="flex h-64 items-center justify-center font-mono text-xs uppercase tracking-wider text-stone">
          <Loader2 className="mr-2 h-4 w-4 animate-spin" />
          <span>Ouverture du document...</span>
        </div>
      )}

      {error && (
        <div className="p-6 text-center font-mono text-xs text-carmine">
          {error}
        </div>
      )}

      {mode === "TEXT" ? (
        <div className="max-h-[620px] space-y-3 overflow-y-auto bg-card p-6 text-sm leading-relaxed text-ink">
          {filteredText.length === 0 ? (
            <p className="font-mono text-xs text-stone">Aucun texte trouvé.</p>
          ) : (
            filteredText.map((chunk, i) => (
              <p key={i} className="whitespace-pre-wrap">
                {chunk}
              </p>
            ))
          )}
        </div>
      ) : ext === "odt" ? (
        <div className="max-h-[620px] space-y-2.5 overflow-y-auto bg-white p-6 sm:p-8">
          {odtBlocks.map((b, idx) =>
            b.isHeading ? (
              <h3 key={idx} className="pt-2 text-base font-bold text-ink">
                {b.text}
              </h3>
            ) : (
              <p key={idx} className="text-sm leading-relaxed text-ink">
                {b.text}
              </p>
            )
          )}
        </div>
      ) : (
        <div className="max-h-[650px] overflow-auto bg-paper p-3 sm:p-6">
          <div
            ref={containerRef}
            className="mx-auto origin-top"
            style={{ zoom: `${zoom}%` }}
          />
        </div>
      )}
    </div>
  );
}
