import {
  getFileKind,
  isBlockedExecutable,
  isIgnoredSystemFile,
  type FileKind,
} from "@/lib/file-types";

export interface ScannedFileItem {
  id: string;
  file: File;
  relativeFolderSegments: string[];
  displayPath: string;
  kind: FileKind;
}

export interface ScanErrorItem {
  path: string;
  reason: string;
}

interface WebkitEntryLike {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  file?: (
    success: (file: File) => void,
    error?: (err: unknown) => void
  ) => void;
  createReader?: () => {
    readEntries: (
      success: (entries: WebkitEntryLike[]) => void,
      error?: (err: unknown) => void
    ) => void;
  };
}

function makeScannedItem(
  file: File,
  segments: string[]
): ScannedFileItem {
  const displayPath =
    segments.length > 0 ? `${segments.join("/")}/${file.name}` : file.name;
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
    file,
    relativeFolderSegments: segments,
    displayPath,
    kind: getFileKind(file.name, file.type),
  };
}

async function readAllDirectoryEntries(
  dirEntry: WebkitEntryLike
): Promise<WebkitEntryLike[]> {
  if (!dirEntry.createReader) return [];
  const reader = dirEntry.createReader();
  const all: WebkitEntryLike[] = [];

  // Chromium readEntries() returns at most 100 entries per batch: loop until []
  while (true) {
    const batch = await new Promise<WebkitEntryLike[]>((resolve, reject) => {
      reader.readEntries(resolve, reject);
    });
    if (!batch || batch.length === 0) break;
    all.push(...batch);
  }
  return all;
}

async function walkEntry(
  entry: WebkitEntryLike,
  parentSegments: string[],
  out: ScannedFileItem[],
  counters: { ignored: number; errors: ScanErrorItem[] }
): Promise<void> {
  if (entry.isFile && entry.file) {
    let file: File;
    try {
      file = await new Promise<File>((resolve, reject) => {
        entry.file!(resolve, reject);
      });
    } catch (err) {
      const p = [...parentSegments, entry.name].join("/");
      const detail =
        err instanceof Error && err.message ? err.message : "Fichier introuvable ou illisible";
      counters.errors.push({
        path: p,
        reason: `Lecture impossible (${detail})`,
      });
      return;
    }
    const cleanSegments = parentSegments.map((s) => s.trim()).filter(Boolean);
    const fullRel = [...cleanSegments, file.name].join("/");
    if (
      isIgnoredSystemFile(file.name, fullRel) ||
      isBlockedExecutable(file.name)
    ) {
      counters.ignored += 1;
      return;
    }
    out.push(makeScannedItem(file, cleanSegments));
    return;
  }

  if (entry.isDirectory) {
    const dirName = entry.name.trim();
    if (isIgnoredSystemFile(dirName, dirName)) {
      return;
    }
    let children: WebkitEntryLike[] = [];
    try {
      children = await readAllDirectoryEntries(entry);
    } catch (err) {
      const p = [...parentSegments, dirName].filter(Boolean).join("/");
      const detail =
        err instanceof Error && err.message ? err.message : "Dossier introuvable ou illisible";
      counters.errors.push({
        path: p || dirName || "dossier",
        reason: `Lecture dossier impossible (${detail})`,
      });
      return;
    }
    const nextSegments = dirName ? [...parentSegments, dirName] : parentSegments;
    for (const child of children) {
      await walkEntry(child, nextSegments, out, counters);
    }
  }
}

