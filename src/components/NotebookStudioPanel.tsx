"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useSession } from "next-auth/react";
import {
  AlertTriangle,
  BookOpen,
  FileCode2,
  FileText,
  Globe,
  Image as ImageIcon,
  Layers,
  ListChecks,
  Loader2,
  Lock,
  RefreshCw,
  Sparkles,
  Trash2,
} from "lucide-react";
import { useSpix } from "@/components/SpixContext";
import { StudioArtifactViewer } from "@/components/StudioArtifactViewer";
import { getFileKind, isTextExtractableFile } from "@/lib/file-types";
import {
  extractIllustratedPdfPagesForAi,
  renderPdfPageToDataUrl,
} from "@/lib/pdf-client";
import { requestStudioArtifactStream } from "@/lib/studio-stream-client";
import type {
  PageImageInput,
  StudioArtifactContent,
  StudioArtifactKind,
  StudioSourceRef,
} from "@/lib/studio";

interface StudioDocOption {
  id: string;
  title: string;
  fileName: string;
  mimeType?: string;
  pageCount: number;
  category: string;
}

export interface StudioArtifactRow {
  id: string;
  userId: string;
  ueId: string | null;
  documentId: string | null;
  kind: StudioArtifactKind;
  title: string;
  prompt: string | null;
  contentJson: string;
  isPublic: boolean;
  createdAt: string;
  user: { id: string; name: string };
}

interface NotebookStudioPanelProps {
  ueId: string;
  ueCode: string;
  documents: StudioDocOption[];
  focusDocumentId?: string | null;
  initialArtifactId?: string | null;
  onArtifactsChanged?: () => void;
  onOpenSource?: (source: StudioSourceRef) => void;
}

const KIND_LABELS: Record<StudioArtifactKind, string> = {
  SVG_DIAGRAM: "Schéma SVG",
  FLASHCARDS: "Flashcards",
  QUIZ: "Quiz",
  SUMMARY: "Fiche",
};

const CONTEXT_CHIPS = [
  "Mécanismes",
  "Cas cliniques",
  "Pièges partiel",
  "Images & Races",
  "Schémas à légender",
  "Valeurs clés",
];

