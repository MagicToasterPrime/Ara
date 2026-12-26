import crypto from "node:crypto";

export { isValidEmail, sanitizeSvg, sanitizeUrl } from "@/lib/sanitize";

/**
 * Constant-time string comparison using SHA-256 digests so length differences
 * never leak timing information (safe for invite codes / secrets).
 */
export function timingSafeEqualStrings(a: string, b: string): boolean {
  const hashA = crypto.createHash("sha256").update(a, "utf8").digest();
  const hashB = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

interface RateLimitBucket {
  timestamps: number[];
}

const globalForRateLimit = globalThis as typeof globalThis & {
  __araRateLimitMap?: Map<string, RateLimitBucket>;
};

export function getClientIp(req: Request): string {
  const fwd = req.headers.get("x-forwarded-for");
  if (fwd) {
    const first = fwd.split(",")[0]?.trim();
    if (first) return first;
  }
  const realIp = req.headers.get("x-real-ip")?.trim();
  return realIp || "unknown";
}

/**
 * Simple sliding-window in-memory rate limiter for auth endpoints.
 */
export function checkRateLimit(
  key: string,
  maxRequests: number,
  windowMs: number
): { allowed: boolean; retryAfterSec: number } {
  if (!globalForRateLimit.__araRateLimitMap) {
    globalForRateLimit.__araRateLimitMap = new Map();
  }
  const store = globalForRateLimit.__araRateLimitMap;
  const now = Date.now();
  const cutoff = now - windowMs;

  if (store.size > 5000) {
    store.forEach((b, k) => {
      const alive = b.timestamps.filter((t) => t > cutoff);
      if (alive.length === 0) store.delete(k);
      else b.timestamps = alive;
    });
  }

  const bucket = store.get(key) || { timestamps: [] };
  const recent = bucket.timestamps.filter((t) => t > cutoff);

  if (recent.length >= maxRequests) {
    bucket.timestamps = recent;
    store.set(key, bucket);
    const oldest = recent[0] ?? now;
    const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
    return { allowed: false, retryAfterSec };
  }

  recent.push(now);
  bucket.timestamps = recent;
  store.set(key, bucket);
  return { allowed: true, retryAfterSec: 0 };
}
