"use client";

import { useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  FileText,
  FolderUp,
  Loader2,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import {
  getFileBadgeLabel,
  UPLOAD_ACCEPT_ATTR,
} from "@/lib/file-types";
import {
  detectCommonRootFolder,
  extractFilesFromDataTransfer,
  extractFilesFromFileList,
  runConcurrentUploadQueue,
  type ScannedFileItem,
} from "@/lib/folder-upload";

export interface BulkUploadChapterGroup {
  key: string;
  label: string;
  chapters: Array<{
    id: string;
    title: string;
    depth: number;
  }>;
}

type QueueStatus = "pending" | "uploading" | "done" | "error";

interface QueueItem extends ScannedFileItem {
  status: QueueStatus;
  phase?: "uploading" | "processing";
  loadedBytes: number;
  errorMessage?: string;
}

interface BulkResourceUploaderProps {
  ueId: string;
  ueCode: string;
  ueTitle: string;
  chapterGroups: BulkUploadChapterGroup[];
  defaultChapterId: string;
  canManage: boolean;
  defaultCategory: "OFFICIAL_COURSE" | "STUDENT_NOTE";
  onClose: () => void;
  onUploaded: (info: {
    uploadedCount: number;
    firstDoc?: { id: string; title: string; scheduledNightly: boolean };
  }) => Promise<void> | void;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} o`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} Ko`;
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} Go`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} Mo`;
}

