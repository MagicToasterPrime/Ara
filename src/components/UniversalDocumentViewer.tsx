"use client";

import dynamic from "next/dynamic";
import { useEffect, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Download,
  FileText,
  Film,
  Image as ImageIcon,
  Loader2,
  Maximize2,
  Minimize2,
  Music,
  Presentation,
  Save,
  StickyNote,
  Table2,
  X,
} from "lucide-react";
import { MediaAndTextViewer } from "@/components/viewers/MediaAndTextViewer";
import {
  getFileBadgeLabel,
  getFileKind,
  type FileKind,
} from "@/lib/file-types";

const CustomPdfReader = dynamic(
  () =>
    import("@/components/CustomPdfReader").then((mod) => mod.CustomPdfReader),
  {
    ssr: false,
    loading: () => (
      <div className="flex h-[520px] items-center justify-center border border-ink bg-card font-mono text-xs uppercase tracking-wider text-stone">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
        <span>Chargement du lecteur PDF...</span>
      </div>
    ),
  }
);

const PptxSlideViewer = dynamic(
  () =>
    import("@/components/viewers/PptxSlideViewer").then(
      (mod) => mod.PptxSlideViewer
    ),
  {
    ssr: false,
    loading: () => (
      <div className="flex h-[460px] items-center justify-center bg-paper font-mono text-xs uppercase text-stone">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
        <span>Chargement des diapos...</span>
      </div>
    ),
  }
);

const DocxViewer = dynamic(
  () =>
    import("@/components/viewers/DocxViewer").then((mod) => mod.DocxViewer),
  {
    ssr: false,
    loading: () => (
      <div className="flex h-[460px] items-center justify-center bg-paper font-mono text-xs uppercase text-stone">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
        <span>Chargement du document...</span>
      </div>
    ),
  }
);

const SpreadsheetViewer = dynamic(
  () =>
    import("@/components/viewers/SpreadsheetViewer").then(
      (mod) => mod.SpreadsheetViewer
    ),
  {
    ssr: false,
    loading: () => (
      <div className="flex h-[460px] items-center justify-center bg-paper font-mono text-xs uppercase text-stone">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
        <span>Chargement du tableur...</span>
      </div>
    ),
  }
);

export interface ViewerDocInput {
  id: string;
  title: string;
  fileName: string;
  mimeType: string;
  fileSize: number;
  pageCount: number;
}

interface UniversalDocumentViewerProps {
  document: ViewerDocInput;
  ueId?: string;
  initialPage?: number;
  siblingDocs?: ViewerDocInput[];
  onSelectDoc?: (doc: ViewerDocInput) => void;
  onPageChange?: (page: number, totalPages: number) => void;
  onCreateQuizFromCapture?: (imageDataUrl: string, pageNumber: number) => void;
  onClose: () => void;
}

function kindIcon(kind: FileKind) {
  switch (kind) {
    case "PPTX":
      return <Presentation className="h-3.5 w-3.5 shrink-0" />;
    case "SPREADSHEET":
      return <Table2 className="h-3.5 w-3.5 shrink-0" />;
    case "VIDEO":
      return <Film className="h-3.5 w-3.5 shrink-0" />;
    case "AUDIO":
      return <Music className="h-3.5 w-3.5 shrink-0" />;
    case "IMAGE":
      return <ImageIcon className="h-3.5 w-3.5 shrink-0" />;
    default:
      return <FileText className="h-3.5 w-3.5 shrink-0" />;
  }
}

