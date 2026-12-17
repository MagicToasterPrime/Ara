"use client";

import { useMemo, useState } from "react";
import { Eye, EyeOff, Maximize2, X } from "lucide-react";
import { isLegendMatch } from "@/lib/question-grading";
import type { OcclusionMask, SpoilerMaskRect } from "@/lib/quiz-types";

interface QuestionVisualFigureProps {
  imageUrl?: string;
  imageDataUrl?: string;
  caption?: string;
  spoilerMasks?: SpoilerMaskRect[];
  compact?: boolean;
  revealSpoilers?: boolean;
}

export function QuestionVisualFigure({
  imageUrl,
  imageDataUrl,
  caption,
  spoilerMasks,
  compact = false,
  revealSpoilers = false,
}: QuestionVisualFigureProps) {
  const [expanded, setExpanded] = useState(false);
  const src = imageUrl || imageDataUrl;
  if (!src) return null;

  return (
    <>
      <div className="mb-3 space-y-1.5">
        <div className="flex justify-center overflow-hidden border border-border bg-[#ECEAE3] p-2">
          <div className="relative inline-block max-w-full border border-ink/40 bg-white">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={src}
              alt={caption || "Figure du cours"}
              onClick={() => setExpanded(true)}
              className={`block w-auto max-w-full cursor-zoom-in object-contain ${
                compact ? "max-h-[220px]" : "max-h-[380px]"
              }`}
            />
            {!revealSpoilers &&
              Array.isArray(spoilerMasks) &&
              spoilerMasks.map((m, idx) => (
                <div
                  key={idx}
                  style={{
                    left: `${m.xPercent}%`,
                    top: `${m.yPercent}%`,
                    width: `${m.wPercent}%`,
                    height: `${m.hPercent}%`,
                  }}
                  title="Texte masqué"
                  className="pointer-events-none absolute border border-amber bg-ink/95"
                />
              ))}
            <button
              type="button"
              onClick={() => setExpanded(true)}
              title="Agrandir"
              className="absolute right-1.5 top-1.5 border border-ink/40 bg-card/90 p-1 text-ink hover:bg-card"
            >
              <Maximize2 className="h-3 w-3" />
            </button>
          </div>
        </div>
        {caption && (
          <p className="font-mono text-[10px] uppercase tracking-wider text-stone">
            {caption}
          </p>
        )}
      </div>

      {expanded && (
        <div
          onClick={() => setExpanded(false)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-ink/80 p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="relative max-h-[92vh] max-w-[92vw] border border-ink bg-white p-2"
          >
            <button
              type="button"
              onClick={() => setExpanded(false)}
              className="absolute right-2 top-2 z-10 border border-ink bg-card p-1 text-ink hover:bg-pinned"
            >
              <X className="h-4 w-4" />
            </button>
            <div className="relative inline-block">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={src}
                alt={caption || "Figure du cours"}
                className="block max-h-[85vh] w-auto max-w-[88vw] object-contain"
              />
              {!revealSpoilers &&
                Array.isArray(spoilerMasks) &&
                spoilerMasks.map((m, idx) => (
                  <div
                    key={idx}
                    style={{
                      left: `${m.xPercent}%`,
                      top: `${m.yPercent}%`,
                      width: `${m.wPercent}%`,
                      height: `${m.hPercent}%`,
                    }}
                    className="pointer-events-none absolute border border-amber bg-ink/95"
                  />
                ))}
            </div>
          </div>
        </div>
      )}
    </>
  );
}

interface InteractiveOcclusionPlayerProps {
  questionId: string;
  imageUrl?: string;
  imageDataUrl?: string;
  masks: OcclusionMask[];
  showWordBank?: boolean;
  value?: Record<string, string>;
  disabled?: boolean;
  showCorrection?: boolean;
  onChange: (next: Record<string, string>) => void;
}

export function InteractiveOcclusionPlayer({
  questionId,
  imageUrl,
  imageDataUrl,
  masks,
  showWordBank = true,
  value,
  disabled = false,
  showCorrection = false,
  onChange,
}: InteractiveOcclusionPlayerProps) {
  const [focusedMaskId, setFocusedMaskId] = useState<string | null>(null);
  const [revealed, setRevealed] = useState(false);

  const src = imageUrl || imageDataUrl;
  const ansMap = value || {};

  const shuffledBank = useMemo(() => {
    const items = masks
      .map((m) => m.label.trim())
      .filter(Boolean);
    // Deterministic sort mixed cleanly without exposing #1..#N sequence
    return [...items].sort((a, b) => a.localeCompare(b, "fr"));
  }, [masks]);

  const correctCount = useMemo(() => {
    let ok = 0;
    for (const m of masks) {
      if (isLegendMatch(ansMap[m.id] || "", m.label || "")) {
        ok += 1;
      }
    }
    return ok;
  }, [masks, ansMap]);

  if (!src || masks.length === 0) return null;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-mono text-[10px] uppercase tracking-wider text-stone">
          {showCorrection
            ? `Légendes exactes : ${correctCount} / ${masks.length}`
            : `Cliquez sur #1..#${masks.length} ou complétez ci-dessous`}
        </span>

        {showCorrection && (
          <button
            type="button"
            onClick={() => setRevealed((p) => !p)}
            className="inline-flex items-center gap-1 border border-border bg-card px-2.5 py-1 font-mono text-[10px] uppercase tracking-wider text-ink hover:border-ink"
          >
            {revealed ? (
              <>
                <EyeOff className="h-3 w-3" />
                <span>Remettre caches</span>
              </>
            ) : (
              <>
                <Eye className="h-3 w-3" />
                <span>Voir sous les caches</span>
              </>
            )}
          </button>
        )}
      </div>

      <div className="flex justify-center overflow-auto border border-border bg-[#ECEAE3] p-2">
        <div className="relative inline-block max-w-full border border-ink bg-white">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={src}
            alt="Schéma à légender"
            className="block max-h-[500px] w-auto max-w-full"
          />
          {masks.map((m) => {
            const typed = ansMap[m.id] || "";
            const ok =
              showCorrection && isLegendMatch(typed, m.label || "");

            return (
              <button
                key={`${questionId}-${m.id}`}
                type="button"
                disabled={disabled}
                onClick={() => {
                  setFocusedMaskId(m.id);
                  const el = document.getElementById(
                    `occ-input-${questionId}-${m.id}`
                  );
                  el?.focus();
                }}
                style={{
                  left: `${m.xPercent}%`,
                  top: `${m.yPercent}%`,
                  width: `${m.wPercent}%`,
                  height: `${m.hPercent}%`,
                }}
                className={`absolute flex items-center justify-center border-2 font-mono text-[11px] font-bold transition-opacity ${
                  revealed
                    ? "border-forest bg-transparent text-transparent"
                    : showCorrection
                    ? ok
                      ? "border-forest bg-forest text-card"
                      : "border-carmine bg-carmine text-card"
                    : focusedMaskId === m.id
                    ? "border-amber bg-ink text-amber"
                    : "border-amber bg-ink text-card"
                }`}
              >
                {!revealed && `#${m.index}`}
              </button>
            );
          })}
        </div>
      </div>

      {showWordBank && !disabled && !showCorrection && shuffledBank.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 border border-border bg-card p-2.5">
          <span className="font-mono text-[10px] uppercase tracking-wider text-stone">
            Banque de mots :
          </span>
          {shuffledBank.map((lbl, idx) => (
            <button
              key={`${idx}-${lbl}`}
              type="button"
              onClick={() => {
                const target =
                  masks.find((m) => m.id === focusedMaskId) ||
                  masks.find((m) => !(ansMap[m.id] || "").trim());
                if (!target) return;
                onChange({ ...ansMap, [target.id]: lbl });
                const nextEmpty = masks.find(
                  (m) => m.id !== target.id && !(ansMap[m.id] || "").trim()
                );
                if (nextEmpty) setFocusedMaskId(nextEmpty.id);
              }}
              className="border border-border bg-paper px-2 py-0.5 font-mono text-[11px] text-ink hover:border-ink hover:bg-pinned"
            >
              {lbl}
            </button>
          ))}
        </div>
      )}

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {masks.map((m) => {
          const val = ansMap[m.id] || "";
          const ok = showCorrection && isLegendMatch(val, m.label || "");

          return (
            <div
              key={m.id}
              className={`flex items-center gap-2 border p-2 ${
                showCorrection
                  ? ok
                    ? "border-forest bg-forest/10"
                    : "border-carmine bg-carmine/10"
                  : focusedMaskId === m.id
                  ? "border-ink bg-pinned"
                  : "border-border bg-card"
              }`}
            >
              <span className="flex h-6 w-8 shrink-0 items-center justify-center border border-ink bg-ink font-mono text-xs font-bold text-card">
                #{m.index}
              </span>
              <div className="min-w-0 flex-1">
                <input
                  id={`occ-input-${questionId}-${m.id}`}
                  type="text"
                  disabled={disabled || showCorrection}
                  value={val}
                  onFocus={() => setFocusedMaskId(m.id)}
                  onChange={(e) =>
                    onChange({
                      ...ansMap,
                      [m.id]: e.target.value,
                    })
                  }
                  placeholder={`Légende #${m.index}...`}
                  className="w-full border border-border bg-paper px-2.5 py-1 text-xs text-ink focus:border-ink focus:outline-none disabled:opacity-80"
                />
                {showCorrection && !ok && (
                  <p className="mt-1 font-mono text-[10px] font-bold text-forest">
                    Attendu : {m.label}
                  </p>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
