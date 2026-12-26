import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

export function getUploadDir(): string {
  const configured = process.env.UPLOAD_DIR || "./storage/uploads";
  return path.resolve(process.cwd(), configured);
}

export async function ensureUploadDir(): Promise<string> {
  const dir = getUploadDir();
  await fsp.mkdir(dir, { recursive: true });
  return dir;
}

export function sanitizeFileName(name: string): string {
  const base = path.basename(name);
  const ext = path.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;

  const cleanStem = stem
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");

  const cleanExt = ext
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9.]/g, "")
    .toLowerCase();

  return `${cleanStem || "fichier"}${cleanExt}`;
}

export function resolveDocumentFilePath(localPath: string): string {
  const uploadDir = getUploadDir();
  const resolved = path.isAbsolute(localPath)
    ? path.resolve(localPath)
    : path.resolve(process.cwd(), localPath);

  const rel = path.relative(uploadDir, resolved);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error("Accès fichier hors du répertoire de stockage autorisé");
  }
  return resolved;
}

const STORAGE_CACHE_TTL_MS = 15_000;
const globalForStorageCache = globalThis as typeof globalThis & {
  __araStorageStatsCache?: {
    value: { uploadDir: string; fileCount: number; totalBytes: number };
    expiresAt: number;
  };
};

export function invalidateStorageStatsCache(): void {
  globalForStorageCache.__araStorageStatsCache = undefined;
}

export async function getStorageStats(): Promise<{
  uploadDir: string;
  fileCount: number;
  totalBytes: number;
}> {
  const cached = globalForStorageCache.__araStorageStatsCache;
  if (cached && Date.now() < cached.expiresAt) {
    return cached.value;
  }

  const uploadDir = getUploadDir();
  if (!fs.existsSync(uploadDir)) {
    const empty = { uploadDir, fileCount: 0, totalBytes: 0 };
    globalForStorageCache.__araStorageStatsCache = {
      value: empty,
      expiresAt: Date.now() + STORAGE_CACHE_TTL_MS,
    };
    return empty;
  }

  let fileCount = 0;
  let totalBytes = 0;

  async function walk(currentDir: string) {
    const entries = await fsp.readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        const stat = await fsp.stat(fullPath);
        fileCount += 1;
        totalBytes += stat.size;
      }
    }
  }

  await walk(uploadDir);
  const result = { uploadDir, fileCount, totalBytes };
  globalForStorageCache.__araStorageStatsCache = {
    value: result,
    expiresAt: Date.now() + STORAGE_CACHE_TTL_MS,
  };
  return result;
}