export function NotebookStudioPanel({
  ueId,
  ueCode,
  documents,
  focusDocumentId,
  initialArtifactId,
  onArtifactsChanged,
  onOpenSource,
}: NotebookStudioPanelProps) {
  const { data: session } = useSession();
  const { userAiAndSpixEnabled: globalAiEnabled, setUserAiAndSpixEnabled } =
    useSpix();
  const textDocs = useMemo(
    () =>
      documents.filter(
        (d) =>
          isTextExtractableFile(d.fileName, d.mimeType) ||
          getFileKind(d.fileName, d.mimeType) === "IMAGE"
      ),
    [documents]
  );

  const [selectedDocIds, setSelectedDocIds] = useState<string[]>(() =>
    textDocs.map((d) => d.id)
  );
  const [prompt, setPrompt] = useState("");
  const [wantPublic, setWantPublic] = useState(true);
  const [userAiEnabled, setUserAiEnabled] = useState(true);
  const [canEditPublic, setCanEditPublic] = useState(false);
  const [generatingKind, setGeneratingKind] =
    useState<StudioArtifactKind | null>(null);
  const [generatingActionKey, setGeneratingActionKey] = useState<string | null>(
    null
  );
  const [regeneratingId, setRegeneratingId] = useState<string | null>(null);
  const [progressPercent, setProgressPercent] = useState(0);
  const [progressLabel, setProgressLabel] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [autoPublishNotice, setAutoPublishNotice] = useState<string | null>(
    null
  );
  const [aiNotice, setAiNotice] = useState<string | null>(null);

  const [artifacts, setArtifacts] = useState<StudioArtifactRow[]>([]);
  const [publicCoverage, setPublicCoverage] = useState<
    Array<{ documentId: string; kind: string }>
  >([]);
  const [activeArtifact, setActiveArtifact] =
    useState<StudioArtifactRow | null>(null);
  const [artifactDocFilter, setArtifactDocFilter] = useState<"ALL" | "SELECTED">(
    () => (focusDocumentId ? "SELECTED" : "ALL")
  );
  const [loadingList, setLoadingList] = useState(true);

  useEffect(() => {
    if (focusDocumentId && textDocs.some((d) => d.id === focusDocumentId)) {
      setSelectedDocIds([focusDocumentId]);
      setArtifactDocFilter("SELECTED");
      return;
    }
    setSelectedDocIds((prev) =>
      prev.length > 0 ? prev : textDocs.map((d) => d.id)
    );
  }, [textDocs, focusDocumentId]);

  const docTitleById = useMemo(() => {
    const map = new Map<string, string>();
    for (const d of documents) map.set(d.id, d.title);
    return map;
  }, [documents]);

  const fetchArtifacts = useCallback(async () => {
    try {
      const res = await fetch(
        `/api/studio?ueId=${encodeURIComponent(ueId)}`,
        { cache: "no-store" }
      );
      if (!res.ok) return;
      const data = (await res.json()) as {
        artifacts?: StudioArtifactRow[];
        publicCoverage?: Array<{ documentId: string; kind: string }>;
        userAiAndSpixEnabled?: boolean;
        canEditPublic?: boolean;
      };
      const list = data.artifacts || [];
      setArtifacts(list);
      setPublicCoverage(data.publicCoverage || []);
      if (typeof data.userAiAndSpixEnabled === "boolean") {
        setUserAiEnabled(data.userAiAndSpixEnabled);
        setUserAiAndSpixEnabled(data.userAiAndSpixEnabled);
      }
      if (typeof data.canEditPublic === "boolean") {
        setCanEditPublic(data.canEditPublic);
      }
      setActiveArtifact((prev) => {
        if (initialArtifactId) {
          const explicit = list.find((a) => a.id === initialArtifactId);
          if (explicit) return explicit;
        }
        if (focusDocumentId) {
          const match = list.find((a) => a.documentId === focusDocumentId);
          if (match) return match;
        }
        return prev || list[0] || null;
      });
    } finally {
      setLoadingList(false);
    }
  }, [ueId, focusDocumentId, initialArtifactId]);

  useEffect(() => {
    void fetchArtifacts();
  }, [fetchArtifacts]);

  function toggleDoc(docId: string) {
    setSelectedDocIds((prev) =>
      prev.includes(docId)
        ? prev.filter((id) => id !== docId)
        : [...prev, docId]
    );
  }

  function appendContextChip(chip: string) {
    setPrompt((prev) => {
      const current = prev.trim();
      if (current.toLowerCase().includes(chip.toLowerCase())) {
        return prev;
      }
      return current ? `${current}\n• ${chip}` : `• ${chip}`;
    });
  }

  function hasPublicKindForDoc(
    docId: string,
    kind: StudioArtifactKind
  ): boolean {
    return publicCoverage.some(
      (c) => c.documentId === docId && c.kind === kind
    );
  }

  function selectionMissingPublicKind(kind: StudioArtifactKind): boolean {
    return selectedDocIds.some((docId) => !hasPublicKindForDoc(docId, kind));
  }

  const canGenerateAi = userAiEnabled && globalAiEnabled;

  async function handleGenerate(
    kind: StudioArtifactKind,
    visualMode: "AUTO" | "VISUAL_PRIORITY" = "AUTO"
  ) {
    if (generatingKind || !canGenerateAi) return;
    const actionKey =
      kind === "QUIZ" && visualMode === "VISUAL_PRIORITY" ? "QUIZ_VISUAL" : kind;
    setGeneratingKind(kind);
    setGeneratingActionKey(actionKey);
    setProgressPercent(2);
    setProgressLabel(
      visualMode === "VISUAL_PRIORITY"
        ? "Extraction des images & schémas du cours..."
        : "Initialisation de la génération locale..."
    );
    setError(null);
    setAutoPublishNotice(null);
    setAiNotice(null);

    try {
      const pageImagesBase64: PageImageInput[] = [];
      if (kind === "SVG_DIAGRAM" && selectedDocIds.length > 0) {
        const firstDoc = documents.find((d) => d.id === selectedDocIds[0]);
        if (firstDoc && getFileKind(firstDoc.fileName, firstDoc.mimeType) === "PDF") {
          const dataUrl = await renderPdfPageToDataUrl(firstDoc.id, 1, 900);
          if (dataUrl) {
            pageImagesBase64.push({
              pageNumber: 1,
              documentId: firstDoc.id,
              documentTitle: firstDoc.title,
              base64: dataUrl,
            });
          }
        }
      } else if (
        (kind === "QUIZ" || kind === "FLASHCARDS") &&
        selectedDocIds.length > 0
      ) {
        const selectedPdfDocs = documents
          .filter(
            (d) =>
              selectedDocIds.includes(d.id) &&
              getFileKind(d.fileName, d.mimeType) === "PDF"
          )
          .slice(0, 2);
        for (const pdfDoc of selectedPdfDocs) {
          const perDocMax = visualMode === "VISUAL_PRIORITY" ? 4 : 2;
          const captures = await extractIllustratedPdfPagesForAi(
            pdfDoc.id,
            pdfDoc.title,
            perDocMax
          );
          for (const cap of captures) {
            pageImagesBase64.push({
              pageNumber: cap.pageNumber,
              documentId: cap.documentId,
              documentTitle: cap.documentTitle,
              base64: cap.base64,
              pdfTextBoxes: cap.pdfTextBoxes,
            });
          }
        }
      }

      const { ok, status, data } =
        await requestStudioArtifactStream<StudioArtifactRow>(
          {
            kind,
            ueId,
            documentIds: selectedDocIds,
            prompt: prompt.trim() || undefined,
            visualMode,
            isPublic: wantPublic,
            pageImagesBase64,
          },
          (percent, label) => {
            setProgressPercent(percent);
            setProgressLabel(label);
          }
        );

      if (!ok || !data.artifact) {
        if (status === 403 || data.code === "USER_AI_DISABLED") {
          setUserAiEnabled(false);
          setUserAiAndSpixEnabled(false);
        }
        setError(data.error || "Erreur lors de la génération.");
        return;
      }
      if (data.autoPublishedFirst) {
        setAutoPublishNotice(
          `Premier contenu « ${KIND_LABELS[kind]} » créé sur ce cours : automatiquement publié en PUBLIC pour toute la promo !`
        );
      }
      if (data.usedAi === false) {
        setAiNotice(
          "Ollama n'était pas joignable à l'instant : une version de secours extraite du texte a été générée."
        );
      }
      setActiveArtifact(data.artifact);
      await fetchArtifacts();
      onArtifactsChanged?.();
    } finally {
      setGeneratingKind(null);
      setGeneratingActionKey(null);
      setProgressPercent(0);
      setProgressLabel("");
    }
  }

  async function handleTogglePublic(artifact: StudioArtifactRow) {
    const res = await fetch(`/api/studio/${artifact.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ isPublic: !artifact.isPublic }),
    });
    if (res.ok) {
      await fetchArtifacts();
      onArtifactsChanged?.();
    }
  }

  async function handleDelete(id: string) {
    const res = await fetch(`/api/studio/${id}`, { method: "DELETE" });
    if (res.ok) {
      if (activeArtifact?.id === id) setActiveArtifact(null);
      await fetchArtifacts();
      onArtifactsChanged?.();
    }
  }

  async function handleRegenerate(art: StudioArtifactRow) {
    if (generatingKind || regeneratingId || !canGenerateAi) return;
    setRegeneratingId(art.id);
    setProgressPercent(2);
    setProgressLabel("Préparation de la régénération...");
    setError(null);
    setAutoPublishNotice(null);
    setAiNotice(null);

    try {
      const { ok, status, data } =
        await requestStudioArtifactStream<StudioArtifactRow>(
          {
            replaceArtifactId: art.id,
            kind: art.kind,
            ueId,
            documentIds: art.documentId ? [art.documentId] : selectedDocIds,
            prompt: prompt.trim() || art.prompt || undefined,
            isPublic: art.isPublic,
          },
          (percent, label) => {
            setProgressPercent(percent);
            setProgressLabel(label);
          }
        );

      if (!ok || !data.artifact) {
        if (status === 403 || data.code === "USER_AI_DISABLED") {
          setUserAiEnabled(false);
          setUserAiAndSpixEnabled(false);
        }
        setError(data.error || "Erreur lors de la régénération.");
        return;
      }
      if (data.usedAi === false) {
        setAiNotice(
          "Ollama n'était pas joignable : version générée via l'extracteur structuré de notions et valeurs."
        );
      }
      setActiveArtifact(data.artifact);
      await fetchArtifacts();
      onArtifactsChanged?.();
    } finally {
      setRegeneratingId(null);
      setProgressPercent(0);
      setProgressLabel("");
    }
  }

  let parsedContent: StudioArtifactContent | null = null;
  if (activeArtifact) {
    try {
      parsedContent = JSON.parse(
        activeArtifact.contentJson
      ) as StudioArtifactContent;
    } catch {
      parsedContent = null;
    }
  }

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
      {/* Left 4 Columns: Sources Selector & History */}
      <aside className="space-y-4 lg:col-span-4">
        {/* Source Documents Checkboxes */}
        <div className="border border-border bg-card">
          <div className="flex items-center justify-between border-b border-border bg-paper px-4 py-2.5">
            <span className="font-mono text-xs font-semibold uppercase tracking-wider text-ink">
              Sources ({selectedDocIds.length}/{textDocs.length})
            </span>
            <button
              type="button"
              onClick={() =>
                setSelectedDocIds(
                  selectedDocIds.length === textDocs.length
                    ? []
                    : textDocs.map((d) => d.id)
                )
              }
              className="font-mono text-[10px] uppercase tracking-wider text-badge-text hover:underline"
            >
              {selectedDocIds.length === textDocs.length
                ? "Aucune"
                : "Toutes"}
            </button>
          </div>

          {textDocs.length === 0 ? (
            <div className="p-4 font-mono text-xs text-stone">
              Aucun document texte (PDF, PPTX, DOCX, MD).
            </div>
          ) : (
            <div className="max-h-60 divide-y divide-border overflow-y-auto">
              {textDocs.map((doc) => {
                const checked = selectedDocIds.includes(doc.id);
                const hasSummary = hasPublicKindForDoc(doc.id, "SUMMARY");
                const hasCards = hasPublicKindForDoc(doc.id, "FLASHCARDS");
                const hasQuiz = hasPublicKindForDoc(doc.id, "QUIZ");
                return (
                  <label
                    key={doc.id}
                    className={`flex cursor-pointer items-start gap-2.5 px-3.5 py-2.5 text-xs transition-colors ${
                      checked ? "bg-pinned" : "bg-card hover:bg-paper"
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleDoc(doc.id)}
                      className="mt-0.5 accent-ink"
                    />
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-semibold text-ink">
                        {doc.title}
                      </p>
                      <p className="font-mono text-[10px] uppercase text-stone">
                        {doc.fileName} · {doc.pageCount} P.
                      </p>
                      <div className="mt-1 flex flex-wrap gap-1 font-mono text-[9px] uppercase tracking-wider">
                        <span
                          className={`border px-1.5 py-0.5 ${
                            hasSummary
                              ? "border-forest/40 bg-forest/10 text-forest"
                              : "border-border bg-paper text-stone"
                          }`}
                        >
                          FICHE {hasSummary ? "✓" : "· NUIT"}
                        </span>
                        <span
                          className={`border px-1.5 py-0.5 ${
                            hasCards
                              ? "border-forest/40 bg-forest/10 text-forest"
                              : "border-border bg-paper text-stone"
                          }`}
                        >
                          CARTES {hasCards ? "✓" : "· NUIT"}
                        </span>
                        <span
                          className={`border px-1.5 py-0.5 ${
                            hasQuiz
                              ? "border-forest/40 bg-forest/10 text-forest"
                              : "border-border bg-paper text-stone"
                          }`}
                        >
                          QUIZ {hasQuiz ? "✓" : "· NUIT"}
                        </span>
                      </div>
                    </div>
                  </label>
                );
              })}
            </div>
          )}
        </div>

        {/* Saved Artifacts History */}
        {(() => {
          const filteredArtifacts =
            artifactDocFilter === "SELECTED" && selectedDocIds.length > 0
              ? artifacts.filter(
                  (a) => a.documentId && selectedDocIds.includes(a.documentId)
                )
              : artifacts;

          return (
        <div className="border border-border bg-card">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-paper px-4 py-2.5">
            <span className="font-mono text-xs font-semibold uppercase tracking-wider text-ink">
              PRODUCTIONS ({filteredArtifacts.length})
            </span>
            <div className="flex border border-border bg-card font-mono text-[9px] uppercase">
              <button
                type="button"
                onClick={() => setArtifactDocFilter("ALL")}
                className={`px-2 py-0.5 ${
                  artifactDocFilter === "ALL"
                    ? "bg-ink font-semibold text-card"
                    : "text-stone hover:text-ink"
                }`}
              >
                Toutes
              </button>
              <button
                type="button"
                onClick={() => setArtifactDocFilter("SELECTED")}
                className={`px-2 py-0.5 ${
                  artifactDocFilter === "SELECTED"
                    ? "bg-ink font-semibold text-card"
                    : "text-stone hover:text-ink"
                }`}
              >
                Sources
              </button>
            </div>
          </div>

          {loadingList ? (
            <div className="p-4 font-mono text-xs text-stone">
              CHARGEMENT...
            </div>
          ) : filteredArtifacts.length === 0 ? (
            <div className="p-4 font-mono text-xs text-stone">
              {artifacts.length > 0
                ? "Aucune production liée aux sources cochées."
                : `Aucune production pour ${ueCode}. Générez à droite.`}
            </div>
          ) : (
            <div className="max-h-80 divide-y divide-border overflow-y-auto">
              {filteredArtifacts.map((art) => {
                const isActive = activeArtifact?.id === art.id;
                const isMine =
                  art.userId === session?.user?.id ||
                  session?.user?.globalRole === "YEAR_ADMIN";
                const linkedTitle = art.documentId
                  ? docTitleById.get(art.documentId)
                  : null;
                return (
                  <div
                    key={art.id}
                    className={`p-3 ${isActive ? "bg-pinned" : "bg-card"}`}
                  >
                    <button
                      type="button"
                      onClick={() => setActiveArtifact(art)}
                      className="block w-full text-left"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="bg-badge-bg px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase tracking-wider text-badge-text">
                          {KIND_LABELS[art.kind] || art.kind}
                        </span>
                        <span className="font-mono text-[9px] uppercase text-stone">
                          {art.isPublic ? "PUBLIC" : "PRIVÉ"}
                        </span>
                      </div>
                      <p className="mt-1 truncate text-xs font-bold text-ink">
                        {art.title}
                      </p>
                      <p className="truncate font-mono text-[10px] text-stone">
                        {linkedTitle ? `${linkedTitle} · ` : ""}
                        PAR {art.user.name}
                      </p>
                    </button>

                    {isMine && (
                      <div className="mt-2 flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          disabled={
                            !canGenerateAi || Boolean(generatingKind || regeneratingId)
                          }
                          onClick={() => handleRegenerate(art)}
                          className="inline-flex items-center gap-1 border border-border bg-paper px-2 py-0.5 font-mono text-[9px] uppercase text-ink hover:border-ink disabled:opacity-50"
                          title={
                            canGenerateAi
                              ? "Régénérer avec le nouveau moteur IA"
                              : "Génération IA désactivée par l'administration"
                          }
                        >
                          <RefreshCw
                            className={`h-2.5 w-2.5 ${
                              regeneratingId === art.id ? "animate-spin" : ""
                            }`}
                          />
                          <span>
                            {regeneratingId === art.id
                              ? "GÉNÉRATION..."
                              : "REGÉNÉRER"}
                          </span>
                        </button>
                        <button
                          type="button"
                          onClick={() => handleTogglePublic(art)}
                          className="inline-flex items-center gap-1 border border-border bg-paper px-2 py-0.5 font-mono text-[9px] uppercase text-ink hover:border-ink"
                        >
                          {art.isPublic ? (
                            <>
                              <Lock className="h-2.5 w-2.5" />
                              <span>PASSER PRIVÉ</span>
                            </>
                          ) : (
                            <>
                              <Globe className="h-2.5 w-2.5" />
                              <span>PARTAGER À {ueCode}</span>
                            </>
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDelete(art.id)}
                          className="border border-border bg-paper p-1 text-stone hover:border-carmine hover:text-carmine"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
          );
        })()}
      </aside>

      {/* Right 8 Columns: Generator Bar + Active Viewer */}
      <section className="space-y-4 lg:col-span-8">
        <div
          className="border border-border bg-card p-4"
          style={{ borderTop: "3px solid #3B7A57" }}
        >
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Sparkles className="h-4 w-4 text-ink" />
              <span className="font-mono text-xs font-bold uppercase tracking-wider text-ink">
                Studio IA
              </span>
            </div>
            <span className="font-mono text-[10px] uppercase tracking-wider text-stone">
              {selectedDocIds.length} source{selectedDocIds.length > 1 ? "s" : ""}
            </span>
          </div>

          {!canGenerateAi && (
            <div className="mb-3 flex items-center gap-2 border border-carmine/40 bg-carmine/10 px-3 py-2 font-mono text-[11px] text-ink">
              <AlertTriangle className="h-4 w-4 shrink-0 text-carmine" />
              <span>Génération IA désactivée par l&apos;admin.</span>
            </div>
          )}

          {error && (
            <div className="mb-3 border border-carmine/40 bg-carmine/10 px-3 py-2 font-mono text-xs text-carmine">
              {error}
            </div>
          )}

          {autoPublishNotice && (
            <div
              className="ara-animate-in mb-3 border border-forest bg-forest/10 px-3 py-2 font-mono text-xs text-forest"
              style={{ borderLeft: "3px solid #3B7A57" }}
            >
              {autoPublishNotice}
            </div>
          )}

          {aiNotice && (
            <div className="mb-3 border border-amber/60 bg-amber/10 px-3 py-2 font-mono text-xs text-ink">
              {aiNotice}
            </div>
          )}

          <div className="mb-3 space-y-2 border border-border bg-paper p-3">
            <label className="block font-mono text-[10px] font-bold uppercase tracking-wider text-ink">
              Cibler un point (optionnel)
            </label>
            <textarea
              rows={2}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="Ex : compensation acido-basique, pièges carpe/tarse..."
              className="w-full border border-border bg-card px-3 py-2 text-sm text-ink placeholder:text-stone focus:border-ink focus:outline-none"
            />
            <div className="flex flex-wrap gap-1.5">
              {CONTEXT_CHIPS.map((chip) => (
                <button
                  key={chip}
                  type="button"
                  onClick={() => appendContextChip(chip)}
                  className="border border-border bg-card px-2 py-0.5 font-mono text-[9px] uppercase tracking-wider text-stone transition-colors hover:border-ink hover:bg-pinned hover:text-ink"
                >
                  + {chip}
                </button>
              ))}
            </div>
          </div>

          <div className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
            <label className="flex cursor-pointer items-center gap-2 font-mono text-[10px] uppercase tracking-wider text-ink">
              <input
                type="checkbox"
                checked={wantPublic}
                onChange={(e) => setWantPublic(e.target.checked)}
                className="h-3.5 w-3.5 accent-ink"
              />
              <span>Partager à {ueCode}</span>
            </label>
          </div>

          {(generatingKind || regeneratingId) && (
            <div className="mb-3 space-y-2 border border-amber/60 bg-pinned p-3">
              <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[10px] font-semibold uppercase tracking-wider text-ink">
                <span className="inline-flex items-center gap-1.5">
                  <Loader2 className="h-3 w-3 animate-spin text-amber" />
                  <span>
                    {progressLabel ||
                      "Lecture du polycopié et génération IA locale en cours..."}
                  </span>
                </span>
                <span>{progressPercent}%</span>
              </div>
              <div className="h-2 w-full border border-border bg-card">
                <div
                  className="h-full bg-amber transition-all duration-300"
                  style={{
                    width: `${Math.max(4, Math.min(100, progressPercent))}%`,
                  }}
                />
              </div>
            </div>
          )}

          <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
            <button
              type="button"
              disabled={
                !canGenerateAi ||
                Boolean(generatingKind) ||
                selectedDocIds.length === 0
              }
              onClick={() => handleGenerate("QUIZ", "AUTO")}
              className="flex flex-col items-center justify-center gap-1 border border-ink bg-ink px-3 py-2.5 font-mono text-[10px] uppercase tracking-wider text-card hover:bg-ink/90 disabled:opacity-50"
            >
              <span className="inline-flex items-center gap-1.5">
                {generatingActionKey === "QUIZ" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <ListChecks className="h-3.5 w-3.5" />
                )}
                <span>Quiz</span>
              </span>
              <span className="text-[8px] opacity-80">
                {selectionMissingPublicKind("QUIZ")
                  ? "Public"
                  : wantPublic
                  ? "Public"
                  : "Privé"}
              </span>
            </button>

            <button
              type="button"
              disabled={
                !canGenerateAi ||
                Boolean(generatingKind) ||
                selectedDocIds.length === 0
              }
              onClick={() => handleGenerate("QUIZ", "VISUAL_PRIORITY")}
              title="Extraire photos & schémas à légender en quiz complet"
              className="flex flex-col items-center justify-center gap-1 border border-amber bg-amber/15 px-3 py-2.5 font-mono text-[10px] uppercase tracking-wider text-ink hover:bg-amber/25 disabled:opacity-50"
            >
              <span className="inline-flex items-center gap-1.5">
                {generatingActionKey === "QUIZ_VISUAL" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-amber" />
                ) : (
                  <ImageIcon className="h-3.5 w-3.5 text-amber" />
                )}
                <span>Quiz Visuel</span>
              </span>
              <span className="text-[8px] text-stone">Images &amp; Schémas</span>
            </button>

            <button
              type="button"
              disabled={
                !canGenerateAi ||
                Boolean(generatingKind) ||
                selectedDocIds.length === 0
              }
              onClick={() => handleGenerate("FLASHCARDS")}
              className="flex flex-col items-center justify-center gap-1 border border-border bg-paper px-3 py-2.5 font-mono text-[10px] uppercase tracking-wider text-ink hover:border-ink hover:bg-pinned disabled:opacity-50"
            >
              <span className="inline-flex items-center gap-1.5">
                {generatingActionKey === "FLASHCARDS" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Layers className="h-3.5 w-3.5" />
                )}
                <span>Flashcards</span>
              </span>
              <span
                className={`text-[8px] ${
                  selectionMissingPublicKind("FLASHCARDS")
                    ? "text-forest"
                    : "text-stone"
                }`}
              >
                {selectionMissingPublicKind("FLASHCARDS") || wantPublic
                  ? "Public"
                  : "Privé"}
              </span>
            </button>

            <button
              type="button"
              disabled={
                !canGenerateAi ||
                Boolean(generatingKind) ||
                selectedDocIds.length === 0
              }
              onClick={() => handleGenerate("SUMMARY")}
              className="flex flex-col items-center justify-center gap-1 border border-border bg-paper px-3 py-2.5 font-mono text-[10px] uppercase tracking-wider text-ink hover:border-ink hover:bg-pinned disabled:opacity-50"
            >
              <span className="inline-flex items-center gap-1.5">
                {generatingActionKey === "SUMMARY" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <BookOpen className="h-3.5 w-3.5" />
                )}
                <span>Fiche</span>
              </span>
              <span
                className={`text-[8px] ${
                  selectionMissingPublicKind("SUMMARY")
                    ? "text-forest"
                    : "text-stone"
                }`}
              >
                {selectionMissingPublicKind("SUMMARY") || wantPublic
                  ? "Public"
                  : "Privé"}
              </span>
            </button>

            <button
              type="button"
              disabled={
                !canGenerateAi ||
                Boolean(generatingKind) ||
                selectedDocIds.length === 0
              }
              onClick={() => handleGenerate("SVG_DIAGRAM")}
              className="flex flex-col items-center justify-center gap-1 border border-border bg-paper px-3 py-2.5 font-mono text-[10px] uppercase tracking-wider text-ink hover:border-ink hover:bg-pinned disabled:opacity-50"
            >
              <span className="inline-flex items-center gap-1.5">
                {generatingActionKey === "SVG_DIAGRAM" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <FileCode2 className="h-3.5 w-3.5" />
                )}
                <span>Schéma SVG</span>
              </span>
              <span
                className={`text-[8px] ${
                  selectionMissingPublicKind("SVG_DIAGRAM")
                    ? "text-forest"
                    : "text-stone"
                }`}
              >
                {selectionMissingPublicKind("SVG_DIAGRAM") || wantPublic
                  ? "Public"
                  : "Privé"}
              </span>
            </button>
          </div>
        </div>

        {/* Active Viewer */}
        {activeArtifact && parsedContent ? (
          <div className="space-y-2">
            {(activeArtifact.userId === session?.user?.id ||
              session?.user?.globalRole === "YEAR_ADMIN") && (
              <div className="flex flex-wrap items-center justify-between gap-2 border border-border bg-paper px-3 py-1.5">
                <span className="font-mono text-[10px] uppercase tracking-wider text-stone">
                  {activeArtifact.isPublic
                    ? "VERSION PUBLIQUE (PROMO)"
                    : "VERSION PRIVÉE CUSTOM"}{" "}
                  · PAR {activeArtifact.user.name}
                </span>
                <button
                  type="button"
                  disabled={
                    !canGenerateAi || Boolean(generatingKind || regeneratingId)
                  }
                  onClick={() => handleRegenerate(activeArtifact)}
                  className="inline-flex items-center gap-1.5 border border-ink bg-card px-2.5 py-1 font-mono text-[10px] font-semibold uppercase tracking-wider text-ink hover:bg-pinned disabled:opacity-50"
                >
                  <RefreshCw
                    className={`h-3 w-3 ${
                      regeneratingId === activeArtifact.id
                        ? "animate-spin"
                        : ""
                    }`}
                  />
                  <span>
                    {regeneratingId === activeArtifact.id
                      ? "RÉGÉNÉRATION EN COURS..."
                      : "REGÉNÉRER CE CONTENU"}
                  </span>
                </button>
              </div>
            )}
            <StudioArtifactViewer
              key={activeArtifact.id}
              artifactId={activeArtifact.id}
              ueId={ueId}
              ueCode={ueCode}
              documentId={activeArtifact.documentId}
              title={activeArtifact.title}
              content={parsedContent}
              canEdit={Boolean(
                canEditPublic ||
                  activeArtifact.userId === session?.user?.id ||
                  session?.user?.globalRole === "YEAR_ADMIN"
              )}
              onArtifactUpdated={(nextContent, nextTitle) => {
                const nextJson = JSON.stringify(nextContent);
                const resolvedTitle = nextTitle || activeArtifact.title;
                setActiveArtifact((prev) =>
                  prev && prev.id === activeArtifact.id
                    ? { ...prev, title: resolvedTitle, contentJson: nextJson }
                    : prev
                );
                setArtifacts((prev) =>
                  prev.map((item) =>
                    item.id === activeArtifact.id
                      ? { ...item, title: resolvedTitle, contentJson: nextJson }
                      : item
                  )
                );
              }}
              onOpenSource={onOpenSource}
            />
          </div>
        ) : (
          <div className="border border-border bg-card p-10 text-center">
            <FileText className="mx-auto mb-3 h-6 w-6 text-stone" />
            <p className="font-mono text-xs font-bold uppercase tracking-wider text-ink">
              Studio {ueCode}
            </p>
            <p className="mx-auto mt-1 text-xs text-stone">
              Sélectionnez des sources à gauche puis lancez une génération.
            </p>
          </div>
        )}
      </section>
    </div>
  );
}
