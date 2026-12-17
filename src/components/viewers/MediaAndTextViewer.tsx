"use client";

import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import {
  Camera,
  Download,
  File as FileIcon,
  ImagePlus,
  Loader2,
  PenTool,
  RotateCcw,
  RotateCw,
  Search,
  Sparkles,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { useSpix } from "@/components/SpixContext";
import { getFileExtension, type FileKind } from "@/lib/file-types";

interface MediaAndTextViewerProps {
  documentId: string;
  ueId?: string;
  title: string;
  fileName: string;
  kind: FileKind;
  fileSize: number;
  onCreateQuizFromCapture?: (imageDataUrl: string, pageNumber: number) => void;
}

const SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2];

export function MediaAndTextViewer({
  documentId,
  ueId,
  title,
  fileName,
  kind,
  fileSize,
  onCreateQuizFromCapture,
}: MediaAndTextViewerProps) {
  const { triggerSpixImagePrompt, userAiAndSpixEnabled } = useSpix();

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  const [speed, setSpeed] = useState<number>(1);
  const [mediaError, setMediaError] = useState<boolean>(false);
  const [capturedUrl, setCapturedUrl] = useState<string | null>(null);
  const [sendingToWb, setSendingToWb] = useState(false);
  const [wbCreated, setWbCreated] = useState<{ id: string; title: string } | null>(
    null
  );

  // Image zoom & background
  const [imgZoom, setImgZoom] = useState<number>(100);
  const [darkBg, setDarkBg] = useState<boolean>(false);

  // Text content
  const ext = getFileExtension(fileName);
  const isMarkdown = ext === "md" || ext === "markdown";
  const [textContent, setTextContent] = useState<string>("");
  const [textLoading, setTextLoading] = useState<boolean>(kind === "TEXT");
  const [textFilter, setTextFilter] = useState<string>("");
  const [mdRawMode, setMdRawMode] = useState<boolean>(false);

  const fileUrl = `/api/files/${documentId}`;

  useEffect(() => {
    setMediaError(false);
    setCapturedUrl(null);
    setWbCreated(null);
  }, [documentId]);

  useEffect(() => {
    if (videoRef.current) videoRef.current.playbackRate = speed;
    if (audioRef.current) audioRef.current.playbackRate = speed;
  }, [speed]);

  useEffect(() => {
    if (kind !== "TEXT") return;
    let active = true;
    setTextLoading(true);
    fetch(fileUrl, { cache: "force-cache" })
      .then((res) => (res.ok ? res.text() : ""))
      .then((txt) => {
        if (active) setTextContent(txt);
      })
      .finally(() => {
        if (active) setTextLoading(false);
      });
    return () => {
      active = false;
    };
  }, [fileUrl, kind]);

  function seekBy(deltaSec: number) {
    const el = videoRef.current || audioRef.current;
    if (!el) return;
    el.currentTime = Math.max(0, el.currentTime + deltaSec);
  }

  function captureVideoFrame() {
    const v = videoRef.current;
    if (!v || v.videoWidth === 0 || v.videoHeight === 0) return;
    const canvas = document.createElement("canvas");
    canvas.width = v.videoWidth;
    canvas.height = v.videoHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
    setCapturedUrl(canvas.toDataURL("image/png"));
    setWbCreated(null);
  }

  async function sendImageToWhiteboard(dataUrl: string) {
    if (sendingToWb) return;
    setSendingToWb(true);
    try {
      const res = await fetch("/api/whiteboards", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: `${title.slice(0, 28)} · Visuel`,
          ueId: ueId || null,
          isPublic: false,
        }),
      });
      if (!res.ok) return;
      const data = (await res.json()) as {
        whiteboard?: { id: string; title: string };
      };
      if (!data.whiteboard) return;

      const dims = await new Promise<{ w: number; h: number }>((resolve) => {
        const img = new Image();
        img.onload = () => {
          const maxW = 540;
          const sc = img.width > maxW ? maxW / img.width : 1;
          resolve({
            w: Math.round(img.width * sc),
            h: Math.round(img.height * sc),
          });
        };
        img.onerror = () => resolve({ w: 420, h: 300 });
        img.src = dataUrl;
      });

      const snapshot = {
        version: 2,
        background: "DOTS",
        elements: [
          {
            id: `el-media-${Date.now()}`,
            type: "image",
            x: 100,
            y: 80,
            width: dims.w,
            height: dims.h,
            dataUrl,
            caption: fileName,
            strokeColor: "#1A1A1A",
            fillColor: "#FCFBF9",
            strokeWidth: 1.5,
            dash: "solid",
            opacity: 1,
          },
        ],
      };

      await fetch(`/api/whiteboards/${data.whiteboard.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ snapshotData: JSON.stringify(snapshot) }),
      });

      setWbCreated(data.whiteboard);
    } finally {
      setSendingToWb(false);
    }
  }

  async function convertImageElementToDataUrl(): Promise<string | null> {
    if (capturedUrl) return capturedUrl;
    try {
      const res = await fetch(fileUrl);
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

  const filteredLines = useMemo(() => {
    if (kind !== "TEXT") return [];
    const lines = textContent.split(/\r?\n/);
    const q = textFilter.trim().toLowerCase();
    if (!q) return lines;
    return lines.filter((l) => l.toLowerCase().includes(q));
  }, [kind, textContent, textFilter]);

  if (kind === "VIDEO") {
    return (
      <div className="bg-ink text-card">
        {mediaError ? (
          <div className="bg-paper p-8 text-center text-ink">
            <p className="font-mono text-xs uppercase text-carmine">
              Format vidéo non décodable par ce navigateur.
            </p>
            <a
              href={`${fileUrl}?download=1`}
              download={fileName}
              className="mt-4 inline-flex items-center gap-1.5 border border-ink bg-ink px-4 py-2 font-mono text-xs uppercase tracking-wider text-card"
            >
              <Download className="h-3.5 w-3.5" />
              <span>Télécharger ({fileName})</span>
            </a>
          </div>
        ) : (
          <div className="flex flex-col">
            <video
              ref={videoRef}
              src={fileUrl}
              controls
              playsInline
              preload="metadata"
              onError={() => setMediaError(true)}
              className="max-h-[560px] w-full bg-black"
            />
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-paper px-4 py-2 text-ink">
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => seekBy(-10)}
                  className="inline-flex items-center gap-1 border border-border bg-card px-2 py-1 font-mono text-[10px] hover:border-ink"
                >
                  <RotateCcw className="h-3 w-3" />
                  <span>10s</span>
                </button>
                <button
                  type="button"
                  onClick={() => seekBy(10)}
                  className="inline-flex items-center gap-1 border border-border bg-card px-2 py-1 font-mono text-[10px] hover:border-ink"
                >
                  <RotateCw className="h-3 w-3" />
                  <span>10s</span>
                </button>
                <div className="flex items-center gap-0.5 border border-border bg-card p-0.5">
                  {SPEEDS.map((s) => (
                    <button
                      key={s}
                      type="button"
                      onClick={() => setSpeed(s)}
                      className={`px-1.5 py-0.5 font-mono text-[10px] ${
                        speed === s ? "bg-ink text-card" : "text-stone hover:text-ink"
                      }`}
                    >
                      {s}×
                    </button>
                  ))}
                </div>
              </div>

              <button
                type="button"
                onClick={captureVideoFrame}
                className="inline-flex items-center gap-1.5 border border-ink bg-card px-2.5 py-1 font-mono text-[10px] uppercase tracking-wider text-ink hover:bg-pinned"
              >
                <Camera className="h-3 w-3" />
                <span>Capturer écran</span>
              </button>
            </div>

            {capturedUrl && (
              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border bg-pinned p-3 text-ink">
                <div className="flex items-center gap-3">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={capturedUrl}
                    alt="Capture vidéo"
                    className="h-16 border border-ink object-contain bg-white"
                  />
                  <div className="flex flex-wrap gap-1.5">
                    {userAiAndSpixEnabled && (
                      <button
                        type="button"
                        onClick={() =>
                          triggerSpixImagePrompt({
                            imageDataUrl: capturedUrl,
                            pageNumber: 1,
                            prompt: `Explique cette capture du cours vidéo "${title}".`,
                          })
                        }
                        className="inline-flex items-center gap-1 border border-ink bg-ink px-2.5 py-1 font-mono text-[10px] uppercase text-card"
                      >
                        <Sparkles className="h-3 w-3" />
                        <span>Spix</span>
                      </button>
                    )}
                    {onCreateQuizFromCapture && (
                      <button
                        type="button"
                        onClick={() => onCreateQuizFromCapture(capturedUrl, 1)}
                        className="inline-flex items-center gap-1 border border-border bg-card px-2.5 py-1 font-mono text-[10px] uppercase text-ink hover:border-ink"
                      >
                        <ImagePlus className="h-3 w-3" />
                        <span>Quiz légende</span>
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={sendingToWb}
                      onClick={() => sendImageToWhiteboard(capturedUrl)}
                      className="inline-flex items-center gap-1 border border-border bg-card px-2.5 py-1 font-mono text-[10px] uppercase text-ink hover:border-ink"
                    >
                      <PenTool className="h-3 w-3" />
                      <span>{sendingToWb ? "..." : "Tableau blanc"}</span>
                    </button>
                    {wbCreated && (
                      <Link
                        href={`/whiteboard/${wbCreated.id}`}
                        className="border border-forest bg-forest/10 px-2.5 py-1 font-mono text-[10px] text-forest"
                      >
                        Ouvrir {wbCreated.title} →
                      </Link>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setCapturedUrl(null)}
                  className="font-mono text-[10px] uppercase text-stone hover:text-ink"
                >
                  Fermer
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  if (kind === "AUDIO") {
    return (
      <div className="space-y-4 bg-paper p-6">
        <audio
          ref={audioRef}
          src={fileUrl}
          controls
          preload="metadata"
          className="w-full"
        />
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => seekBy(-10)}
            className="inline-flex items-center gap-1 border border-border bg-card px-2.5 py-1 font-mono text-[10px]"
          >
            <RotateCcw className="h-3 w-3" />
            <span>-10s</span>
          </button>
          <button
            type="button"
            onClick={() => seekBy(10)}
            className="inline-flex items-center gap-1 border border-border bg-card px-2.5 py-1 font-mono text-[10px]"
          >
            <RotateCw className="h-3 w-3" />
            <span>+10s</span>
          </button>
          <div className="flex items-center gap-0.5 border border-border bg-card p-0.5">
            {SPEEDS.map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => setSpeed(s)}
                className={`px-2 py-0.5 font-mono text-[10px] ${
                  speed === s ? "bg-ink text-card" : "text-stone hover:text-ink"
                }`}
              >
                {s}×
              </button>
            ))}
          </div>
        </div>
      </div>
    );
  }

  if (kind === "IMAGE") {
    return (
      <div className="flex flex-col bg-paper">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setImgZoom((z) => Math.max(40, z - 20))}
              className="border border-border bg-card p-1 hover:border-ink"
            >
              <ZoomOut className="h-3.5 w-3.5" />
            </button>
            <span className="px-1 font-mono text-[11px]">{imgZoom}%</span>
            <button
              type="button"
              onClick={() => setImgZoom((z) => Math.min(240, z + 20))}
              className="border border-border bg-card p-1 hover:border-ink"
            >
              <ZoomIn className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setDarkBg((p) => !p)}
              className="border border-border bg-card px-2 py-1 font-mono text-[10px] uppercase"
            >
              {darkBg ? "Fond clair" : "Fond sombre"}
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {userAiAndSpixEnabled && (
              <button
                type="button"
                onClick={async () => {
                  const dataUrl = await convertImageElementToDataUrl();
                  if (dataUrl) {
                    triggerSpixImagePrompt({
                      imageDataUrl: dataUrl,
                      pageNumber: 1,
                      prompt: `Explique ce schéma ou cette image ("${title}").`,
                    });
                  }
                }}
                className="inline-flex items-center gap-1 border border-ink bg-ink px-2.5 py-1 font-mono text-[10px] uppercase text-card"
              >
                <Sparkles className="h-3 w-3" />
                <span>Spix</span>
              </button>
            )}
            {onCreateQuizFromCapture && (
              <button
                type="button"
                onClick={async () => {
                  const dataUrl = await convertImageElementToDataUrl();
                  if (dataUrl) onCreateQuizFromCapture(dataUrl, 1);
                }}
                className="inline-flex items-center gap-1 border border-border bg-card px-2.5 py-1 font-mono text-[10px] uppercase hover:border-ink"
              >
                <ImagePlus className="h-3 w-3" />
                <span>Quiz légende</span>
              </button>
            )}
            <button
              type="button"
              disabled={sendingToWb}
              onClick={async () => {
                const dataUrl = await convertImageElementToDataUrl();
                if (dataUrl) await sendImageToWhiteboard(dataUrl);
              }}
              className="inline-flex items-center gap-1 border border-border bg-card px-2.5 py-1 font-mono text-[10px] uppercase hover:border-ink"
            >
              <PenTool className="h-3 w-3" />
              <span>{sendingToWb ? "..." : "Tableau blanc"}</span>
            </button>
            {wbCreated && (
              <Link
                href={`/whiteboard/${wbCreated.id}`}
                className="border border-forest bg-forest/10 px-2 py-1 font-mono text-[10px] text-forest"
              >
                Ouvrir →
              </Link>
            )}
          </div>
        </div>

        <div
          className={`flex max-h-[600px] items-center justify-center overflow-auto p-4 ${
            darkBg ? "bg-ink" : "bg-paper"
          }`}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={fileUrl}
            alt={title}
            style={{ width: `${imgZoom}%`, maxWidth: "none" }}
            className="max-h-[540px] object-contain"
          />
        </div>
      </div>
    );
  }

  if (kind === "TEXT") {
    const renderInlineMd = (raw: string): ReactNode => {
      const parts = raw.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
      return parts.map((part, idx) => {
        if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
          return (
            <strong key={idx} className="font-bold text-ink">
              {part.slice(2, -2)}
            </strong>
          );
        }
        if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
          return (
            <code
              key={idx}
              className="border border-border bg-paper px-1 py-0.5 font-mono text-[12px] text-ink"
            >
              {part.slice(1, -1)}
            </code>
          );
        }
        return <Fragment key={idx}>{part}</Fragment>;
      });
    };

    const renderMarkdownBlocks = (src: string): ReactNode => {
      const lines = src.split(/\r?\n/);
      const elements: ReactNode[] = [];
      let inCode = false;
      let codeBuf: string[] = [];
      let listBuf: string[] = [];

      const flushList = (keyBase: number) => {
        if (listBuf.length === 0) return;
        elements.push(
          <ul key={`ul-${keyBase}`} className="list-disc space-y-1 pl-5 text-sm text-ink">
            {listBuf.map((item, idx) => (
              <li key={idx}>{renderInlineMd(item)}</li>
            ))}
          </ul>
        );
        listBuf = [];
      };

      lines.forEach((line, idx) => {
        const trimmed = line.trim();
        if (trimmed.startsWith("```")) {
          flushList(idx);
          if (!inCode) {
            inCode = true;
            codeBuf = [];
          } else {
            inCode = false;
            elements.push(
              <pre
                key={`code-${idx}`}
                className="overflow-x-auto border border-border bg-paper p-3 font-mono text-xs text-ink"
              >
                {codeBuf.join("\n")}
              </pre>
            );
            codeBuf = [];
          }
          return;
        }
        if (inCode) {
          codeBuf.push(line);
          return;
        }
        if (/^[-*]\s+/.test(trimmed)) {
          listBuf.push(trimmed.replace(/^[-*]\s+/, ""));
          return;
        }
        flushList(idx);

        if (!trimmed) return;
        if (trimmed.startsWith("### ")) {
          elements.push(
            <h3 key={`h3-${idx}`} className="pt-2 text-sm font-bold text-ink">
              {renderInlineMd(trimmed.slice(4))}
            </h3>
          );
        } else if (trimmed.startsWith("## ")) {
          elements.push(
            <h2
              key={`h2-${idx}`}
              className="border-b border-border pt-3 pb-1 text-base font-bold text-ink"
            >
              {renderInlineMd(trimmed.slice(3))}
            </h2>
          );
        } else if (trimmed.startsWith("# ")) {
          elements.push(
            <h1
              key={`h1-${idx}`}
              className="border-b border-ink pb-1.5 text-lg font-bold text-ink"
            >
              {renderInlineMd(trimmed.slice(2))}
            </h1>
          );
        } else {
          elements.push(
            <p key={`p-${idx}`} className="text-sm leading-relaxed text-ink">
              {renderInlineMd(trimmed)}
            </p>
          );
        }
      });
      flushList(lines.length);
      return elements;
    };

    const showFormattedMd = isMarkdown && !mdRawMode && !textFilter.trim();

    return (
      <div className="flex flex-col bg-paper">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2">
          <div className="relative w-56">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3 w-3 -translate-y-1/2 text-stone" />
            <input
              type="text"
              value={textFilter}
              onChange={(e) => setTextFilter(e.target.value)}
              placeholder="Rechercher..."
              className="w-full border border-border bg-card py-1 pl-7 pr-2 text-xs text-ink focus:border-ink focus:outline-none"
            />
          </div>
          {isMarkdown && (
            <button
              type="button"
              onClick={() => setMdRawMode((p) => !p)}
              className="border border-border bg-card px-2.5 py-1 font-mono text-[10px] uppercase tracking-wider text-ink hover:border-ink"
            >
              {mdRawMode ? "Rendu" : "Brut"}
            </button>
          )}
        </div>
        {textLoading ? (
          <div className="flex h-48 items-center justify-center font-mono text-xs text-stone">
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            <span>Chargement...</span>
          </div>
        ) : showFormattedMd ? (
          <div className="max-h-[580px] space-y-2.5 overflow-auto bg-card p-6">
            {textContent.trim() ? (
              renderMarkdownBlocks(textContent)
            ) : (
              <p className="font-mono text-xs text-stone">Fichier vide.</p>
            )}
          </div>
        ) : (
          <pre className="max-h-[580px] overflow-auto whitespace-pre-wrap bg-card p-6 font-sans text-sm leading-relaxed text-ink">
            {filteredLines.join("\n") || "Fichier vide."}
          </pre>
        )}
      </div>
    );
  }

  const sizeMb =
    fileSize < 1024 * 1024
      ? `${Math.max(1, Math.round(fileSize / 1024))} Ko`
      : `${(fileSize / (1024 * 1024)).toFixed(1)} Mo`;

  return (
    <div className="flex flex-col items-center justify-center gap-3 bg-paper p-10 text-center">
      <FileIcon className="h-8 w-8 text-stone" />
      <p className="text-sm font-bold text-ink">{fileName}</p>
      <p className="font-mono text-xs text-stone">{sizeMb}</p>
      {kind === "LEGACY_OFFICE" && (
        <p className="max-w-md text-xs text-stone">
          Ancien format binaire Office : téléchargez-le ou convertissez en .docx/.pptx pour la lecture directe.
        </p>
      )}
      <a
        href={`${fileUrl}?download=1`}
        download={fileName}
        className="inline-flex items-center gap-1.5 border border-ink bg-ink px-4 py-2 font-mono text-xs uppercase tracking-wider text-card hover:bg-ink/90"
      >
        <Download className="h-3.5 w-3.5" />
        <span>Télécharger</span>
      </a>
    </div>
  );
}
