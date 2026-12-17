export type FileKind =
  | "PDF"
  | "PPTX"
  | "DOCX"
  | "SPREADSHEET"
  | "VIDEO"
  | "AUDIO"
  | "IMAGE"
  | "TEXT"
  | "LEGACY_OFFICE"
  | "OTHER";

const EXT_MIME_MAP: Record<string, string> = {
  pdf: "application/pdf",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ppsx: "application/vnd.openxmlformats-officedocument.presentationml.slideshow",
  odp: "application/vnd.oasis.opendocument.presentation",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  odt: "application/vnd.oasis.opendocument.text",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  csv: "text/csv; charset=utf-8",
  tsv: "text/tab-separated-values; charset=utf-8",
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mkv: "video/x-matroska",
  ogv: "video/ogg",
  avi: "video/x-msvideo",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  wav: "audio/wav",
  ogg: "audio/ogg",
  aac: "audio/aac",
  flac: "audio/flac",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  md: "text/markdown; charset=utf-8",
  markdown: "text/markdown; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  rtf: "application/rtf",
  json: "application/json; charset=utf-8",
  doc: "application/msword",
  ppt: "application/vnd.ms-powerpoint",
  xls: "application/vnd.ms-excel",
  zip: "application/zip",
};

const BLOCKED_EXECUTABLE_EXTS = new Set([
  "exe",
  "bat",
  "cmd",
  "msi",
  "ps1",
  "vbs",
  "scr",
  "com",
  "dll",
]);

const IGNORED_FILE_NAMES = new Set([
  ".ds_store",
  "thumbs.db",
  "ehthumbs.db",
  "desktop.ini",
  ".gitkeep",
  ".gitignore",
]);

export const UPLOAD_ACCEPT_ATTR = [
  ".pdf",
  "application/pdf",
  ".pptx",
  ".ppsx",
  ".odp",
  ".ppt",
  ".docx",
  ".odt",
  ".doc",
  ".xlsx",
  ".ods",
  ".csv",
  ".tsv",
  ".xls",
  ".mp4",
  ".webm",
  ".mov",
  ".mkv",
  ".m4v",
  ".ogv",
  ".avi",
  "video/*",
  ".mp3",
  ".m4a",
  ".wav",
  ".ogg",
  ".aac",
  ".flac",
  "audio/*",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".svg",
  ".bmp",
  "image/*",
  ".md",
  ".markdown",
  ".txt",
  ".rtf",
  ".json",
  ".zip",
].join(",");

export function getFileExtension(fileName: string): string {
  const base = fileName.split(/[\\/]/).pop() || fileName;
  const idx = base.lastIndexOf(".");
  if (idx <= 0 || idx === base.length - 1) return "";
  return base.slice(idx + 1).toLowerCase();
}

