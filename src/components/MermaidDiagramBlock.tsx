"use client";

import { useEffect, useId, useState } from "react";
import { Maximize2, X } from "lucide-react";
import { sanitizeSvg } from "@/lib/sanitize";

interface MermaidDiagramBlockProps {
  title?: string;
  code: string;
}

export function MermaidDiagramBlock({ title, code }: MermaidDiagramBlockProps) {
  const reactId = useId().replace(/:/g, "");
  const [svgHtml, setSvgHtml] = useState<string>("");
  const [renderError, setRenderError] = useState<boolean>(false);
  const [expanded, setExpanded] = useState<boolean>(false);

  useEffect(() => {
    let active = true;
    const cleanCode = code
      .replace(/^```mermaid\s*/i, "")
      .replace(/```$/i, "")
      .trim();
    if (!cleanCode) return;

    void (async () => {
      try {
        const mermaid = (await import("mermaid")).default;
        mermaid.initialize({
          startOnLoad: false,
          theme: "neutral",
          securityLevel: "strict",
        });
        const { svg } = await mermaid.render(
          `ara-mmd-${reactId}`,
          cleanCode
        );
        if (active) {
          setSvgHtml(sanitizeSvg(svg));
          setRenderError(false);
        }
      } catch {
        if (active) {
          setRenderError(true);
        }
      }
    })();

    return () => {
      active = false;
    };
  }, [code, reactId]);

  if (!code.trim()) return null;

  return (
    <>
      <div className="border border-border bg-paper p-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          <span className="font-mono text-[10px] font-bold uppercase tracking-wider text-ink">
            {title || "Schéma décisionnel / Physiopathologie"}
          </span>
          {svgHtml && !renderError && (
            <button
              type="button"
              onClick={() => setExpanded(true)}
              className="inline-flex items-center gap-1 border border-border bg-card px-2 py-0.5 font-mono text-[9px] uppercase text-ink hover:border-ink"
            >
              <Maximize2 className="h-2.5 w-2.5" />
              <span>Agrandir</span>
            </button>
          )}
        </div>

        {svgHtml && !renderError ? (
          <div
            className="flex justify-center overflow-x-auto bg-white p-2 [&_svg]:max-w-full"
            dangerouslySetInnerHTML={{ __html: svgHtml }}
          />
        ) : renderError ? (
          <pre className="overflow-x-auto border border-border bg-card p-2.5 font-mono text-[11px] text-ink">
            {code}
          </pre>
        ) : (
          <div className="py-4 text-center font-mono text-[10px] uppercase text-stone">
            Rendu du diagramme...
          </div>
        )}
      </div>

      {expanded && svgHtml && (
        <div
          onClick={() => setExpanded(false)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-ink/80 p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="relative max-h-[92vh] w-full max-w-5xl overflow-auto border border-ink bg-white p-4"
          >
            <div className="mb-3 flex items-center justify-between border-b border-border pb-2">
              <span className="font-mono text-xs font-bold uppercase text-ink">
                {title || "Diagramme"}
              </span>
              <button
                type="button"
                onClick={() => setExpanded(false)}
                className="border border-ink bg-card p-1 text-ink hover:bg-pinned"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div
              className="flex justify-center [&_svg]:max-w-full"
              dangerouslySetInnerHTML={{ __html: svgHtml }}
            />
          </div>
        </div>
      )}
    </>
  );
}