export function BulkResourceUploader({
  ueId,
  ueCode,
  ueTitle,
  chapterGroups,
  defaultChapterId,
  canManage,
  defaultCategory,
  onClose,
  onUploaded,
}: BulkResourceUploaderProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const [targetId, setTargetId] = useState<string>(
    defaultChapterId || "__ROOT__"
  );
  const [category, setCategory] = useState<"OFFICIAL_COURSE" | "STUDENT_NOTE">(
    defaultCategory
  );
  const [singleTitle, setSingleTitle] = useState("");
  const [items, setItems] = useState<QueueItem[]>([]);
  const [stripCommonRoot, setStripCommonRoot] = useState<boolean>(false);
  const [ignoredNotice, setIgnoredNotice] = useState<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [summary, setSummary] = useState<{
    succeeded: number;
    failed: number;
  } | null>(null);

  const commonRoot = useMemo(() => detectCommonRootFolder(items), [items]);

  const effectiveFolderCount = useMemo(() => {
    const set = new Set<string>();
    for (const it of items) {
      const segs =
        stripCommonRoot && commonRoot
          ? it.relativeFolderSegments.slice(1)
          : it.relativeFolderSegments;
      if (segs.length > 0) set.add(segs.join("/"));
    }
    return set.size;
  }, [items, stripCommonRoot, commonRoot]);

  const pendingItems = useMemo(
    () => items.filter((i) => i.status === "pending" || i.status === "error"),
    [items]
  );

  const totalBytes = useMemo(
    () => items.reduce((sum, i) => sum + i.file.size, 0),
    [items]
  );
  const loadedBytes = useMemo(
    () =>
      items.reduce(
        (sum, i) =>
          sum + (i.status === "done" ? i.file.size : i.loadedBytes || 0),
        0
      ),
    [items]
  );
  const globalPercent =
    totalBytes > 0 ? Math.min(100, Math.round((loadedBytes / totalBytes) * 100)) : 0;

  function appendScanned(scanned: ScannedFileItem[], ignoredCount: number) {
    setGlobalError(null);
    setSummary(null);

    if (ignoredCount > 0) {
      setIgnoredNotice(`${ignoredCount} fichier(s) système ignoré(s).`);
    } else {
      setIgnoredNotice(null);
    }

    if (scanned.length === 0) return;

    setItems((prev) => {
      const existing = new Set(
        prev.map((p) => `${p.displayPath}::${p.file.size}`)
      );
      const next = [...prev];
      for (const s of scanned) {
        const key = `${s.displayPath}::${s.file.size}`;
        if (existing.has(key)) continue;
        existing.add(key);
        next.push({
          ...s,
          status: s.file.size === 0 ? "error" : "pending",
          loadedBytes: 0,
          errorMessage: s.file.size === 0 ? "Fichier vide (0 o)" : undefined,
        });
      }

      const root = detectCommonRootFolder(next);
      if (root) {
        const normRoot = root.toLowerCase();
        const matchesUe =
          normRoot.includes(ueCode.toLowerCase()) ||
          normRoot.includes(ueTitle.toLowerCase().slice(0, 8));
        setStripCommonRoot(matchesUe);
      }
      return next;
    });
  }

  async function handleDrop(e: React.DragEvent<HTMLDivElement>) {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(false);
    if (uploading || !e.dataTransfer) return;
    try {
      const { entries, ignoredCount, errors } = await extractFilesFromDataTransfer(
        e.dataTransfer
      );
      appendScanned(entries, ignoredCount);
      if (errors.length > 0) {
        setGlobalError(
          `${errors.length} fichier(s) illisible(s) ignoré(s) : ${errors
            .slice(0, 3)
            .map((er) => `${er.path} (${er.reason})`)
            .join(" · ")}`
        );
      }
    } catch (err) {
      setGlobalError(
        err instanceof Error
          ? `Erreur lecture dossier : ${err.message}`
          : "Impossible de lire le dossier déposé."
      );
    }
  }

  async function handleStartUpload(e: React.FormEvent) {
    e.preventDefault();
    if (uploading || pendingItems.length === 0) return;

    setUploading(true);
    setGlobalError(null);
    setSummary(null);

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const toSend = items.filter(
        (i) => i.status === "pending" || i.status === "error"
      );

      const getSegments = (it: QueueItem) => {
        const base =
          stripCommonRoot && commonRoot
            ? it.relativeFolderSegments.slice(1)
            : it.relativeFolderSegments;
        return base.map((s) => s.trim()).filter(Boolean);
      };

      const folderPaths = toSend
        .map(getSegments)
        .filter((segs) => segs.length > 0);
      const needRootFallback =
        targetId === "__ROOT__" && toSend.some((it) => getSegments(it).length === 0);

      let pathMap: Record<string, string> = {};
      let rootChapterId: string | null =
        targetId !== "__ROOT__" ? targetId : null;

      if (folderPaths.length > 0 || needRootFallback || !rootChapterId) {
        const treeRes = await fetch(`/api/ues/${ueId}/tree`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            folderPaths,
            baseParentId: targetId !== "__ROOT__" ? targetId : null,
            needRootFallback: needRootFallback || !rootChapterId,
          }),
        });
        if (!treeRes.ok) {
          const errData = (await treeRes.json().catch(() => ({}))) as {
            error?: string;
          };
          setGlobalError(
            errData.error || "Impossible de préparer les dossiers."
          );
          return;
        }
        const treeData = (await treeRes.json()) as {
          pathMap: Record<string, string>;
          rootChapterId: string | null;
        };
        pathMap = treeData.pathMap || {};
        rootChapterId = treeData.rootChapterId || rootChapterId;
      }

      const res = await runConcurrentUploadQueue({
        items: toSend,
        resolveChapterId: (item) => {
          const key = getSegments(item).join("/");
          return (key && pathMap[key]) || rootChapterId || defaultChapterId;
        },
        category,
        singleTitle: toSend.length === 1 ? singleTitle.trim() : undefined,
        signal: controller.signal,
        onItemUpdate: (id, patch) => {
          setItems((prev) =>
            prev.map((it) => (it.id === id ? { ...it, ...patch } : it))
          );
        },
      });

      setSummary({ succeeded: res.succeeded, failed: res.failed });

      if (res.succeeded > 0) {
        setSingleTitle("");
        await onUploaded({
          uploadedCount: res.succeeded,
          firstDoc: res.firstDoc,
        });
      }
    } catch {
      setGlobalError("Erreur lors de l'import.");
    } finally {
      setUploading(false);
      abortRef.current = null;
    }
  }

  return (
    <form
      onSubmit={handleStartUpload}
      className="ara-animate-in border border-ink bg-card p-4"
    >
      <div className="mb-3 flex items-center justify-between border-b border-border pb-2.5">
        <div className="flex items-center gap-2">
          <Upload className="h-4 w-4 text-ink" />
          <span className="font-mono text-xs font-bold uppercase tracking-wider text-ink">
            Importer fichiers ou dossier
          </span>
        </div>
        <button
          type="button"
          onClick={() => {
            if (uploading) abortRef.current?.abort();
            else onClose();
          }}
          className="text-stone hover:text-ink"
          title="Fermer"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {globalError && (
        <div className="mb-3 flex items-center gap-2 border border-carmine/40 bg-carmine/10 px-3 py-2 font-mono text-xs text-carmine">
          <AlertCircle className="h-3.5 w-3.5 shrink-0" />
          <span>{globalError}</span>
        </div>
      )}

      {summary && (
        <div
          className={`mb-3 flex items-center justify-between border px-3 py-2 font-mono text-xs ${
            summary.failed === 0
              ? "border-forest/50 bg-forest/10 text-forest"
              : "border-amber bg-pinned text-ink"
          }`}
        >
          <span>
            {summary.succeeded} importé(s)
            {summary.failed > 0 ? ` · ${summary.failed} erreur(s)` : ""}
          </span>
          <button
            type="button"
            onClick={() => {
              setItems((prev) => prev.filter((i) => i.status !== "done"));
              setSummary(null);
            }}
            className="border border-border bg-card px-2 py-0.5 text-[10px] uppercase text-ink"
          >
            Nettoyer
          </button>
        </div>
      )}

      <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
        <div>
          <label className="mb-1 block font-mono text-[10px] uppercase tracking-wider text-stone">
            Destination
          </label>
          <select
            disabled={uploading}
            value={targetId}
            onChange={(e) => setTargetId(e.target.value)}
            className="w-full border border-border bg-paper px-2.5 py-2 text-xs text-ink focus:border-ink focus:outline-none"
          >
            <option value="__ROOT__">Racine de l&apos;UE</option>
            {chapterGroups.map((grp) => (
              <optgroup key={grp.key} label={grp.label}>
                {grp.chapters.map((ch) => (
                  <option key={ch.id} value={ch.id}>
                    {"↳ ".repeat(ch.depth)}
                    {ch.title}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </div>

        <div>
          <label className="mb-1 block font-mono text-[10px] uppercase tracking-wider text-stone">
            Catégorie
          </label>
          <select
            disabled={uploading}
            value={category}
            onChange={(e) =>
              setCategory(
                e.target.value === "OFFICIAL_COURSE"
                  ? "OFFICIAL_COURSE"
                  : "STUDENT_NOTE"
              )
            }
            className="w-full border border-border bg-paper px-2.5 py-2 font-mono text-xs uppercase text-ink focus:border-ink focus:outline-none"
          >
            <option value="STUDENT_NOTE">Note étudiante</option>
            {canManage && <option value="OFFICIAL_COURSE">Cours officiel</option>}
          </select>
        </div>

        <div>
          <label className="mb-1 block font-mono text-[10px] uppercase tracking-wider text-stone">
            Titre (si 1 fichier)
          </label>
          <input
            type="text"
            disabled={uploading || items.length > 1}
            value={singleTitle}
            onChange={(e) => setSingleTitle(e.target.value)}
            placeholder={items.length > 1 ? "Auto" : "Optionnel"}
            className="w-full border border-border bg-paper px-2.5 py-2 text-xs text-ink focus:border-ink focus:outline-none disabled:opacity-50"
          />
        </div>
      </div>

      {/* Dropzone */}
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
        className={`mt-3 flex flex-col items-center justify-center border-2 border-dashed px-4 py-5 text-center transition-colors ${
          isDragOver ? "border-ink bg-pinned" : "border-border bg-paper"
        }`}
      >
        <p className="font-mono text-xs font-semibold uppercase tracking-wider text-ink">
          Glissez fichiers ou dossiers ici
        </p>
        <p className="mt-1 font-mono text-[10px] uppercase text-stone">
          PDF · Vidéos · PPTX · DOCX · XLSX · Images · Audio · Markdown
        </p>

        <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
          <button
            type="button"
            disabled={uploading}
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-1.5 border border-ink bg-card px-3 py-1.5 font-mono text-[10px] uppercase tracking-wider text-ink hover:bg-pinned disabled:opacity-50"
          >
            <FileText className="h-3.5 w-3.5" />
            <span>+ Fichiers</span>
          </button>

          <button
            type="button"
            disabled={uploading}
            onClick={() => folderInputRef.current?.click()}
            className="inline-flex items-center gap-1.5 border border-ink bg-ink px-3 py-1.5 font-mono text-[10px] uppercase tracking-wider text-card hover:bg-ink/90 disabled:opacity-50"
          >
            <FolderUp className="h-3.5 w-3.5" />
            <span>+ Dossier</span>
          </button>
        </div>

        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept={UPLOAD_ACCEPT_ATTR}
          className="hidden"
          onChange={(e) => {
            if (e.target.files?.length) {
              const { entries, ignoredCount } = extractFilesFromFileList(
                e.target.files
              );
              appendScanned(entries, ignoredCount);
              e.target.value = "";
            }
          }}
        />

        <input
          ref={folderInputRef}
          type="file"
          multiple
          // eslint-disable-next-line react/no-unknown-property
          {...({ webkitdirectory: "", directory: "" } as Record<string, string>)}
          className="hidden"
          onChange={(e) => {
            if (e.target.files?.length) {
              const { entries, ignoredCount } = extractFilesFromFileList(
                e.target.files
              );
              appendScanned(entries, ignoredCount);
              e.target.value = "";
            }
          }}
        />
      </div>

      {/* Queue summary & list */}
      {items.length > 0 && (
        <div className="mt-3 border border-border bg-paper">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2 font-mono text-[10px] uppercase text-stone">
            <span>
              {effectiveFolderCount > 0 ? `${effectiveFolderCount} dossier(s) · ` : ""}
              {items.length} fichier(s) · {formatSize(totalBytes)}
              {ignoredNotice ? ` · ${ignoredNotice}` : ""}
            </span>

            {commonRoot && (
              <label className="flex cursor-pointer items-center gap-1.5 text-ink">
                <input
                  type="checkbox"
                  disabled={uploading}
                  checked={!stripCommonRoot}
                  onChange={(e) => setStripCommonRoot(!e.target.checked)}
                  className="accent-ink"
                />
                <span>Garder dossier « {commonRoot} »</span>
              </label>
            )}
          </div>

          {uploading && (
            <div className="border-b border-border bg-pinned px-3 py-2">
              <div className="mb-1 flex justify-between font-mono text-[10px] uppercase text-ink">
                <span>
                  Envoi ({formatSize(loadedBytes)} / {formatSize(totalBytes)})
                </span>
                <span>{globalPercent}%</span>
              </div>
              <div className="h-1.5 w-full bg-card">
                <div
                  className="h-full bg-ink transition-all duration-150"
                  style={{ width: `${globalPercent}%` }}
                />
              </div>
            </div>
          )}

          <div className="max-h-56 divide-y divide-border overflow-y-auto bg-card">
            {items.map((item) => {
              const badge = getFileBadgeLabel(item.file.name, item.file.type);
              const pct =
                item.file.size > 0
                  ? Math.min(
                      100,
                      Math.round((item.loadedBytes / item.file.size) * 100)
                    )
                  : 0;
              return (
                <div
                  key={item.id}
                  className="flex items-center justify-between gap-2 px-3 py-1.5 text-xs"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <span className="shrink-0 border border-border bg-paper px-1 py-0.5 font-mono text-[9px] uppercase text-stone">
                      {badge}
                    </span>
                    <span className="truncate text-ink" title={item.displayPath}>
                      {item.displayPath}
                    </span>
                    <span className="shrink-0 font-mono text-[10px] text-stone">
                      {formatSize(item.file.size)}
                    </span>
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    {item.status === "pending" && (
                      <span className="font-mono text-[10px] text-stone">
                        Prêt
                      </span>
                    )}
                    {item.status === "uploading" && (
                      <span className="inline-flex items-center gap-1 font-mono text-[10px] text-ink">
                        <Loader2 className="h-3 w-3 animate-spin" />
                        <span>
                          {item.phase === "processing" ? "Serveur..." : `${pct}%`}
                        </span>
                      </span>
                    )}
                    {item.status === "done" && (
                      <CheckCircle2 className="h-3.5 w-3.5 text-forest" />
                    )}
                    {item.status === "error" && (
                      <span
                        className="font-mono text-[10px] text-carmine"
                        title={item.errorMessage}
                      >
                        {item.errorMessage || "Erreur"}
                      </span>
                    )}
                    {!uploading && (
                      <button
                        type="button"
                        onClick={() =>
                          setItems((prev) =>
                            prev.filter((x) => x.id !== item.id)
                          )
                        }
                        className="text-stone hover:text-carmine"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      <div className="mt-3 flex justify-end gap-2">
        <button
          type="button"
          onClick={() => {
            if (uploading) abortRef.current?.abort();
            else onClose();
          }}
          className="border border-border bg-paper px-3.5 py-1.5 font-mono text-xs uppercase tracking-wider text-ink"
        >
          {uploading ? "Annuler" : "Fermer"}
        </button>
        <button
          type="submit"
          disabled={uploading || pendingItems.length === 0}
          className="inline-flex items-center gap-1.5 border border-ink bg-ink px-4 py-1.5 font-mono text-xs uppercase tracking-wider text-card disabled:opacity-50"
        >
          {uploading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          <span>
            {uploading
              ? `Envoi ${globalPercent}%`
              : `Importer (${pendingItems.length})`}
          </span>
        </button>
      </div>
    </form>
  );
}
