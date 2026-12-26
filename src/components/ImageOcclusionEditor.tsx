"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  FileText,
  ImagePlus,
  Loader2,
  MousePointerClick,
  Sparkles,
  Trash2,
} from "lucide-react";
import { getByokHeaders } from "@/lib/byok-client";
import { getFileKind } from "@/lib/file-types";
import {
  extractPdfPageTextBoxes,
  renderPdfPageToDataUrl,
} from "@/lib/pdf-client";
import type { OcclusionMask } from "@/lib/quiz-types";

export interface PdfPickerDoc {
  id: string;
  title: string;
  fileName: string;
  mimeType?: string;
  pageCount: number;
}

interface ExtractedDocImgThumb {
  id: string;
  pageNumber: number;
  imageFileName: string;
  imageUrl: string;
  slideTitle: string;
  contextText: string;
}

interface ImageOcclusionEditorProps {
  documents: PdfPickerDoc[];
  imageDataUrl: string;
  imageUrl?: string;
  masks: OcclusionMask[];
  sourceDocId?: string;
  sourcePageNumber?: number;
  autoDetectOnMount?: boolean;
  onSuggestedPrompt?: (prompt: string) => void;
  onChange: (next: {
    imageDataUrl: string;
    imageUrl?: string;
    masks: OcclusionMask[];
    sourceDocId?: string;
    sourcePageNumber?: number;
  }) => void;
}

function resizeImageFileToDataUrl(
  file: File,
  maxWidth = 1100
): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const scale = Math.min(1, maxWidth / img.width);
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(img.width * scale));
        canvas.height = Math.max(1, Math.round(img.height * scale));
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          resolve(String(reader.result || ""));
          return;
        }
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL("image/jpeg", 0.85));
      };
      img.onerror = () => reject(new Error("Image invalide"));
      img.src = String(reader.result || "");
    };
    reader.onerror = () => reject(new Error("Lecture image impossible"));
    reader.readAsDataURL(file);
  });
}