export async function extractFilesFromDataTransfer(
  dt: DataTransfer
): Promise<{
  entries: ScannedFileItem[];
  ignoredCount: number;
  errors: ScanErrorItem[];
}> {
  const entries: ScannedFileItem[] = [];
  const counters = { ignored: 0, errors: [] as ScanErrorItem[] };

  const items = Array.from(dt.items || []);
  const webkitEntries = items
    .map((item) => {
      const fn = (item as unknown as { webkitGetAsEntry?: () => WebkitEntryLike | null })
        .webkitGetAsEntry;
      return typeof fn === "function" ? fn.call(item) : null;
    })
    .filter((e): e is WebkitEntryLike => Boolean(e));

  if (webkitEntries.length > 0) {
    for (const entry of webkitEntries) {
      await walkEntry(entry, [], entries, counters);
    }
    return {
      entries,
      ignoredCount: counters.ignored,
      errors: counters.errors,
    };
  }

  const res = extractFilesFromFileList(dt.files);
  return { ...res, errors: [] };
}

export function extractFilesFromFileList(
  fileList: FileList | File[]
): { entries: ScannedFileItem[]; ignoredCount: number } {
  const entries: ScannedFileItem[] = [];
  let ignoredCount = 0;

  for (const file of Array.from(fileList)) {
    const rel =
      (file as File & { webkitRelativePath?: string }).webkitRelativePath || "";
    if (isIgnoredSystemFile(file.name, rel) || isBlockedExecutable(file.name)) {
      ignoredCount += 1;
      continue;
    }
    const rawParts = rel
      .split(/[\\/]/)
      .map((s) => s.trim())
      .filter(Boolean);
    const folderSegments = rawParts.length > 1 ? rawParts.slice(0, -1) : [];
    entries.push(makeScannedItem(file, folderSegments));
  }

  return { entries, ignoredCount };
}

export function detectCommonRootFolder(entries: ScannedFileItem[]): string | null {
  const withFolders = entries.filter((e) => e.relativeFolderSegments.length > 0);
  if (withFolders.length === 0 || withFolders.length !== entries.length) {
    return null;
  }
  const first = withFolders[0].relativeFolderSegments[0];
  if (!first) return null;
  const allMatch = withFolders.every(
    (e) => e.relativeFolderSegments[0].toLowerCase() === first.toLowerCase()
  );
  return allMatch ? first : null;
}

export function parseUeNameFromFolder(folderName: string): {
  code: string;
  title: string;
} {
  const clean = folderName.trim();
  const sepMatch = /^([A-Za-z0-9_-]{2,12})\s*[-–:_]\s*(.+)$/.exec(clean);
  if (sepMatch) {
    return {
      code: sepMatch[1].toUpperCase().replace(/[^A-Z0-9-]/g, ""),
      title: sepMatch[2].trim(),
    };
  }
  const code = clean
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .toUpperCase()
    .slice(0, 10);
  return {
    code: code || "UE-NEW",
    title: clean,
  };
}

export interface StreamUploadResponse {
  ok: boolean;
  status: number;
  error?: string;
  document?: {
    id: string;
    title: string;
    pageCount?: number;
  };
  scheduledNightly?: boolean;
}

