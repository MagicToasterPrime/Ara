"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  HelpCircle,
  Maximize2,
  Move,
  RotateCcw,
  Target,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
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
  defaultMode?: "TYPING" | "GUESS_ONE" | "EXPLORE";
  onChange: (next: Record<string, string>) => void;
}

type OcclusionPlayMode = "TYPING" | "GUESS_ONE" | "EXPLORE";

export function InteractiveOcclusionPlayer({
  questionId,
  imageUrl,
  imageDataUrl,
  masks,
  showWordBank = true,
  value,
  disabled = false,
  showCorrection = false,
  defaultMode = "TYPING",
  onChange,
}: InteractiveOcclusionPlayerProps) {
  const [mode, setMode] = useState<OcclusionPlayMode>(defaultMode);
  const [focusedMaskId, setFocusedMaskId] = useState<string | null>(
    masks[0]?.id ?? null
  );
  const [targetIdx, setTargetIdx] = useState(0);
  const [revealedIds, setRevealedIds] = useState<Record<string, boolean>>({});
  const [hintIds, setHintIds] = useState<Record<string, boolean>>({});
  const [revealed, setRevealed] = useState(false);

  // Zoom & Pan state for dense veterinary diagrams
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{
    dragging: boolean;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  }>({ dragging: false, startX: 0, startY: 0, originX: 0, originY: 0 });

  useEffect(() => {
    setMode(defaultMode);
    setTargetIdx(0);
    setRevealedIds({});
    setHintIds({});
    setFocusedMaskId(masks[0]?.id ?? null);
    setRevealed(false);
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, [questionId, defaultMode, masks]);

  const src = imageUrl || imageDataUrl;
  const ansMap = value || {};

  const safeTargetIdx = Math.min(Math.max(targetIdx, 0), Math.max(0, masks.length - 1));
  const activeMask = masks[safeTargetIdx] || null;
  const inspectedMask =
    masks.find((m) => m.id === focusedMaskId) || activeMask;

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

  const toggleMaskReveal = (id: string) => {
    setRevealedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const revealAllMasks = () => {
    const all: Record<string, boolean> = {};
    for (const m of masks) all[m.id] = true;
    setRevealedIds(all);
    setRevealed(true);
  };

  const hideAllMasks = () => {
    setRevealedIds({});
    setRevealed(false);
  };

  const handleZoomChange = (delta: number) => {
    setZoom((prev) => {
      const next = Math.min(3, Math.max(1, Number((prev + delta).toFixed(2))));
      if (next <= 1) setPan({ x: 0, y: 0 });
      return next;
    });
  };

  const resetView = () => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  };

  const goTarget = (delta: number) => {
    if (masks.length === 0) return;
    const nextIdx = (safeTargetIdx + delta + masks.length) % masks.length;
    setTargetIdx(nextIdx);
    const nextMask = masks[nextIdx];
    if (nextMask) setFocusedMaskId(nextMask.id);
  };

  return (
    <div
      className="space-y-3"
      tabIndex={mode === "GUESS_ONE" ? 0 : undefined}
      onKeyDown={(e) => {
        if (mode !== "GUESS_ONE") return;
        const tag = (e.target as HTMLElement)?.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA") return;
        if (e.key === "ArrowRight") {
          e.preventDefault();
          goTarget(1);
        } else if (e.key === "ArrowLeft") {
          e.preventDefault();
          goTarget(-1);
        } else if (e.key === " " && activeMask) {
          e.preventDefault();
          toggleMaskReveal(activeMask.id);
        }
      }}
    >
      {/* Top Toolbar: Mode Switcher + Zoom Controls */}
      <div className="flex flex-wrap items-center justify-between gap-2 border border-border bg-card px-2.5 py-2">
        <div className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            onClick={() => setMode("GUESS_ONE")}
            className={`inline-flex items-center gap-1 border px-2 py-1 font-mono text-[10px] uppercase tracking-wider transition-colors ${
              mode === "GUESS_ONE"
                ? "border-ink bg-ink text-card"
                : "border-border bg-paper text-stone hover:border-ink hover:text-ink"
            }`}
          >
            <Target className="h-3 w-3" />
            <span>Cible (Anki)</span>
          </button>
          <button
            type="button"
            onClick={() => setMode("EXPLORE")}
            className={`inline-flex items-center gap-1 border px-2 py-1 font-mono text-[10px] uppercase tracking-wider transition-colors ${
              mode === "EXPLORE"
                ? "border-ink bg-ink text-card"
                : "border-border bg-paper text-stone hover:border-ink hover:text-ink"
            }`}
          >
            <Eye className="h-3 w-3" />
            <span>Libre</span>
          </button>
          <button
            type="button"
            onClick={() => setMode("TYPING")}
            className={`inline-flex items-center gap-1 border px-2 py-1 font-mono text-[10px] uppercase tracking-wider transition-colors ${
              mode === "TYPING"
                ? "border-ink bg-ink text-card"
                : "border-border bg-paper text-stone hover:border-ink hover:text-ink"
            }`}
          >
            <span>Saisie</span>
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-mono text-[10px] uppercase tracking-wider text-stone">
            {showCorrection
              ? `${correctCount}/${masks.length} OK`
              : `${masks.length} légendes`}
          </span>

          <div className="flex items-center border border-border bg-paper">
            <button
              type="button"
              onClick={() => handleZoomChange(-0.4)}
              disabled={zoom <= 1}
              title="Dézoomer"
              className="px-1.5 py-1 text-stone hover:text-ink disabled:opacity-40"
            >
              <ZoomOut className="h-3 w-3" />
            </button>
            <span className="px-1.5 font-mono text-[10px] text-ink">
              {Math.round(zoom * 100)}%
            </span>
            <button
              type="button"
              onClick={() => handleZoomChange(0.4)}
              disabled={zoom >= 3}
              title="Zoomer"
              className="px-1.5 py-1 text-stone hover:text-ink disabled:opacity-40"
            >
              <ZoomIn className="h-3 w-3" />
            </button>
            {(zoom > 1 || pan.x !== 0 || pan.y !== 0) && (
              <button
                type="button"
                onClick={resetView}
                title="Réinitialiser vue"
                className="border-l border-border px-1.5 py-1 text-stone hover:text-ink"
              >
                <RotateCcw className="h-3 w-3" />
              </button>
            )}
          </div>

          {(mode === "EXPLORE" || showCorrection) && (
            <button
              type="button"
              onClick={() => {
                if (revealed) {
                  hideAllMasks();
                } else {
                  revealAllMasks();
                }
              }}
              className="inline-flex items-center gap-1 border border-border bg-paper px-2 py-1 font-mono text-[10px] uppercase tracking-wider text-ink hover:border-ink"
            >
              {revealed ? (
                <>
                  <EyeOff className="h-3 w-3" />
                  <span>Tout masquer</span>
                </>
              ) : (
                <>
                  <Eye className="h-3 w-3" />
                  <span>Tout révéler</span>
                </>
              )}
            </button>
          )}
        </div>
      </div>

      {zoom > 1 && (
        <p className="flex items-center gap-1.5 font-mono text-[10px] uppercase tracking-wider text-stone">
          <Move className="h-3 w-3" />
          <span>Glissez sur l&apos;image pour vous déplacer ({Math.round(zoom * 100)}%)</span>
        </p>
      )}

      {/* Interactive Image + Masks Canvas */}
      <div
        className={`flex justify-center overflow-hidden border border-border bg-[#ECEAE3] p-2 ${
          zoom > 1 ? "cursor-grab active:cursor-grabbing" : ""
        }`}
        onPointerDown={(e) => {
          if (zoom <= 1) return;
          if ((e.target as HTMLElement)?.closest("button")) return;
          dragRef.current = {
            dragging: true,
            startX: e.clientX,
            startY: e.clientY,
            originX: pan.x,
            originY: pan.y,
          };
          (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
        }}
        onPointerMove={(e) => {
          if (!dragRef.current.dragging) return;
          setPan({
            x: dragRef.current.originX + (e.clientX - dragRef.current.startX),
            y: dragRef.current.originY + (e.clientY - dragRef.current.startY),
          });
        }}
        onPointerUp={() => {
          dragRef.current.dragging = false;
        }}
        onPointerCancel={() => {
          dragRef.current.dragging = false;
        }}
      >
        <div
          className="relative inline-block max-w-full border border-ink bg-white transition-transform duration-75"
          style={{
            transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
            transformOrigin: "center center",
          }}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={src}
            alt="Schéma à légender"
            draggable={false}
            className="block max-h-[540px] w-auto max-w-full select-none"
          />
          {masks.map((m, idx) => {
            const typed = ansMap[m.id] || "";
            const ok =
              showCorrection && isLegendMatch(typed, m.label || "");
            const isMaskRevealed =
              revealed || Boolean(revealedIds[m.id]);
            const isCurrentTarget =
              mode === "GUESS_ONE" && activeMask?.id === m.id;

            let maskVisualClass = "border-amber bg-ink text-card";
            if (isMaskRevealed) {
              maskVisualClass =
                "border-forest/80 bg-transparent text-transparent";
            } else if (mode === "TYPING" && showCorrection) {
              maskVisualClass = ok
                ? "border-forest bg-forest text-card"
                : "border-carmine bg-carmine text-card";
            } else if (isCurrentTarget) {
              maskVisualClass =
                "border-amber bg-amber text-ink ring-2 ring-ink shadow-md";
            } else if (focusedMaskId === m.id) {
              maskVisualClass = "border-amber bg-ink text-amber";
            }

            return (
              <button
                key={`${questionId}-${m.id}`}
                type="button"
                disabled={mode === "TYPING" && disabled && !showCorrection}
                title={
                  isMaskRevealed
                    ? m.label
                    : `Masque #${m.index}`
                }
                onClick={() => {
                  setFocusedMaskId(m.id);
                  if (mode === "GUESS_ONE") {
                    if (isCurrentTarget) {
                      toggleMaskReveal(m.id);
                    } else {
                      setTargetIdx(idx);
                    }
                  } else if (mode === "EXPLORE") {
                    toggleMaskReveal(m.id);
                  } else {
                    const el = document.getElementById(
                      `occ-input-${questionId}-${m.id}`
                    );
                    el?.focus();
                  }
                }}
                style={{
                  left: `${m.xPercent}%`,
                  top: `${m.yPercent}%`,
                  width: `${m.wPercent}%`,
                  height: `${m.hPercent}%`,
                }}
                className={`absolute flex items-center justify-center border-2 font-mono text-[10px] font-bold transition-all ${maskVisualClass}`}
              >
                {!isMaskRevealed && `#${m.index}`}
              </button>
            );
          })}
        </div>
      </div>

      {/* Mode 1: Anki Hide All, Guess One */}
      {mode === "GUESS_ONE" && activeMask && (
        <div className="space-y-2.5 border border-ink bg-paper p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="border border-ink bg-amber px-2 py-0.5 font-mono text-xs font-bold text-ink">
                CIBLE #{activeMask.index}
              </span>
              <span className="font-mono text-[10px] uppercase tracking-wider text-stone">
                {safeTargetIdx + 1} / {masks.length} · Espace pour révéler · ←/→
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {activeMask.hint && (
                <button
                  type="button"
                  onClick={() =>
                    setHintIds((p) => ({
                      ...p,
                      [activeMask.id]: !p[activeMask.id],
                    }))
                  }
                  className="inline-flex items-center gap-1 border border-border bg-card px-2 py-1 font-mono text-[10px] uppercase tracking-wider text-ink hover:border-ink"
                >
                  <HelpCircle className="h-3 w-3" />
                  <span>Indice</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => toggleMaskReveal(activeMask.id)}
                className="inline-flex items-center gap-1 border border-ink bg-ink px-2.5 py-1 font-mono text-[10px] font-bold uppercase tracking-wider text-card hover:bg-ink/90"
              >
                {revealed || revealedIds[activeMask.id] ? (
                  <>
                    <EyeOff className="h-3 w-3" />
                    <span>Masquer</span>
                  </>
                ) : (
                  <>
                    <Eye className="h-3 w-3" />
                    <span>Révéler #{activeMask.index}</span>
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={() => goTarget(-1)}
                className="border border-border bg-card p-1 text-ink hover:border-ink"
                aria-label="Cible précédente"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => goTarget(1)}
                className="border border-border bg-card p-1 text-ink hover:border-ink"
                aria-label="Cible suivante"
              >
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          {hintIds[activeMask.id] && activeMask.hint && (
            <div className="border border-amber/50 bg-[#FEF9E7] px-3 py-1.5 text-xs text-ink">
              <span className="font-mono text-[10px] font-bold uppercase text-amber">
                INDICE :{" "}
              </span>
              {activeMask.hint}
            </div>
          )}

          {(revealed || revealedIds[activeMask.id]) && (
            <div className="border border-forest/50 bg-forest/10 px-3 py-2 text-xs text-ink">
              <p className="font-mono text-xs font-bold text-forest">
                #{activeMask.index} → {activeMask.label}
              </p>
              {activeMask.explanation && (
                <p className="mt-1 text-xs leading-relaxed text-stone">
                  {activeMask.explanation}
                </p>
              )}
            </div>
          )}

          <div className="flex flex-wrap gap-1">
            {masks.map((m, idx) => {
              const isCur = m.id === activeMask.id;
              const isRev = revealed || Boolean(revealedIds[m.id]);
              return (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => {
                    setTargetIdx(idx);
                    setFocusedMaskId(m.id);
                  }}
                  className={`border px-2 py-0.5 font-mono text-[10px] font-bold ${
                    isCur
                      ? "border-ink bg-amber text-ink"
                      : isRev
                      ? "border-forest bg-forest/15 text-forest"
                      : "border-border bg-card text-stone hover:border-ink"
                  }`}
                >
                  #{m.index}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Mode 2: Free Click-to-Reveal Inspection */}
      {mode === "EXPLORE" && inspectedMask && (
        <div className="border border-border bg-paper p-3 text-xs text-ink">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-mono text-[10px] font-bold uppercase tracking-wider text-stone">
              CLIQUEZ SUR LES CACHES DE L&apos;IMAGE POUR RÉVÉLER LIBREMENT
            </span>
            <span className="font-mono text-[10px] text-ink">
              #{inspectedMask.index} sélectionnée
            </span>
          </div>
          {(revealed || revealedIds[inspectedMask.id]) ? (
            <div className="mt-2 border-t border-border pt-2">
              <p className="font-mono text-xs font-bold text-forest">
                #{inspectedMask.index} : {inspectedMask.label}
              </p>
              {inspectedMask.explanation && (
                <p className="mt-1 text-xs text-stone">
                  {inspectedMask.explanation}
                </p>
              )}
            </div>
          ) : inspectedMask.hint ? (
            <p className="mt-2 font-mono text-[10px] text-stone">
              Indice #{inspectedMask.index} : {inspectedMask.hint}
            </p>
          ) : null}
        </div>
      )}

      {/* Mode 3: Typing + Word Bank (Graded Mode) */}
      {mode === "TYPING" && showWordBank && !disabled && !showCorrection && shuffledBank.length > 0 && (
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

      {mode === "TYPING" && (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {masks.map((m) => {
            const val = ansMap[m.id] || "";
            const ok = showCorrection && isLegendMatch(val, m.label || "");

            return (
              <div
                key={m.id}
                className={`flex items-start gap-2 border p-2 ${
                  showCorrection
                    ? ok
                      ? "border-forest bg-forest/10"
                      : "border-carmine bg-carmine/10"
                    : focusedMaskId === m.id
                    ? "border-ink bg-pinned"
                    : "border-border bg-card"
                }`}
              >
                <span className="mt-0.5 flex h-6 w-8 shrink-0 items-center justify-center border border-ink bg-ink font-mono text-xs font-bold text-card">
                  #{m.index}
                </span>
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex items-center gap-1">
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
                    {m.hint && !showCorrection && (
                      <button
                        type="button"
                        title="Afficher l'indice"
                        onClick={() =>
                          setHintIds((p) => ({ ...p, [m.id]: !p[m.id] }))
                        }
                        className="shrink-0 border border-border bg-paper p-1 text-stone hover:border-ink hover:text-ink"
                      >
                        <HelpCircle className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                  {hintIds[m.id] && m.hint && !showCorrection && (
                    <p className="font-mono text-[10px] text-amber">
                      Indice : {m.hint}
                    </p>
                  )}
                  {showCorrection && !ok && (
                    <p className="font-mono text-[10px] font-bold text-forest">
                      Attendu : {m.label}
                    </p>
                  )}
                  {showCorrection && m.explanation && (
                    <p className="text-[11px] leading-snug text-stone">
                      {m.explanation}
                    </p>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