export function ImageOcclusionEditor({
  documents,
  imageDataUrl,
  imageUrl,
  masks,
  sourceDocId,
  sourcePageNumber,
  autoDetectOnMount = false,
  onSuggestedPrompt,
  onChange,
}: ImageOcclusionEditorProps) {
  const compatibleDocs = documents.filter((d) => {
    const k = getFileKind(d.fileName, d.mimeType);
    return k === "PDF" || k === "IMAGE" || k === "PPTX" || k === "DOCX";
  });

  const [selectedDocId, setSelectedDocId] = useState<string>(
    sourceDocId || compatibleDocs[0]?.id || ""
  );
  const [pdfPage, setPdfPage] = useState<number>(sourcePageNumber || 1);
  const [capturingPdf, setCapturingPdf] = useState(false);
  const [extractedThumbs, setExtractedThumbs] = useState<
    ExtractedDocImgThumb[]
  >([]);
  const [loadingThumbs, setLoadingThumbs] = useState(false);
  const [autoDetecting, setAutoDetecting] = useState(false);
  const [detectInfo, setDetectInfo] = useState<string | null>(null);
  const [previewMasksOpaque, setPreviewMasksOpaque] = useState(true);
  const autoTriggeredRef = useRef(false);

  // Drag rectangle drawing state
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [dragStart, setDragStart] = useState<{ x: number; y: number } | null>(
    null
  );
  const [dragCurrent, setDragCurrent] = useState<{
    x: number;
    y: number;
  } | null>(null);

  useEffect(() => {
    if (!selectedDocId && compatibleDocs.length > 0) {
      setSelectedDocId(compatibleDocs[0].id);
    }
  }, [compatibleDocs, selectedDocId]);

  const activeDoc = compatibleDocs.find((d) => d.id === selectedDocId);
  const activeKind = activeDoc
    ? getFileKind(activeDoc.fileName, activeDoc.mimeType)
    : "PDF";
  const activeIsPdf = activeKind === "PDF";
  const activeIsImage = activeKind === "IMAGE";

  useEffect(() => {
    if (!selectedDocId || activeIsImage) {
      setExtractedThumbs([]);
      return;
    }
    let active = true;
    setLoadingThumbs(true);
    fetch(`/api/documents/${selectedDocId}/images`, { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { images?: ExtractedDocImgThumb[] } | null) => {
        if (active) {
          setExtractedThumbs(data?.images || []);
        }
      })
      .catch(() => {
        if (active) setExtractedThumbs([]);
      })
      .finally(() => {
        if (active) setLoadingThumbs(false);
      });
    return () => {
      active = false;
    };
  }, [selectedDocId, activeIsImage]);

  const displayedSrc = imageUrl || imageDataUrl;

  const handleAutoDetectMasks = useCallback(async () => {
    if (!displayedSrc || autoDetecting) return;
    setAutoDetecting(true);
    setDetectInfo(null);
    try {
      let pdfTextBoxes;
      if (sourceDocId && sourcePageNumber && !imageUrl) {
        pdfTextBoxes = await extractPdfPageTextBoxes(
          sourceDocId,
          sourcePageNumber
        );
      }

      const imgUrlMatch = imageUrl
        ? /^\/api\/documents\/([^/]+)\/images\/([^/?]+)/.exec(imageUrl)
        : null;

      const thumbMeta = imageUrl
        ? extractedThumbs.find((t) => t.imageUrl === imageUrl)
        : undefined;

      const res = await fetch("/api/ai/occlusion", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...getByokHeaders(),
        },
        body: JSON.stringify({
          ...(imgUrlMatch
            ? {
                documentId: imgUrlMatch[1],
                imageFileName: imgUrlMatch[2],
              }
            : { imageDataUrl }),
          pdfTextBoxes,
          slideTitle: thumbMeta?.slideTitle,
          contextText: thumbMeta?.contextText,
          useAiRefinement: true,
        }),
      });

      if (!res.ok) {
        setDetectInfo("Détection impossible sur cette image.");
        return;
      }

      const data = (await res.json()) as {
        masks?: OcclusionMask[];
        suggestedPrompt?: string;
        usedVisionAi?: boolean;
      };

      const detected = Array.isArray(data.masks) ? data.masks : [];
      if (detected.length === 0) {
        setDetectInfo("Aucun texte détecté — tracez les caches à la souris.");
        return;
      }

      onChange({
        imageDataUrl,
        imageUrl,
        masks: detected,
        sourceDocId,
        sourcePageNumber,
      });
      if (data.suggestedPrompt) {
        onSuggestedPrompt?.(data.suggestedPrompt);
      }
      setDetectInfo(
        `${detected.length} cache${detected.length > 1 ? "s" : ""} généré${
          detected.length > 1 ? "s" : ""
        }${data.usedVisionAi ? " (OCR + Vision IA)" : " (OCR)"}`
      );
    } finally {
      setAutoDetecting(false);
    }
  }, [
    displayedSrc,
    autoDetecting,
    sourceDocId,
    sourcePageNumber,
    imageUrl,
    extractedThumbs,
    imageDataUrl,
    onChange,
    onSuggestedPrompt,
  ]);

  useEffect(() => {
    if (
      autoDetectOnMount &&
      !autoTriggeredRef.current &&
      displayedSrc &&
      masks.length === 0
    ) {
      autoTriggeredRef.current = true;
      void handleAutoDetectMasks();
    }
  }, [autoDetectOnMount, displayedSrc, masks.length, handleAutoDetectMasks]);

  async function handleCaptureDocSource() {
    if (!selectedDocId || capturingPdf) return;
    setCapturingPdf(true);
    setDetectInfo(null);
    try {
      if (activeIsImage) {
        const res = await fetch(`/api/files/${selectedDocId}`);
        if (res.ok) {
          const blob = await res.blob();
          const dataUrl = await resizeImageFileToDataUrl(
            new File([blob], activeDoc?.fileName || "image.png", {
              type: blob.type,
            })
          );
          if (dataUrl) {
            onChange({
              imageDataUrl: dataUrl,
              imageUrl: undefined,
              masks: [],
              sourceDocId: selectedDocId,
              sourcePageNumber: 1,
            });
          }
        }
        return;
      }

      if (activeIsPdf) {
        const dataUrl = await renderPdfPageToDataUrl(
          selectedDocId,
          pdfPage,
          1050
        );
        if (dataUrl) {
          onChange({
            imageDataUrl: dataUrl,
            imageUrl: undefined,
            masks: [],
            sourceDocId: selectedDocId,
            sourcePageNumber: pdfPage,
          });
        }
      } else if (extractedThumbs.length > 0) {
        const first = extractedThumbs[0];
        onChange({
          imageDataUrl: "",
          imageUrl: first.imageUrl,
          masks: [],
          sourceDocId: selectedDocId,
          sourcePageNumber: first.pageNumber,
        });
      }
    } finally {
      setCapturingPdf(false);
    }
  }

  async function handleUploadImage(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const dataUrl = await resizeImageFileToDataUrl(file);
      setDetectInfo(null);
      onChange({
        imageDataUrl: dataUrl,
        imageUrl: undefined,
        masks: [],
        sourceDocId: undefined,
        sourcePageNumber: undefined,
      });
    } catch {
      // Ignore invalid image
    }
  }

  function getRelativeCoords(e: React.PointerEvent<HTMLDivElement>) {
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0 || rect.height === 0) {
      return { x: 0, y: 0 };
    }
    const x = Math.max(
      0,
      Math.min(100, ((e.clientX - rect.left) / rect.width) * 100)
    );
    const y = Math.max(
      0,
      Math.min(100, ((e.clientY - rect.top) / rect.height) * 100)
    );
    return { x, y };
  }

  function handlePointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (!displayedSrc) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const pt = getRelativeCoords(e);
    setDragStart(pt);
    setDragCurrent(pt);
  }

  function handlePointerMove(e: React.PointerEvent<HTMLDivElement>) {
    if (!dragStart) return;
    setDragCurrent(getRelativeCoords(e));
  }

  function handlePointerUp() {
    if (!dragStart || !dragCurrent) {
      setDragStart(null);
      setDragCurrent(null);
      return;
    }

    const x = Math.min(dragStart.x, dragCurrent.x);
    const y = Math.min(dragStart.y, dragCurrent.y);
    const w = Math.abs(dragCurrent.x - dragStart.x);
    const h = Math.abs(dragCurrent.y - dragStart.y);

    setDragStart(null);
    setDragCurrent(null);

    if (w < 2 || h < 1.5) return;

    const nextIndex = masks.length + 1;
    const newMask: OcclusionMask = {
      id: `mask-${Date.now()}-${nextIndex}`,
      index: nextIndex,
      xPercent: Number(x.toFixed(2)),
      yPercent: Number(y.toFixed(2)),
      wPercent: Number(w.toFixed(2)),
      hPercent: Number(h.toFixed(2)),
      label: "",
    };

    onChange({
      imageDataUrl,
      imageUrl,
      masks: [...masks, newMask],
      sourceDocId,
      sourcePageNumber,
    });
  }

  function updateMaskLabel(id: string, label: string) {
    onChange({
      imageDataUrl,
      imageUrl,
      masks: masks.map((m) => (m.id === id ? { ...m, label } : m)),
      sourceDocId,
      sourcePageNumber,
    });
  }

  function removeMask(id: string) {
    const filtered = masks
      .filter((m) => m.id !== id)
      .map((m, idx) => ({ ...m, index: idx + 1 }));
    onChange({
      imageDataUrl,
      imageUrl,
      masks: filtered,
      sourceDocId,
      sourcePageNumber,
    });
  }

  const draftRect =
    dragStart && dragCurrent
      ? {
          x: Math.min(dragStart.x, dragCurrent.x),
          y: Math.min(dragStart.y, dragCurrent.y),
          w: Math.abs(dragCurrent.x - dragStart.x),
          h: Math.abs(dragCurrent.y - dragStart.y),
        }
      : null;

  return (
    <div className="space-y-4 border border-border bg-paper p-4">
      {/* Step A: Pick Image Source */}
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <div className="border border-border bg-card p-3">
          <p className="mb-2 flex items-center gap-1.5 font-mono text-[10px] font-bold uppercase tracking-wider text-ink">
            <FileText className="h-3.5 w-3.5" />
            <span>1A. Depuis un cours (PDF / PPTX / DOCX / Image)</span>
          </p>
          {compatibleDocs.length === 0 ? (
            <p className="font-mono text-[10px] text-stone">
              Aucun document compatible.
            </p>
          ) : (
            <div className="space-y-2">
              <select
                value={selectedDocId}
                onChange={(e) => {
                  setSelectedDocId(e.target.value);
                  setPdfPage(1);
                }}
                className="w-full border border-border bg-paper px-2.5 py-1.5 text-xs text-ink focus:border-ink focus:outline-none"
              >
                {compatibleDocs.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.title} ({d.pageCount} p.)
                  </option>
                ))}
              </select>

              <div className="flex items-center justify-between gap-2">
                {activeIsPdf ? (
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setPdfPage((p) => Math.max(1, p - 1))}
                      disabled={pdfPage <= 1}
                      className="border border-border bg-paper p-1 text-ink disabled:opacity-40"
                    >
                      <ChevronLeft className="h-3.5 w-3.5" />
                    </button>
                    <span className="px-2 font-mono text-[11px] uppercase text-ink">
                      P. {pdfPage} / {activeDoc?.pageCount || 1}
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        setPdfPage((p) =>
                          Math.min(activeDoc?.pageCount || 1, p + 1)
                        )
                      }
                      disabled={pdfPage >= (activeDoc?.pageCount || 1)}
                      className="border border-border bg-paper p-1 text-ink disabled:opacity-40"
                    >
                      <ChevronRight className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ) : (
                  <span className="font-mono text-[10px] uppercase text-stone">
                    {activeKind}
                  </span>
                )}

                <button
                  type="button"
                  disabled={
                    capturingPdf ||
                    (!activeIsPdf && !activeIsImage && extractedThumbs.length === 0)
                  }
                  onClick={handleCaptureDocSource}
                  className="inline-flex items-center gap-1 border border-ink bg-ink px-3 py-1.5 font-mono text-[10px] uppercase tracking-wider text-card hover:bg-ink/90 disabled:opacity-50"
                >
                  {capturingPdf && (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  )}
                  <span>{activeIsPdf ? "Capturer page" : "Charger"}</span>
                </button>
              </div>

              {/* Extracted course thumbnails strip */}
              {loadingThumbs ? (
                <p className="font-mono text-[10px] text-stone">
                  Extraction des images...
                </p>
              ) : (
                extractedThumbs.length > 0 && (
                  <div className="space-y-1 pt-1">
                    <p className="font-mono text-[9px] uppercase tracking-wider text-stone">
                      Images extraites ({extractedThumbs.length}) :
                    </p>
                    <div className="flex gap-1.5 overflow-x-auto pb-1">
                      {extractedThumbs.map((th) => (
                        <button
                          key={th.id}
                          type="button"
                          onClick={() => {
                            setDetectInfo(null);
                            onChange({
                              imageDataUrl: "",
                              imageUrl: th.imageUrl,
                              masks: [],
                              sourceDocId: selectedDocId,
                              sourcePageNumber: th.pageNumber,
                            });
                          }}
                          title={th.slideTitle || `Page ${th.pageNumber}`}
                          className={`relative h-12 w-16 shrink-0 overflow-hidden border bg-white ${
                            imageUrl === th.imageUrl
                              ? "border-2 border-amber"
                              : "border-border hover:border-ink"
                          }`}
                        >
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img
                            src={th.imageUrl}
                            alt={th.slideTitle || `P.${th.pageNumber}`}
                            className="h-full w-full object-cover"
                          />
                          <span className="absolute bottom-0 right-0 bg-ink/80 px-1 font-mono text-[8px] text-card">
                            p.{th.pageNumber}
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                )
              )}
            </div>
          )}
        </div>

        {/* Source 2: Local Image File */}
        <div className="border border-border bg-card p-3">
          <p className="mb-2 flex items-center gap-1.5 font-mono text-[10px] font-bold uppercase tracking-wider text-ink">
            <ImagePlus className="h-3.5 w-3.5" />
            <span>1B. Ou importer une image</span>
          </p>
          <input
            type="file"
            accept="image/*"
            onChange={handleUploadImage}
            className="w-full border border-border bg-paper px-2 py-1.5 font-mono text-xs text-ink"
          />
          <p className="mt-1.5 font-mono text-[10px] text-stone">
            Compression auto · Détection IA des légendes disponible.
          </p>
        </div>
      </div>

      {/* Step B: Draw or Auto-Detect Occlusion Rectangles */}
      {displayedSrc && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 border border-border bg-card px-3 py-2">
            <span className="inline-flex items-center gap-1.5 font-mono text-[10px] font-bold uppercase tracking-wider text-ink">
              <MousePointerClick className="h-3.5 w-3.5 text-amber" />
              <span>
                2. Caches ({masks.length}) — cliquez-glissez ou auto-détectez
              </span>
            </span>

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                disabled={autoDetecting}
                onClick={() => void handleAutoDetectMasks()}
                className="inline-flex items-center gap-1.5 border border-ink bg-ink px-2.5 py-1 font-mono text-[10px] font-semibold uppercase tracking-wider text-card hover:bg-ink/90 disabled:opacity-50"
              >
                {autoDetecting ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Sparkles className="h-3 w-3 text-amber" />
                )}
                <span>
                  {autoDetecting ? "Détection..." : "Auto-masquer texte (IA)"}
                </span>
              </button>

              <button
                type="button"
                onClick={() => setPreviewMasksOpaque((p) => !p)}
                className="inline-flex items-center gap-1 border border-border bg-paper px-2.5 py-1 font-mono text-[10px] uppercase tracking-wider text-ink hover:border-ink"
              >
                {previewMasksOpaque ? (
                  <>
                    <Eye className="h-3 w-3" />
                    <span>Voir dessous</span>
                  </>
                ) : (
                  <>
                    <EyeOff className="h-3 w-3" />
                    <span>Masquer</span>
                  </>
                )}
              </button>
            </div>
          </div>

          {detectInfo && (
            <p className="font-mono text-[10px] uppercase tracking-wider text-forest">
              {detectInfo}
            </p>
          )}

          <div className="flex justify-center overflow-auto border border-border bg-[#ECEAE3] p-3">
            <div
              ref={stageRef}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              className="relative inline-block max-w-full cursor-crosshair select-none border border-ink bg-white"
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={displayedSrc}
                alt="Planche à légender"
                draggable={false}
                className="block max-h-[540px] w-auto max-w-full"
              />

              {masks.map((mask) => (
                <div
                  key={mask.id}
                  style={{
                    left: `${mask.xPercent}%`,
                    top: `${mask.yPercent}%`,
                    width: `${mask.wPercent}%`,
                    height: `${mask.hPercent}%`,
                  }}
                  className={`pointer-events-none absolute flex items-center justify-center border-2 border-amber font-mono text-xs font-bold ${
                    previewMasksOpaque
                      ? "bg-ink text-card"
                      : "bg-ink/25 text-ink"
                  }`}
                >
                  #{mask.index}
                </div>
              ))}

              {draftRect && (
                <div
                  style={{
                    left: `${draftRect.x}%`,
                    top: `${draftRect.y}%`,
                    width: `${draftRect.w}%`,
                    height: `${draftRect.h}%`,
                  }}
                  className="pointer-events-none absolute border-2 border-dashed border-carmine bg-amber/30"
                />
              )}
            </div>
          </div>

          {/* Step C: Enter Expected Legends for each Mask */}
          {masks.length > 0 && (
            <div className="border border-border bg-card p-3">
              <p className="mb-2 font-mono text-[10px] font-bold uppercase tracking-wider text-stone">
                3. Légendes attendues :
              </p>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {masks.map((mask) => (
                  <div
                    key={mask.id}
                    className="flex items-center gap-2 border border-border bg-paper p-2"
                  >
                    <span className="flex h-6 w-8 shrink-0 items-center justify-center border border-ink bg-ink font-mono text-xs font-bold text-card">
                      #{mask.index}
                    </span>
                    <input
                      type="text"
                      value={mask.label}
                      onChange={(e) => updateMaskLabel(mask.id, e.target.value)}
                      placeholder={`Légende #${mask.index}...`}
                      className="min-w-0 flex-1 border border-border bg-card px-2.5 py-1 text-xs text-ink focus:border-ink focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => removeMask(mask.id)}
                      title="Supprimer ce cache"
                      className="text-stone hover:text-carmine"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