export async function uploadSingleFileWithProgress(params: {
  file: File;
  chapterId: string;
  category: "OFFICIAL_COURSE" | "STUDENT_NOTE";
  customTitle?: string;
  skipWorker?: boolean;
  signal?: AbortSignal;
  onProgress: (loadedBytes: number, totalBytes: number) => void;
}): Promise<StreamUploadResponse> {
  if (!params.chapterId || !params.chapterId.trim()) {
    return {
      ok: false,
      status: 400,
      error: "Dossier cible introuvable pour ce fichier.",
    };
  }

  if (params.file.size === 0) {
    return {
      ok: false,
      status: 400,
      error: "Fichier vide (0 octet).",
    };
  }

  // Verify the local File handle is actually readable before opening XHR
  // (catches OneDrive/iCloud placeholders, moved files, Windows long paths -> NotFoundError)
  try {
    await params.file.slice(0, 1).arrayBuffer();
  } catch (err) {
    const errName = err instanceof Error ? err.name : "";
    const errMsg = err instanceof Error ? err.message : "";
    if (errName === "NotFoundError" || /not found/i.test(errMsg)) {
      return {
        ok: false,
        status: 0,
        error:
          "Fichier introuvable sur votre disque (fichier OneDrive/cloud non téléchargé, déplacé ou chemin > 260 caractères).",
      };
    }
    return {
      ok: false,
      status: 0,
      error: `Impossible de lire le fichier local (${errName || errMsg || "accès refusé"}).`,
    };
  }

  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/documents", true);
    xhr.setRequestHeader("x-upload-mode", "stream");
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.setRequestHeader("x-chapter-id", params.chapterId);
    xhr.setRequestHeader("x-file-name", encodeURIComponent(params.file.name));
    xhr.setRequestHeader(
      "x-file-title",
      encodeURIComponent(params.customTitle || "")
    );
    xhr.setRequestHeader("x-category", params.category);
    xhr.setRequestHeader(
      "x-mime-type",
      params.file.type || "application/octet-stream"
    );
    xhr.setRequestHeader("x-skip-worker", params.skipWorker ? "1" : "0");

    let settled = false;
    let lastProgressAt = Date.now();
    let uploadFinishedAt: number | null = null;
    let abortReason: string | null = null;

    const watchdog = window.setInterval(() => {
      if (settled) return;
      const now = Date.now();
      if (uploadFinishedAt !== null) {
        if (now - uploadFinishedAt > 90_000) {
          abortReason = "Délai de traitement serveur dépassé (90 s).";
          xhr.abort();
        }
      } else if (now - lastProgressAt > 45_000) {
        abortReason = "Envoi bloqué (aucune donnée transmise depuis 45 s).";
        xhr.abort();
      }
    }, 5_000);

    const cleanup = () => {
      settled = true;
      window.clearInterval(watchdog);
      if (params.signal) {
        params.signal.removeEventListener("abort", onAbort);
      }
    };

    const onAbort = () => {
      abortReason = "Annulé";
      xhr.abort();
    };
    if (params.signal) {
      if (params.signal.aborted) {
        window.clearInterval(watchdog);
        resolve({ ok: false, status: 0, error: "Annulé" });
        return;
      }
      params.signal.addEventListener("abort", onAbort, { once: true });
    }

    xhr.upload.onprogress = (ev) => {
      lastProgressAt = Date.now();
      const total = ev.lengthComputable ? ev.total : params.file.size;
      const safeTotal = Math.max(1, total);
      if (ev.loaded >= safeTotal && uploadFinishedAt === null) {
        uploadFinishedAt = Date.now();
      }
      params.onProgress(ev.loaded, safeTotal);
    };

    xhr.upload.onload = () => {
      lastProgressAt = Date.now();
      if (uploadFinishedAt === null) {
        uploadFinishedAt = Date.now();
      }
    };

    xhr.onload = () => {
      cleanup();
      let data: {
        error?: string;
        document?: { id: string; title: string; pageCount?: number };
        scheduledNightly?: boolean;
      } = {};
      try {
        data = JSON.parse(xhr.responseText || "{}");
      } catch {
        // Ignore parse error
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        params.onProgress(params.file.size, Math.max(1, params.file.size));
        resolve({
          ok: true,
          status: xhr.status,
          document: data.document,
          scheduledNightly: data.scheduledNightly,
        });
      } else {
        let fallbackError = `Erreur HTTP ${xhr.status}`;
        if (xhr.status === 413) {
          fallbackError = "Fichier trop volumineux (limite serveur 300 Mo).";
        } else if (xhr.status === 404) {
          fallbackError = "Dossier cible ou route introuvable (404).";
        } else if (xhr.status === 502 || xhr.status === 504) {
          fallbackError = "Timeout serveur pendant l'envoi (502/504).";
        }
        resolve({
          ok: false,
          status: xhr.status,
          error: data.error || fallbackError,
        });
      }
    };

    xhr.onerror = () => {
      cleanup();
      resolve({
        ok: false,
        status: 0,
        error:
          "Connexion interrompue ou fichier devenu inaccessible pendant l'envoi.",
      });
    };

    xhr.onabort = () => {
      cleanup();
      resolve({ ok: false, status: 0, error: abortReason || "Annulé" });
    };

    xhr.send(params.file);
  });
}

