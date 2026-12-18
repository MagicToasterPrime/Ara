"use client";

import { useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  FolderUp,
  Loader2,
  X,
} from "lucide-react";
import { CLASS_LEVELS, type ClassLevel } from "@/lib/class-levels";
import {
  detectCommonRootFolder,
  extractFilesFromDataTransfer,
  extractFilesFromFileList,
  parseUeNameFromFolder,
  runConcurrentUploadQueue,
  type ScannedFileItem,
} from "@/lib/folder-upload";

interface ExistingUeOption {
  id: string;
  code: string;
  title: string;
  classLevel?: string;
}

interface BulkUeImportModalProps {
  isOpen: boolean;
  isYearAdmin: boolean;
  defaultClassLevel: string;
  existingUes: ExistingUeOption[];
  onClose: () => void;
  onCompleted: () => Promise<void> | void;
}

interface QueueItem extends ScannedFileItem {
  status: "pending" | "uploading" | "done" | "error";
  phase?: "uploading" | "processing";
  loadedBytes: number;
  errorMessage?: string;
}

const COLORS = ["#D99B26", "#3D6B99", "#3B7A57", "#C83E4D", "#1F7A8C", "#6E3B7A"];

function formatSize(bytes: number): string {
  if (bytes <= 0) return "0 o";
  if (bytes < 1024) return `${bytes} o`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} Ko`;
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} Go`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} Mo`;
}

export function BulkUeImportModal({
  isOpen,
  isYearAdmin,
  defaultClassLevel,
  existingUes,
  onClose,
  onCompleted,
}: BulkUeImportModalProps) {
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const [mode, setMode] = useState<"NEW" | "EXISTING">(
    isYearAdmin ? "NEW" : "EXISTING"
  );
  const [targetUeId, setTargetUeId] = useState(existingUes[0]?.id || "");
  const [code, setCode] = useState("");
  const [title, setTitle] = useState("");
  const [classLevel, setClassLevel] = useState<ClassLevel>(
    (CLASS_LEVELS.includes(defaultClassLevel as ClassLevel)
      ? defaultClassLevel
      : "VET2") as ClassLevel
  );
  const [semester, setSemester] = useState("S1");
  const [accentColor, setAccentColor] = useState("#D99B26");
  const [category, setCategory] = useState<"OFFICIAL_COURSE" | "STUDENT_NOTE">(
    isYearAdmin ? "OFFICIAL_COURSE" : "STUDENT_NOTE"
  );

  const [items, setItems] = useState<QueueItem[]>([]);
  const [scanErrors, setScanErrors] = useState<Array<{ path: string; reason: string }>>([]);
  const [isDragOver, setIsDragOver] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [createdUeId, setCreatedUeId] = useState<string | null>(null);
  const [doneSummary, setDoneSummary] = useState<{
    succeeded: number;
    failed: number;
  } | null>(null);

  const commonRoot = useMemo(() => detectCommonRootFolder(items), [items]);

  const folderTreeSummary = useMemo(() => {
    const map = new Map<string, number>();
    for (const it of items) {
      const segs =
        mode === "NEW" && commonRoot
          ? it.relativeFolderSegments.slice(1)
          : it.relativeFolderSegments;
      const key = segs.length > 0 ? segs.join(" / ") : "Racine";
      map.set(key, (map.get(key) || 0) + 1);
    }
    return Array.from(map.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  }, [items, mode, commonRoot]);

  const totalBytes = useMemo(
    () => items.reduce((s, i) => s + i.file.size, 0),
    [items]
  );
  const loadedBytes = useMemo(
    () =>
      items.reduce(
        (s, i) => s + (i.status === "done" ? i.file.size : i.loadedBytes || 0),
        0
      ),
    [items]
  );
  const failedItems = useMemo(
    () => items.filter((i) => i.status === "error"),
    [items]
  );

  const activeItems = useMemo(
    () => items.filter((i) => i.status === "uploading"),
    [items]
  );

  const pct =
    totalBytes > 0 ? Math.min(100, Math.round((loadedBytes / totalBytes) * 100)) : 0;

  if (!isOpen) return null;

  function loadScanned(
    scanned: ScannedFileItem[],
    errorsList: Array<{ path: string; reason: string }> = []
  ) {
    setScanErrors(errorsList);
    if (scanned.length === 0) {
      if (errorsList.length > 0) {
        setError(
          `${errorsList.length} fichier(s) illisible(s) ou introuvable(s) lors de la lecture du dossier.`
        );
      }
      return;
    }
    setError(null);
    setDoneSummary(null);
    setCreatedUeId(null);

    const queue: QueueItem[] = scanned.map((s) => ({
      ...s,
      status: s.file.size === 0 ? "error" : "pending",
      loadedBytes: 0,
      errorMessage: s.file.size === 0 ? "Fichier vide (0 octet)" : undefined,
    }));
    setItems(queue);

    const root = detectCommonRootFolder(queue);
    if (root && !title.trim() && !code.trim()) {
      const parsed = parseUeNameFromFolder(root);
      setCode(parsed.code);
      setTitle(parsed.title);
    }
  }

  async function handleDrop(e: React.DragEvent<HTMLDivElement>) {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(false);
    if (running || !e.dataTransfer) return;
    try {
      const { entries, errors } = await extractFilesFromDataTransfer(e.dataTransfer);
      loadScanned(entries, errors);
    } catch (err) {
      setError(
        err instanceof Error
          ? `Erreur lecture dossier : ${err.message}`
          : "Impossible de lire le dossier déposé."
      );
    }
  }

  async function handleImport(e: React.FormEvent) {
    e.preventDefault();
    if (running || items.length === 0) return;
    setError(null);
    setDoneSummary(null);

    let ueId = targetUeId;

    if (mode === "NEW") {
      if (!code.trim() || !title.trim()) {
        setError("Code et titre requis.");
        return;
      }
    } else if (!ueId) {
      setError("Sélectionnez une UE.");
      return;
    }

    setRunning(true);
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      if (mode === "NEW") {
        const createRes = await fetch("/api/ues", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            code: code.trim().toUpperCase(),
            title: title.trim(),
            description: "",
            semester,
            classLevel,
            accentColor,
            skipDefaultChapter: true,
          }),
        });
        const createData = (await createRes.json().catch(() => ({}))) as {
          ue?: { id: string };
          error?: string;
        };
        if (!createRes.ok || !createData.ue?.id) {
          setError(createData.error || "Impossible de créer l'UE.");
          return;
        }
        ueId = createData.ue.id;
      }

      setCreatedUeId(ueId);

      const getSegments = (it: QueueItem) => {
        const base =
          mode === "NEW" && commonRoot
            ? it.relativeFolderSegments.slice(1)
            : it.relativeFolderSegments;
        return base.map((s) => s.trim()).filter(Boolean);
      };

      const toSend = items.filter((i) => i.status === "pending" || i.status === "error");
      const folderPaths = toSend
        .map(getSegments)
        .filter((segs) => segs.length > 0);
      const needRootFallback = toSend.some((it) => getSegments(it).length === 0);

      const treeRes = await fetch(`/api/ues/${ueId}/tree`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          folderPaths,
          baseParentId: null,
          needRootFallback,
        }),
      });
      if (!treeRes.ok) {
        setError("Erreur lors de la création de l'arborescence.");
        return;
      }
      const treeData = (await treeRes.json()) as {
        pathMap: Record<string, string>;
        rootChapterId: string | null;
      };

      const res = await runConcurrentUploadQueue({
        items: toSend,
        resolveChapterId: (item) => {
          const key = getSegments(item).join("/");
          return (key && treeData.pathMap[key]) || treeData.rootChapterId || "";
        },
        category,
        signal: controller.signal,
        onItemUpdate: (id, patch) => {
          setItems((prev) =>
            prev.map((it) => (it.id === id ? { ...it, ...patch } : it))
          );
        },
      });

      setDoneSummary({ succeeded: res.succeeded, failed: res.failed });
      await onCompleted();
    } catch (err) {
      setError(
        err instanceof Error && err.message
          ? `Erreur durant l'import : ${err.message}`
          : "Erreur réseau durant l'import."
      );
    } finally {
      setRunning(false);
      abortRef.current = null;
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-ink/55 p-4"
      onClick={() => {
        if (!running) onClose();
      }}
    >
      <div
        className="ara-animate-in flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden border border-ink bg-card"
        style={{ borderTop: "3px solid #D99B26" }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-border bg-paper px-5 py-3">
          <div className="flex items-center gap-2">
            <FolderUp className="h-4 w-4 text-ink" />
            <h2 className="font-mono text-xs font-bold uppercase tracking-wider text-ink">
              Importer une UE (dossier complet)
            </h2>
          </div>
          <button
            type="button"
            onClick={() => {
              if (running) abortRef.current?.abort();
              else onClose();
            }}
            className="text-stone hover:text-ink"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleImport} className="flex-1 space-y-4 overflow-y-auto p-5">
          {isYearAdmin && (
            <div className="grid grid-cols-2 border border-border bg-paper">
              <button
                type="button"
                disabled={running}
                onClick={() => setMode("NEW")}
                className={`py-2 font-mono text-[11px] uppercase tracking-wider ${
                  mode === "NEW" ? "bg-ink font-semibold text-card" : "text-stone"
                }`}
              >
                Nouvelle UE
              </button>
              <button
                type="button"
                disabled={running}
                onClick={() => setMode("EXISTING")}
                className={`py-2 font-mono text-[11px] uppercase tracking-wider ${
                  mode === "EXISTING"
                    ? "bg-ink font-semibold text-card"
                    : "text-stone"
                }`}
              >
                UE existante
              </button>
            </div>
          )}

          {error && (
            <div className="flex items-center gap-2 border border-carmine/40 bg-carmine/10 px-3 py-2 font-mono text-xs text-carmine">
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {/* Folder Picker */}
          <div
            onDragEnter={(e) => {
              e.preventDefault();
              setIsDragOver(true);
            }}
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragOver(true);
            }}
            onDragLeave={(e) => {
              e.preventDefault();
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setIsDragOver(false);
              }
            }}
            onDrop={handleDrop}
            onClick={() => {
              if (!running) folderInputRef.current?.click();
            }}
            className={`cursor-pointer border-2 border-dashed px-4 py-6 text-center transition-colors ${
              isDragOver ? "border-ink bg-pinned" : "border-border bg-paper"
            }`}
          >
            <FolderUp className="mx-auto mb-2 h-6 w-6 text-ink" />
            <p className="font-mono text-xs font-semibold uppercase tracking-wider text-ink">
              Glissez le dossier de l&apos;UE ou cliquez ici
            </p>
            <p className="mt-1 font-mono text-[10px] uppercase text-stone">
              Arborescence conservée · Multi-formats supportés
            </p>
            <input
              ref={folderInputRef}
              type="file"
              multiple
              // eslint-disable-next-line react/no-unknown-property
              {...({ webkitdirectory: "", directory: "" } as Record<string, string>)}
              className="hidden"
              onChange={(e) => {
                if (e.target.files?.length) {
                  const { entries } = extractFilesFromFileList(e.target.files);
                  loadScanned(entries);
                  e.target.value = "";
                }
              }}
            />
          </div>

          {/* UE Config */}
          {mode === "NEW" ? (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block font-mono text-[10px] uppercase text-stone">
                  Code UE
                </label>
                <input
                  type="text"
                  required
                  disabled={running}
                  value={code}
                  onChange={(e) => setCode(e.target.value.toUpperCase())}
                  placeholder="UE-41"
                  className="w-full border border-border bg-paper px-3 py-2 font-mono text-xs uppercase text-ink focus:border-ink focus:outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block font-mono text-[10px] uppercase text-stone">
                  Titre UE
                </label>
                <input
                  type="text"
                  required
                  disabled={running}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="Cardiologie"
                  className="w-full border border-border bg-paper px-3 py-2 text-xs text-ink focus:border-ink focus:outline-none"
                />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="mb-1 block font-mono text-[10px] uppercase text-stone">
                    Classe
                  </label>
                  <select
                    disabled={running}
                    value={classLevel}
                    onChange={(e) => setClassLevel(e.target.value as ClassLevel)}
                    className="w-full border border-border bg-paper px-2.5 py-2 font-mono text-xs text-ink"
                  >
                    {CLASS_LEVELS.map((l) => (
                      <option key={l} value={l}>
                        {l}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="mb-1 block font-mono text-[10px] uppercase text-stone">
                    Semestre
                  </label>
                  <select
                    disabled={running}
                    value={semester}
                    onChange={(e) => setSemester(e.target.value)}
                    className="w-full border border-border bg-paper px-2.5 py-2 font-mono text-xs text-ink"
                  >
                    <option value="S1">S1</option>
                    <option value="S2">S2</option>
                  </select>
                </div>
              </div>
              <div>
                <label className="mb-1 block font-mono text-[10px] uppercase text-stone">
                  Couleur
                </label>
                <div className="flex items-center gap-1.5 pt-1">
                  {COLORS.map((hex) => (
                    <button
                      key={hex}
                      type="button"
                      onClick={() => setAccentColor(hex)}
                      className={`h-6 w-6 border ${
                        accentColor === hex ? "border-ink scale-110" : "border-border"
                      }`}
                      style={{ backgroundColor: hex }}
                    />
                  ))}
                </div>
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block font-mono text-[10px] uppercase text-stone">
                  UE cible
                </label>
                <select
                  disabled={running}
                  value={targetUeId}
                  onChange={(e) => setTargetUeId(e.target.value)}
                  className="w-full border border-border bg-paper px-2.5 py-2 text-xs text-ink"
                >
                  {existingUes.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.code} — {u.title}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block font-mono text-[10px] uppercase text-stone">
                  Catégorie
                </label>
                <select
                  disabled={running}
                  value={category}
                  onChange={(e) =>
                    setCategory(
                      e.target.value === "OFFICIAL_COURSE"
                        ? "OFFICIAL_COURSE"
                        : "STUDENT_NOTE"
                    )
                  }
                  className="w-full border border-border bg-paper px-2.5 py-2 font-mono text-xs uppercase text-ink"
                >
                  <option value="STUDENT_NOTE">Note étudiante</option>
                  {isYearAdmin && (
                    <option value="OFFICIAL_COURSE">Cours officiel</option>
                  )}
                </select>
              </div>
            </div>
          )}

          {/* Tree Preview */}
          {items.length > 0 && (
            <div className="border border-border bg-paper">
              <div className="flex items-center justify-between border-b border-border px-3 py-2 font-mono text-[10px] uppercase text-ink">
                <span>
                  {folderTreeSummary.length} dossier(s) · {items.length} fichier(s)
                </span>
                <span>{formatSize(totalBytes)}</span>
              </div>

              {running && (
                <div className="border-b border-border bg-pinned px-3 py-2">
                  <div className="mb-1 flex items-center justify-between gap-2 font-mono text-[10px] text-ink">
                    <span className="truncate">
                      {activeItems.length > 0
                        ? activeItems[0].phase === "processing"
                          ? `Traitement serveur · ${activeItems[0].file.name}`
                          : `Envoi · ${activeItems[0].file.name}`
                        : "Import en cours..."}
                    </span>
                    <span className="shrink-0">{pct}%</span>
                  </div>
                  <div className="h-1.5 w-full bg-card">
                    <div
                      className="h-full bg-ink transition-all duration-150"
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                </div>
              )}

              <div className="max-h-40 divide-y divide-border overflow-y-auto bg-card px-3 py-1">
                {folderTreeSummary.map(([folder, count]) => (
                  <div
                    key={folder}
                    className="flex items-center justify-between py-1 font-mono text-[11px] text-ink"
                  >
                    <span className="truncate">{folder}</span>
                    <span className="shrink-0 text-stone">{count}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {(failedItems.length > 0 || scanErrors.length > 0) && (
            <div className="border border-carmine/50 bg-carmine/5">
              <div className="flex items-center justify-between border-b border-carmine/30 px-3 py-1.5 font-mono text-[10px] font-bold uppercase text-carmine">
                <span className="inline-flex items-center gap-1.5">
                  <AlertCircle className="h-3.5 w-3.5" />
                  <span>
                    Détail des erreurs ({failedItems.length + scanErrors.length})
                  </span>
                </span>
              </div>
              <div className="max-h-44 divide-y divide-carmine/20 overflow-y-auto px-3 py-1">
                {scanErrors.map((se, idx) => (
                  <div key={`scan-${idx}`} className="py-1.5 font-mono text-[11px]">
                    <div className="truncate font-semibold text-ink">{se.path}</div>
                    <div className="text-[10px] text-carmine">{se.reason}</div>
                  </div>
                ))}
                {failedItems.map((fi) => (
                  <div key={fi.id} className="py-1.5 font-mono text-[11px]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-semibold text-ink">
                        {fi.displayPath}
                      </span>
                      <span className="shrink-0 text-[10px] text-stone">
                        {formatSize(fi.file.size)}
                      </span>
                    </div>
                    <div className="text-[10px] text-carmine">
                      {fi.errorMessage || "Erreur inconnue"}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {doneSummary && createdUeId && (
            <div className="flex flex-wrap items-center justify-between gap-2 border border-forest/50 bg-forest/10 px-3 py-2.5">
              <span className="inline-flex items-center gap-1.5 font-mono text-xs text-forest">
                <CheckCircle2 className="h-4 w-4" />
                <span>
                  {doneSummary.succeeded} importé(s)
                  {doneSummary.failed > 0 ? ` · ${doneSummary.failed} erreur(s)` : ""}
                </span>
              </span>
              <Link
                href={`/ue/${createdUeId}`}
                onClick={onClose}
                className="inline-flex items-center gap-1 border border-ink bg-ink px-3 py-1 font-mono text-[10px] uppercase text-card"
              >
                <span>Ouvrir l&apos;UE</span>
                <ArrowRight className="h-3 w-3" />
              </Link>
            </div>
          )}

          <div className="flex justify-end gap-2 border-t border-border pt-3">
            <button
              type="button"
              onClick={() => {
                if (running) abortRef.current?.abort();
                else onClose();
              }}
              className="border border-border bg-paper px-4 py-2 font-mono text-xs uppercase text-ink"
            >
              {running ? "Annuler" : "Fermer"}
            </button>
            <button
              type="submit"
              disabled={running || items.length === 0}
              className="inline-flex items-center gap-1.5 border border-ink bg-ink px-4 py-2 font-mono text-xs uppercase text-card disabled:opacity-50"
            >
              {running && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>
                {running
                  ? `${pct}%`
                  : failedItems.length > 0 && doneSummary
                  ? `Réessayer (${failedItems.length})`
                  : mode === "NEW"
                  ? `Créer & Importer (${items.length})`
                  : `Importer (${items.length})`}
              </span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