export function isIgnoredSystemFile(
  fileName: string,
  relativePath?: string
): boolean {
  const base = (fileName.split(/[\\/]/).pop() || fileName).trim();
  const lowerBase = base.toLowerCase();
  if (!lowerBase) return true;
  if (IGNORED_FILE_NAMES.has(lowerBase)) return true;
  if (lowerBase.startsWith("~$") || lowerBase.startsWith(".~lock.")) return true;
  if (lowerBase.startsWith("._")) return true;

  if (relativePath) {
    const segments = relativePath
      .split(/[\\/]/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (
      segments.some(
        (seg) => seg === "__macosx" || seg === ".git" || seg === "node_modules"
      )
    ) {
      return true;
    }
  }
  return false;
}

export function isBlockedExecutable(fileName: string): boolean {
  return BLOCKED_EXECUTABLE_EXTS.has(getFileExtension(fileName));
}

export function inferMimeType(
  fileName: string,
  fallbackMime?: string
): string {
  const ext = getFileExtension(fileName);
  if (ext && EXT_MIME_MAP[ext]) {
    return EXT_MIME_MAP[ext];
  }
  const cleanFallback = (fallbackMime || "").trim();
  if (cleanFallback && cleanFallback !== "application/octet-stream") {
    return cleanFallback;
  }
  return "application/octet-stream";
}

export function getFileKind(fileName: string, mimeType?: string): FileKind {
  const ext = getFileExtension(fileName);
  const mime = (mimeType || "").toLowerCase();

  if (ext === "pdf" || mime === "application/pdf") return "PDF";
  if (
    ext === "pptx" ||
    ext === "ppsx" ||
    ext === "odp" ||
    mime.includes("presentationml") ||
    mime.includes("opendocument.presentation")
  ) {
    return "PPTX";
  }
  if (
    ext === "docx" ||
    ext === "odt" ||
    mime.includes("wordprocessingml") ||
    mime.includes("opendocument.text")
  ) {
    return "DOCX";
  }
  if (
    ext === "xlsx" ||
    ext === "ods" ||
    ext === "csv" ||
    ext === "tsv" ||
    mime.includes("spreadsheetml") ||
    mime.includes("opendocument.spreadsheet") ||
    mime.startsWith("text/csv") ||
    mime.startsWith("text/tab-separated-values")
  ) {
    return "SPREADSHEET";
  }
  if (
    ext === "mp4" ||
    ext === "m4v" ||
    ext === "webm" ||
    ext === "mov" ||
    ext === "mkv" ||
    ext === "ogv" ||
    ext === "avi" ||
    mime.startsWith("video/")
  ) {
    return "VIDEO";
  }
  if (
    ext === "mp3" ||
    ext === "m4a" ||
    ext === "wav" ||
    ext === "ogg" ||
    ext === "aac" ||
    ext === "flac" ||
    mime.startsWith("audio/")
  ) {
    return "AUDIO";
  }
  if (
    ext === "png" ||
    ext === "jpg" ||
    ext === "jpeg" ||
    ext === "webp" ||
    ext === "gif" ||
    ext === "svg" ||
    ext === "bmp" ||
    mime.startsWith("image/")
  ) {
    return "IMAGE";
  }
  if (
    ext === "md" ||
    ext === "markdown" ||
    ext === "txt" ||
    ext === "rtf" ||
    ext === "json" ||
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/rtf"
  ) {
    return "TEXT";
  }
  if (ext === "doc" || ext === "ppt" || ext === "xls") {
    return "LEGACY_OFFICE";
  }
  return "OTHER";
}

export function isTextExtractableFile(
  fileName: string,
  mimeType?: string
): boolean {
  const kind = getFileKind(fileName, mimeType);
  return (
    kind === "PDF" ||
    kind === "PPTX" ||
    kind === "DOCX" ||
    kind === "SPREADSHEET" ||
    kind === "TEXT"
  );
}

export function getFileBadgeLabel(
  fileName: string,
  mimeType?: string
): string {
  const ext = getFileExtension(fileName);
  const kind = getFileKind(fileName, mimeType);
  switch (kind) {
    case "PDF":
      return "PDF";
    case "PPTX":
      return ext === "odp" ? "ODP" : "PPTX";
    case "DOCX":
      return ext === "odt" ? "ODT" : "DOCX";
    case "SPREADSHEET":
      if (ext === "csv") return "CSV";
      if (ext === "tsv") return "TSV";
      return ext === "ods" ? "ODS" : "XLSX";
    case "VIDEO":
      return ext ? ext.toUpperCase() : "VIDÉO";
    case "AUDIO":
      return ext ? ext.toUpperCase() : "AUDIO";
    case "IMAGE":
      return ext ? ext.toUpperCase() : "IMG";
    case "TEXT":
      return ext === "md" || ext === "markdown" ? "MD" : ext ? ext.toUpperCase() : "TXT";
    case "LEGACY_OFFICE":
      return ext ? ext.toUpperCase() : "OFFICE";
    default:
      return ext ? ext.toUpperCase() : "FICHIER";
  }
}

export function formatPageOrUnitLabel(
  kind: FileKind,
  pageCount: number
): string | null {
  const safe = Math.max(1, pageCount || 1);
  if (kind === "PDF") return `${safe} p.`;
  if (kind === "PPTX") return `${safe} diapo${safe > 1 ? "s" : ""}`;
  if (kind === "DOCX" || kind === "TEXT") return `${safe} p.`;
  if (kind === "SPREADSHEET") return `${safe} f.`;
  return null;
}

export function cleanTitleFromFileName(fileName: string): string {
  const base = fileName.split(/[\\/]/).pop() || fileName;
  const noExt = base.replace(/\.[^.]+$/, "");
  const cleaned = noExt.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  return cleaned || base;
}