export async function runConcurrentUploadQueue<
  T extends { id: string; file: File }
>(params: {
  items: T[];
  resolveChapterId: (item: T) => string;
  category: "OFFICIAL_COURSE" | "STUDENT_NOTE";
  singleTitle?: string;
  signal?: AbortSignal;
  onItemUpdate: (
    id: string,
    patch: {
      status: "uploading" | "done" | "error";
      phase?: "uploading" | "processing";
      loadedBytes?: number;
      errorMessage?: string;
      documentId?: string;
    }
  ) => void;
}): Promise<{
  succeeded: number;
  failed: number;
  firstDoc?: { id: string; title: string; scheduledNightly: boolean };
}> {
  const { items, resolveChapterId, category, singleTitle, signal, onItemUpdate } =
    params;
  if (items.length === 0) return { succeeded: 0, failed: 0 };

  const smallItems = items.filter((i) => i.file.size < 25 * 1024 * 1024);
  const largeItems = items.filter((i) => i.file.size >= 25 * 1024 * 1024);
  const lastItemId = items[items.length - 1].id;

  let succeeded = 0;
  let failed = 0;
  let firstDoc:
    | { id: string; title: string; scheduledNightly: boolean }
    | undefined;

  async function processOne(item: T) {
    if (signal?.aborted) return;
    const chapterId = resolveChapterId(item);
    let res: StreamUploadResponse = { ok: false, status: 0, error: "Annulé" };

    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (signal?.aborted) return;
      onItemUpdate(item.id, {
        status: "uploading",
        phase: "uploading",
        loadedBytes: 0,
      });
      res = await uploadSingleFileWithProgress({
        file: item.file,
        chapterId,
        category,
        customTitle: items.length === 1 ? singleTitle : undefined,
        skipWorker: item.id !== lastItemId,
        signal,
        onProgress: (loaded, total) => {
          onItemUpdate(item.id, {
            status: "uploading",
            phase: loaded >= total ? "processing" : "uploading",
            loadedBytes: loaded,
          });
        },
      });

      const isTransient =
        !res.ok &&
        !signal?.aborted &&
        res.error !== "Annulé" &&
        (res.status === 0 ||
          res.status === 502 ||
          res.status === 503 ||
          res.status === 504) &&
        !/introuvable|vide|inaccessible/i.test(res.error || "");

      if (res.ok || !isTransient || attempt === 1) {
        break;
      }
      await new Promise((r) => window.setTimeout(r, 1500));
    }

    if (res.ok && res.document) {
      succeeded += 1;
      if (!firstDoc) {
        firstDoc = {
          id: res.document.id,
          title: res.document.title,
          scheduledNightly: Boolean(res.scheduledNightly),
        };
      }
      onItemUpdate(item.id, {
        status: "done",
        loadedBytes: item.file.size,
        documentId: res.document.id,
      });
    } else {
      failed += 1;
      onItemUpdate(item.id, {
        status: "error",
        errorMessage: res.error || "Erreur d'envoi",
      });
    }
  }

  // Concurrent pool (2 workers) for files < 25 MB to avoid Caddy/HTTP2 congestion
  let cursor = 0;
  const workerCount = Math.min(2, smallItems.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < smallItems.length && !signal?.aborted) {
        const idx = cursor;
        cursor += 1;
        await processOne(smallItems[idx]);
      }
    })
  );

  // Sequential upload (1 by 1) for large files >= 25 MB
  for (const large of largeItems) {
    if (signal?.aborted) break;
    await processOne(large);
  }

  return { succeeded, failed, firstDoc };
}