export function UniversalDocumentViewer({
  document: doc,
  ueId,
  initialPage = 1,
  siblingDocs = [],
  onSelectDoc,
  onPageChange,
  onCreateQuizFromCapture,
  onClose,
}: UniversalDocumentViewerProps) {
  const kind = getFileKind(doc.fileName, doc.mimeType);
  const badge = getFileBadgeLabel(doc.fileName, doc.mimeType);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);
  const [currentUnit, setCurrentUnit] = useState(Math.max(1, initialPage));
  const [noteText, setNoteText] = useState("");
  const [notesMap, setNotesMap] = useState<Record<number, string>>({});
  const [savingNote, setSavingNote] = useState(false);

  const currentSiblingIdx = siblingDocs.findIndex((d) => d.id === doc.id);
  const prevDoc =
    currentSiblingIdx > 0 ? siblingDocs[currentSiblingIdx - 1] : null;
  const nextDoc =
    currentSiblingIdx >= 0 && currentSiblingIdx < siblingDocs.length - 1
      ? siblingDocs[currentSiblingIdx + 1]
      : null;

  useEffect(() => {
    if (kind === "PDF") return;
    let active = true;
    fetch(`/api/documents/${doc.id}/annotations`, { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then(
        (
          data: {
            annotations?: Array<{ pageNumber: number; noteText: string }>;
          } | null
        ) => {
          if (!active || !data?.annotations) return;
          const map: Record<number, string> = {};
          for (const a of data.annotations) {
            map[a.pageNumber] = a.noteText || "";
          }
          setNotesMap(map);
        }
      )
      .catch(() => null);
    return () => {
      active = false;
    };
  }, [doc.id, kind]);

  useEffect(() => {
    setNoteText(notesMap[currentUnit] || "");
  }, [currentUnit, notesMap]);

  async function saveNote() {
    setSavingNote(true);
    try {
      const res = await fetch(`/api/documents/${doc.id}/annotations`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pageNumber: currentUnit,
          isBookmarked: Boolean(noteText.trim()),
          noteText,
          highlights: [],
        }),
      });
      if (res.ok) {
        setNotesMap((prev) => ({ ...prev, [currentUnit]: noteText }));
      }
    } finally {
      setSavingNote(false);
    }
  }

  const siblingNavBar =
    siblingDocs.length > 1 && onSelectDoc ? (
      <div className="flex items-center justify-between border border-b-0 border-ink bg-paper px-3 py-1.5 font-mono text-[10px] uppercase tracking-wider">
        <button
          type="button"
          disabled={!prevDoc}
          onClick={() => prevDoc && onSelectDoc(prevDoc)}
          className="inline-flex items-center gap-1 text-ink hover:underline disabled:opacity-35"
        >
          <ChevronLeft className="h-3 w-3" />
          <span>Fichier préc.</span>
        </button>
        <span className="text-stone">
          {currentSiblingIdx + 1} / {siblingDocs.length}
        </span>
        <button
          type="button"
          disabled={!nextDoc}
          onClick={() => nextDoc && onSelectDoc(nextDoc)}
          className="inline-flex items-center gap-1 text-ink hover:underline disabled:opacity-35"
        >
          <span>Fichier suiv.</span>
          <ChevronRight className="h-3 w-3" />
        </button>
      </div>
    ) : null;

  if (kind === "PDF") {
    return (
      <div>
        {siblingNavBar}
        <CustomPdfReader
          documentId={doc.id}
          ueId={ueId}
          title={doc.title}
          fileName={doc.fileName}
          initialPage={initialPage}
          pageCountHint={doc.pageCount}
          onPageChange={onPageChange}
          onCreateQuizFromCapture={onCreateQuizFromCapture}
          onClose={onClose}
        />
      </div>
    );
  }

  return (
    <div
      className={
        isFullscreen
          ? "fixed inset-3 z-40 flex flex-col border border-ink bg-card"
          : "flex flex-col border border-ink bg-card"
      }
    >
      {siblingNavBar}

      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-ink px-4 py-2 text-card">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {kindIcon(kind)}
          <span className="border border-card/30 px-1.5 py-0.5 font-mono text-[9px] uppercase">
            {badge}
          </span>
          <p className="truncate font-mono text-xs font-semibold uppercase tracking-wider">
            {doc.title}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setNotesOpen((p) => !p)}
            className={`inline-flex items-center gap-1 border px-2 py-1 font-mono text-[10px] uppercase ${
              notesOpen
                ? "border-card bg-card text-ink"
                : "border-card/30 text-card hover:bg-card/10"
            }`}
          >
            <StickyNote className="h-3 w-3" />
            <span>Notes</span>
          </button>

          <a
            href={`/api/files/${doc.id}?download=1`}
            download={doc.fileName}
            className="inline-flex items-center gap-1 border border-card/30 px-2 py-1 font-mono text-[10px] uppercase text-card hover:bg-card/10"
          >
            <Download className="h-3 w-3" />
            <span className="hidden sm:inline">Télécharger</span>
          </a>

          <button
            type="button"
            onClick={() => setIsFullscreen((p) => !p)}
            className="border border-card/30 p-1 text-card hover:bg-card/10"
            title={isFullscreen ? "Réduire" : "Plein écran"}
          >
            {isFullscreen ? (
              <Minimize2 className="h-3.5 w-3.5" />
            ) : (
              <Maximize2 className="h-3.5 w-3.5" />
            )}
          </button>

          <button
            type="button"
            onClick={onClose}
            className="inline-flex items-center gap-1 border border-card/30 px-2 py-1 font-mono text-[10px] uppercase text-card hover:bg-carmine"
          >
            <X className="h-3 w-3" />
            <span>Fermer</span>
          </button>
        </div>
      </div>

      {/* Viewer + Optional Notes Drawer */}
      <div className="grid grid-cols-1 lg:grid-cols-12">
        <div className={notesOpen ? "lg:col-span-9" : "lg:col-span-12"}>
          {kind === "PPTX" ? (
            <PptxSlideViewer
              documentId={doc.id}
              title={doc.title}
              fileName={doc.fileName}
              initialSlide={initialPage}
              onCreateQuizFromCapture={onCreateQuizFromCapture}
              onSlideChange={(slide, total) => {
                setCurrentUnit(slide);
                onPageChange?.(slide, total);
              }}
            />
          ) : kind === "DOCX" ? (
            <DocxViewer documentId={doc.id} fileName={doc.fileName} />
          ) : kind === "SPREADSHEET" ? (
            <SpreadsheetViewer documentId={doc.id} fileName={doc.fileName} />
          ) : (
            <MediaAndTextViewer
              documentId={doc.id}
              ueId={ueId}
              title={doc.title}
              fileName={doc.fileName}
              kind={kind}
              fileSize={doc.fileSize}
              onCreateQuizFromCapture={onCreateQuizFromCapture}
            />
          )}
        </div>

        {notesOpen && (
          <div className="flex flex-col gap-2 border-t border-border bg-card p-3 lg:col-span-3 lg:border-l lg:border-t-0">
            <p className="font-mono text-[10px] font-bold uppercase tracking-wider text-stone">
              Note perso {kind === "PPTX" ? `· Diapo ${currentUnit}` : ""}
            </p>
            <textarea
              rows={8}
              value={noteText}
              onChange={(e) => setNoteText(e.target.value)}
              placeholder="Mes notes..."
              className="w-full flex-1 border border-border bg-paper p-2 text-xs text-ink focus:border-ink focus:outline-none"
            />
            <button
              type="button"
              disabled={savingNote}
              onClick={saveNote}
              className="inline-flex items-center justify-center gap-1 border border-ink bg-ink px-3 py-1.5 font-mono text-[10px] uppercase text-card disabled:opacity-50"
            >
              <Save className="h-3 w-3" />
              <span>{savingNote ? "..." : "Enregistrer"}</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
