import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import { logSystemError } from "@/lib/system-logger";
import { getCachedAdminGeminiKeys } from "@/lib/system-settings";

const AISTUDIO_API_BASE = "https://generativelanguage.googleapis.com/v1beta";
const VERTEX_EXPRESS_API_BASE =
  "https://aiplatform.googleapis.com/v1/publishers/google";

const DEFAULT_FALLBACK_MODELS = [
  "gemini-3.5-flash-lite", // 15 RPM · 250K TPM · 500 RPD (workhorse principal)
  "gemini-3.8-flash", // 5 RPM · 250K TPM · 20 RPD (fallback #1)
  "gemini-3.6-flash", // 5 RPM · 250K TPM · 20 RPD (fallback #2)
  "gemini-helium", // 5 RPM · 250K TPM · 20 RPD (fallback #3)
];

const MODEL_DISCOVERY_TTL_MS = 60 * 60 * 1000; // 60 minutes
const DEFAULT_RPM_COOLDOWN_MS = 65_000;
const DEFAULT_OVERLOAD_COOLDOWN_MS = 45_000;
const DEFAULT_TIMEOUT_COOLDOWN_MS = 30_000;
const DEFAULT_DAILY_COOLDOWN_MS = 30 * 60 * 1000; // 30 minutes
const MAX_PACE_WAIT_MS = 2_500;
const DEFAULT_TIMEOUT_MS = 120_000;

type GeminiEndpointMode = "aistudio" | "vertex";

interface KeyEntry {
  key: string;
  slotId: string;
  isByok: boolean;
}

export interface GeminiFreeStatus {
  configured: boolean;
  envEnabled: boolean;
  keyCount: number;
  envKeyCount: number;
  adminKeyCount: number;
  maskedKeys: string[];
  models: string[];
  rpmLimitPerKey: number;
  requestsToday: number;
  fallbackHits: number;
  rateLimitHits: number;
  perModelRequests: Record<string, number>;
  lastModelUsed: string | null;
  lastError: string | null;
  activeCooldowns: number;
  dateKey: string;
}

interface GeminiRuntimeState {
  dateKey: string;
  requestsToday: number;
  fallbackHits: number;
  rateLimitHits: number;
  perModelRequests: Map<string, number>;
  perKeyModelRequests: Map<string, number>;
  keyEndpointMode: Map<string, GeminiEndpointMode>;
  lastModelUsed: string | null;
  lastError: string | null;
  cooldowns: Map<string, number>;
  nextSlotAt: Map<string, number>;
  roundRobinCursor: number;
  discoveredModels: string[] | null;
  discoveredAt: number;
  discoveryInFlight: Promise<string[]> | null;
}

const byokKeyStorage = new AsyncLocalStorage<string | null>();

const globalForGemini = globalThis as typeof globalThis & {
  __araGeminiFreeState?: GeminiRuntimeState;
};

export function runWithUserGeminiKey<T>(
  userKey: string | null | undefined,
  fn: () => Promise<T>
): Promise<T> {
  const clean = typeof userKey === "string" ? userKey.trim() : "";
  return byokKeyStorage.run(clean.length >= 10 ? clean : null, fn);
}

export function getActiveUserGeminiKey(): string | null {
  return byokKeyStorage.getStore() ?? null;
}

export interface GeminiKeyTestResult {
  ok: boolean;
  model?: string;
  endpoint?: GeminiEndpointMode;
  error?: string;
}

export async function testGeminiApiKey(
  rawKey: string
): Promise<GeminiKeyTestResult> {
  const clean = typeof rawKey === "string" ? rawKey.trim() : "";
  if (clean.length < 10) {
    return {
      ok: false,
      error: "Clé trop courte ou invalide (copiez la clé complète depuis Google AI Studio).",
    };
  }

  const entry: KeyEntry = {
    key: clean,
    slotId: `test:${hashKeyShort(clean)}`,
    isByok: true,
  };
  const models = getConfiguredModelList().slice(0, 4);
  const endpoints = getEndpointCandidates(entry);

  let sawAuthError = false;
  let sawQuotaError = false;
  let sawNetworkError = false;
  let lastStatus: number | null = null;

  for (const model of models) {
    for (const endpointMode of endpoints) {
      const url = buildGenerateUrl(endpointMode, model, false);
      const { signal, cleanup } = linkAbortSignals(undefined, 15_000);
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": clean,
          },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: "Réponds uniquement OK" }] }],
            generationConfig: { maxOutputTokens: 8, temperature: 0 },
          }),
          signal,
          cache: "no-store",
        });

        if (res.ok) {
          await res.body?.cancel().catch(() => null);
          return { ok: true, model, endpoint: endpointMode };
        }

        lastStatus = res.status;
        const errText = await res.text().catch(() => "");
        if (isEndpointMismatchStatus(res.status, errText)) {
          sawAuthError = true;
          continue;
        }
        if (res.status === 429 || isOverloadError(res.status, errText)) {
          sawQuotaError = true;
          continue;
        }
        if (res.status === 404) {
          continue;
        }
      } catch {
        sawNetworkError = true;
      } finally {
        cleanup();
      }
    }
  }

  if (sawQuotaError && !sawAuthError) {
    return {
      ok: false,
      error:
        "Clé reconnue, mais quota gratuit temporairement saturé (HTTP 429). Réessayez dans une minute.",
    };
  }
  if (sawAuthError) {
    return {
      ok: false,
      error:
        "Clé refusée par Google (invalide, révoquée ou mal copiée). Vérifiez-la dans Google AI Studio.",
    };
  }
  if (sawNetworkError) {
    return {
      ok: false,
      error:
        "Impossible de joindre Google Gemini (délai dépassé ou erreur réseau). Réessayez dans un instant.",
    };
  }
  return {
    ok: false,
    error: lastStatus
      ? `Échec du test Gemini (HTTP ${lastStatus}). Vérifiez votre clé dans Google AI Studio.`
      : "Aucun modèle Gemini compatible n'a répondu pour cette clé.",
  };
}

export function maskGeminiApiKey(key: string): string {
  const clean = key.trim();
  if (clean.length <= 10) return "****";
  return `${clean.slice(0, 7)}…${clean.slice(-5)}`;
}

export function isGeminiOnlyMode(settings?: {
  geminiFallbackEnabled?: boolean;
  geminiFallbackMode?: string;
}): boolean {
  return Boolean(
    settings &&
      settings.geminiFallbackEnabled !== false &&
      settings.geminiFallbackMode === "GEMINI_ONLY"
  );
}

function hashKeyShort(key: string): string {
  return crypto.createHash("sha256").update(key, "utf8").digest("hex").slice(0, 10);
}

function todayKey(): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "Europe/Paris",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

function getState(): GeminiRuntimeState {
  const key = todayKey();
  if (!globalForGemini.__araGeminiFreeState) {
    globalForGemini.__araGeminiFreeState = {
      dateKey: key,
      requestsToday: 0,
      fallbackHits: 0,
      rateLimitHits: 0,
      perModelRequests: new Map(),
      perKeyModelRequests: new Map(),
      keyEndpointMode: new Map(),
      lastModelUsed: null,
      lastError: null,
      cooldowns: new Map(),
      nextSlotAt: new Map(),
      roundRobinCursor: 0,
      discoveredModels: null,
      discoveredAt: 0,
      discoveryInFlight: null,
    };
  }
  const st = globalForGemini.__araGeminiFreeState;
  if (st.dateKey !== key) {
    st.dateKey = key;
    st.requestsToday = 0;
    st.fallbackHits = 0;
    st.rateLimitHits = 0;
    st.perModelRequests.clear();
    st.perKeyModelRequests.clear();
    st.lastError = null;
  }
  return st;
}

function getEnvGeminiApiKeys(): string[] {
  const raw = process.env.GEMINI_API_KEY || "";
  return raw
    .split(/[\s,;]+/)
    .map((k) => k.trim())
    .filter((k) => k.length >= 10);
}

function getServerGeminiApiKeys(): string[] {
  const seen = new Set<string>();
  const combined: string[] = [];
  for (const k of getEnvGeminiApiKeys()) {
    if (!seen.has(k)) {
      seen.add(k);
      combined.push(k);
    }
  }
  for (const k of getCachedAdminGeminiKeys()) {
    if (!seen.has(k)) {
      seen.add(k);
      combined.push(k);
    }
  }
  return combined;
}

function getEffectiveGeminiKeys(): KeyEntry[] {
  const entries: KeyEntry[] = [];
  const seen = new Set<string>();

  const userKey = getActiveUserGeminiKey();
  if (userKey) {
    seen.add(userKey);
    entries.push({
      key: userKey,
      slotId: `byok:${hashKeyShort(userKey)}`,
      isByok: true,
    });
  }

  for (const k of getServerGeminiApiKeys()) {
    if (!seen.has(k)) {
      seen.add(k);
      entries.push({
        key: k,
        slotId: `srv:${hashKeyShort(k)}`,
        isByok: false,
      });
    }
  }

  return entries;
}

function isGeminiEnvEnabled(): boolean {
  const raw = (process.env.GEMINI_FALLBACK_ENABLED ?? "").trim().toLowerCase();
  if (raw === "false" || raw === "0" || raw === "no" || raw === "off") {
    return false;
  }
  return true;
}

function getGeminiRpmLimit(): number {
  const parsed = Number.parseInt(process.env.GEMINI_RPM_LIMIT || "14", 10);
  if (!Number.isFinite(parsed) || parsed < 1) return 14;
  return Math.min(120, parsed);
}

function getModelQuotaProfile(model: string): { rpm: number; rpd: number } {
  const envRpm = getGeminiRpmLimit();
  const lower = model.toLowerCase();
  if (lower.includes("flash-lite")) {
    return { rpm: Math.min(14, envRpm), rpd: 490 };
  }
  return { rpm: Math.min(4, envRpm), rpd: 19 };
}

function getConfiguredModelList(): string[] {
  const explicit: string[] = [];
  const primary = (process.env.GEMINI_MODEL || "").trim();
  if (primary) explicit.push(normalizeModelName(primary));

  const fallbacksRaw = process.env.GEMINI_FALLBACK_MODELS || "";
  for (const part of fallbacksRaw.split(",")) {
    const clean = normalizeModelName(part.trim());
    if (clean && !explicit.includes(clean)) explicit.push(clean);
  }

  const st = getState();
  if (st.discoveredModels && Date.now() - st.discoveredAt < MODEL_DISCOVERY_TTL_MS) {
    for (const m of st.discoveredModels) {
      if (!explicit.includes(m)) explicit.push(m);
    }
  }

  for (const def of DEFAULT_FALLBACK_MODELS) {
    if (!explicit.includes(def)) explicit.push(def);
  }
  return explicit;
}

function normalizeModelName(name: string): string {
  return name.replace(/^models\//i, "").trim();
}

function parseVersionScore(modelName: string): number {
  const m = modelName.match(/(\d+)(?:\.(\d+))?/);
  if (!m) return 0;
  const major = Number.parseInt(m[1] || "0", 10);
  const minor = Number.parseInt(m[2] || "0", 10);
  return major * 100 + minor;
}

function rankDiscoveredModel(modelName: string): number {
  const lower = modelName.toLowerCase();
  if (
    /(embedding|imagen|veo|tts|audio|live|transcribe|whisper|aqa|robotics|computer-use|learnlm)/i.test(
      lower
    )
  ) {
    return -1;
  }
  const versionScore = parseVersionScore(lower);
  let familyBonus = 0;
  if (lower.includes("flash-lite")) familyBonus = 5000;
  else if (lower.includes("flash")) familyBonus = 4000;
  else if (lower.includes("helium")) familyBonus = 3500;
  else if (lower.includes("gemma")) familyBonus = 2000;
  else if (lower.includes("gemini")) familyBonus = 1000;
  else return -1;

  const stabilityBonus = /(exp|preview|thinking)/i.test(lower) ? 0 : 250;
  return familyBonus + versionScore * 10 + stabilityBonus;
}

async function discoverFlashModels(apiKey: string): Promise<string[]> {
  const st = getState();
  if (st.discoveredModels && Date.now() - st.discoveredAt < MODEL_DISCOVERY_TTL_MS) {
    return st.discoveredModels;
  }
  if (st.discoveryInFlight) {
    return st.discoveryInFlight;
  }

  st.discoveryInFlight = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const res = await fetch(`${AISTUDIO_API_BASE}/models`, {
        method: "GET",
        headers: { "x-goog-api-key": apiKey },
        signal: controller.signal,
        cache: "no-store",
      });
      if (!res.ok) return [];
      const data = (await res.json()) as {
        models?: Array<{
          name?: string;
          supportedGenerationMethods?: string[];
        }>;
      };
      const ranked: Array<{ name: string; score: number }> = [];
      for (const m of data.models || []) {
        const methods = m.supportedGenerationMethods || [];
        if (!methods.includes("generateContent")) continue;
        const clean = normalizeModelName(m.name || "");
        if (!clean) continue;
        const score = rankDiscoveredModel(clean);
        if (score < 0) continue;
        ranked.push({ name: clean, score });
      }
      ranked.sort((a, b) => b.score - a.score);
      const result = ranked.slice(0, 8).map((r) => r.name);
      st.discoveredModels = result;
      st.discoveredAt = Date.now();
      return result;
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
      st.discoveryInFlight = null;
    }
  })();

  return st.discoveryInFlight;
}

function getEndpointCandidates(entry: KeyEntry): GeminiEndpointMode[] {
  const st = getState();
  const cached = st.keyEndpointMode.get(entry.slotId);
  if (cached) {
    return entry.key.startsWith("AQ.")
      ? [cached, cached === "aistudio" ? "vertex" : "aistudio"]
      : [cached];
  }
  if (entry.key.startsWith("AQ.")) {
    return ["aistudio", "vertex"];
  }
  return ["aistudio"];
}

function buildGenerateUrl(
  endpointMode: GeminiEndpointMode,
  model: string,
  stream: boolean
): string {
  const base =
    endpointMode === "vertex" ? VERTEX_EXPRESS_API_BASE : AISTUDIO_API_BASE;
  const suffix = stream ? ":streamGenerateContent?alt=sse" : ":generateContent";
  return `${base}/models/${encodeURIComponent(model)}${suffix}`;
}

export function isGeminiFreeConfigured(): boolean {
  return getEffectiveGeminiKeys().length > 0;
}

export function isGeminiFreeEnabled(settings?: {
  geminiFallbackEnabled?: boolean;
}): boolean {
  const hasByok = Boolean(getActiveUserGeminiKey());
  if (hasByok) return true;
  if (getServerGeminiApiKeys().length === 0) return false;
  if (!isGeminiEnvEnabled()) return false;
  if (settings && settings.geminiFallbackEnabled === false) return false;
  return true;
}

function countActiveCooldowns(now = Date.now()): number {
  const st = getState();
  let count = 0;
  st.cooldowns.forEach((until, k) => {
    if (until > now) {
      count += 1;
    } else {
      st.cooldowns.delete(k);
    }
  });
  return count;
}

export function getGeminiFreeStatus(): GeminiFreeStatus {
  const st = getState();
  const envKeys = getEnvGeminiApiKeys();
  const adminKeys = getCachedAdminGeminiKeys();
  const serverKeys = getServerGeminiApiKeys();
  const perModelRequests: Record<string, number> = {};
  st.perModelRequests.forEach((count, model) => {
    perModelRequests[model] = count;
  });
  return {
    configured: serverKeys.length > 0,
    envEnabled: isGeminiEnvEnabled(),
    keyCount: serverKeys.length,
    envKeyCount: envKeys.length,
    adminKeyCount: adminKeys.length,
    maskedKeys: serverKeys.map(maskGeminiApiKey),
    models: getConfiguredModelList().slice(0, 6),
    rpmLimitPerKey: getGeminiRpmLimit(),
    requestsToday: st.requestsToday,
    fallbackHits: st.fallbackHits,
    rateLimitHits: st.rateLimitHits,
    perModelRequests,
    lastModelUsed: st.lastModelUsed,
    lastError: st.lastError,
    activeCooldowns: countActiveCooldowns(),
    dateKey: st.dateKey,
  };
}

function cooldownKey(slotId: string, model: string): string {
  return `${slotId}:${model}`;
}

function isOnCooldown(slotId: string, model: string, now = Date.now()): boolean {
  const st = getState();
  const ck = cooldownKey(slotId, model);
  const until = st.cooldowns.get(ck);
  if (!until) return false;
  if (until <= now) {
    st.cooldowns.delete(ck);
    return false;
  }
  return true;
}

function markCooldown(
  slotId: string,
  model: string,
  durationMs: number
): void {
  const st = getState();
  st.cooldowns.set(cooldownKey(slotId, model), Date.now() + durationMs);
}

function parseRetryAfterMs(
  retryAfterHeader: string | null,
  bodyText: string
): number {
  if (/(PerDay|per_day|daily|RPD|requests per day)/i.test(bodyText)) {
    return DEFAULT_DAILY_COOLDOWN_MS;
  }
  if (retryAfterHeader) {
    const secs = Number.parseFloat(retryAfterHeader);
    if (Number.isFinite(secs) && secs > 0) {
      return Math.min(
        DEFAULT_DAILY_COOLDOWN_MS,
        Math.max(5_000, Math.round(secs * 1000))
      );
    }
  }
  const delayMatch = bodyText.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i);
  if (delayMatch) {
    const secs = Number.parseFloat(delayMatch[1]);
    if (Number.isFinite(secs) && secs > 0) {
      return Math.min(
        DEFAULT_DAILY_COOLDOWN_MS,
        Math.max(5_000, Math.round(secs * 1000))
      );
    }
  }
  return DEFAULT_RPM_COOLDOWN_MS;
}

function recordModelSuccess(
  entry: KeyEntry,
  model: string,
  endpointMode: GeminiEndpointMode
): void {
  const st = getState();
  st.keyEndpointMode.set(entry.slotId, endpointMode);
  st.requestsToday += 1;
  st.fallbackHits += 1;
  st.lastModelUsed = model;
  st.lastError = null;
  st.perModelRequests.set(model, (st.perModelRequests.get(model) ?? 0) + 1);
  const ck = cooldownKey(entry.slotId, model);
  st.perKeyModelRequests.set(ck, (st.perKeyModelRequests.get(ck) ?? 0) + 1);
}

function isOverloadError(status: number, bodyText: string): boolean {
  if (status === 500 || status === 502 || status === 503 || status === 504) {
    return true;
  }
  return /(overloaded|high demand|UNAVAILABLE|RESOURCE_EXHAUSTED)/i.test(
    bodyText
  );
}

function isEndpointMismatchStatus(status: number, bodyText: string): boolean {
  if (status === 401 || status === 403) return true;
  if (
    status === 400 &&
    /(API_KEY_INVALID|API key not valid|invalid api key|PERMISSION_DENIED)/i.test(
      bodyText
    )
  ) {
    return true;
  }
  return false;
}

async function paceModelSlot(
  entry: KeyEntry,
  model: string,
  hasOtherOption: boolean,
  signal?: AbortSignal
): Promise<boolean> {
  const st = getState();
  const ck = cooldownKey(entry.slotId, model);
  const profile = getModelQuotaProfile(model);
  const usedToday = st.perKeyModelRequests.get(ck) ?? 0;
  if (usedToday >= profile.rpd) {
    markCooldown(entry.slotId, model, DEFAULT_DAILY_COOLDOWN_MS);
    return false;
  }

  const minIntervalMs = Math.max(500, Math.ceil(60_000 / profile.rpm));
  const now = Date.now();
  const scheduledAt = Math.max(now, st.nextSlotAt.get(ck) ?? now);
  const waitMs = scheduledAt - now;
  if (waitMs > MAX_PACE_WAIT_MS && hasOtherOption) {
    return false;
  }
  if (waitMs > 6_000) {
    return false;
  }
  st.nextSlotAt.set(ck, scheduledAt + minIntervalMs);
  if (waitMs <= 0) return true;

  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, waitMs);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  return !signal?.aborted;
}

interface GeminiGenerateResponse {
  candidates?: Array<{
    content?: {
      parts?: Array<{ text?: string }>;
    };
    finishReason?: string;
  }>;
}

function extractCandidateText(data: GeminiGenerateResponse | null): string | null {
  const parts = data?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts) || parts.length === 0) return null;
  const combined = parts
    .map((p) => (typeof p?.text === "string" ? p.text : ""))
    .join("")
    .trim();
  return combined || null;
}

function inferImageMimeType(rawBase64: string, explicitMime?: string): string {
  if (explicitMime && explicitMime.startsWith("image/")) return explicitMime;
  const match = rawBase64.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,/i);
  if (match?.[1]) return match[1].toLowerCase();
  const clean = rawBase64.replace(/^data:image\/[^;]+;base64,/, "");
  if (clean.startsWith("/9j/")) return "image/jpeg";
  if (clean.startsWith("UklGR")) return "image/webp";
  if (clean.startsWith("R0lGOD")) return "image/gif";
  return "image/png";
}

function stripDataUrlPrefix(rawBase64: string): string {
  return rawBase64.replace(/^data:[^;]+;base64,/, "").trim();
}

function linkAbortSignals(
  externalSignal: AbortSignal | undefined,
  timeoutMs: number
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onExternal = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener("abort", onExternal, { once: true });
    }
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternal);
    },
  };
}

interface InternalGeminiCallParams {
  contents: Array<{
    role?: "user" | "model";
    parts: Array<
      | { text: string }
      | { inline_data: { mime_type: string; data: string } }
    >;
  }>;
  system?: string;
  jsonMode?: boolean;
  maxOutputTokens?: number;
  temperature?: number;
  timeoutMs?: number;
  shouldStop?: () => boolean;
  externalSignal?: AbortSignal;
}

async function runGeminiGenerateWithRotation(
  params: InternalGeminiCallParams
): Promise<{ text: string; model: string } | null> {
  if (params.shouldStop?.()) return null;
  const entries = getEffectiveGeminiKeys();
  if (entries.length === 0) return null;
  const hasByokOnly = !isGeminiEnvEnabled() && entries.some((e) => e.isByok);
  const usableEntries = hasByokOnly
    ? entries.filter((e) => e.isByok)
    : entries;
  if (usableEntries.length === 0) return null;

  const st = getState();
  const timeoutMs = params.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const startKeyIdx = st.roundRobinCursor % usableEntries.length;
  st.roundRobinCursor = (st.roundRobinCursor + 1) % 1_000_000;

  let triedDiscovery = false;
  let models = getConfiguredModelList();

  for (let mIdx = 0; mIdx < models.length; mIdx += 1) {
    const model = models[mIdx];
    const hasOtherModel = mIdx < models.length - 1;

    for (let kOffset = 0; kOffset < usableEntries.length; kOffset += 1) {
      if (params.shouldStop?.() || params.externalSignal?.aborted) return null;
      // Keep BYOK key strictly first when present
      const entry =
        usableEntries[0].isByok && kOffset === 0
          ? usableEntries[0]
          : usableEntries[(startKeyIdx + kOffset) % usableEntries.length];
      if (isOnCooldown(entry.slotId, model)) continue;

      const paced = await paceModelSlot(
        entry,
        model,
        hasOtherModel || kOffset < usableEntries.length - 1,
        params.externalSignal
      );
      if (!paced || params.shouldStop?.()) continue;

      const buildBody = (withJsonMime: boolean) => ({
        ...(params.system
          ? { system_instruction: { parts: [{ text: params.system }] } }
          : {}),
        contents: params.contents,
        generationConfig: {
          temperature: params.temperature ?? 0.2,
          ...(params.maxOutputTokens
            ? { maxOutputTokens: params.maxOutputTokens }
            : {}),
          ...(withJsonMime ? { responseMimeType: "application/json" } : {}),
        },
      });

      const endpoints = getEndpointCandidates(entry);
      let moveToNextKey = false;

      for (let eIdx = 0; eIdx < endpoints.length; eIdx += 1) {
        const endpointMode = endpoints[eIdx];
        const hasFallbackEndpoint = eIdx < endpoints.length - 1;
        const url = buildGenerateUrl(endpointMode, model, false);

        for (const withJsonMime of params.jsonMode ? [true, false] : [false]) {
          const { signal, cleanup } = linkAbortSignals(
            params.externalSignal,
            timeoutMs
          );
          try {
            const res = await fetch(url, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "x-goog-api-key": entry.key,
              },
              body: JSON.stringify(buildBody(withJsonMime)),
              signal,
              cache: "no-store",
            });

            if (res.ok) {
              const data = (await res.json()) as GeminiGenerateResponse;
              const text = extractCandidateText(data);
              if (text) {
                recordModelSuccess(entry, model, endpointMode);
                return { text, model };
              }
              st.lastError = `Réponse vide (${model})`;
              moveToNextKey = true;
              break;
            }

            const errText = await res.text().catch(() => "");

            // HTTP 400 when requesting responseMimeType: retry without it once
            if (
              res.status === 400 &&
              withJsonMime &&
              !isEndpointMismatchStatus(res.status, errText)
            ) {
              continue;
            }

            if (isEndpointMismatchStatus(res.status, errText)) {
              if (hasFallbackEndpoint) {
                // Switch seamlessly between AI Studio and Vertex Express for AQ. keys
                break;
              }
              markCooldown(entry.slotId, model, DEFAULT_DAILY_COOLDOWN_MS);
              st.lastError = `Clé refusée (${res.status}) sur ${model}`;
              void logSystemError({
                source: "GEMINI",
                message: `Erreur auth Gemini (${res.status}) sur ${model}`,
                detail: errText.slice(0, 500),
              });
              moveToNextKey = true;
              break;
            }

            if (res.status === 404) {
              if (hasFallbackEndpoint) break;
              markCooldown(entry.slotId, model, DEFAULT_DAILY_COOLDOWN_MS);
              if (!triedDiscovery && endpointMode === "aistudio") {
                triedDiscovery = true;
                const discovered = await discoverFlashModels(entry.key);
                for (const dm of discovered) {
                  if (!models.includes(dm)) models = [...models, dm];
                }
              }
              st.lastError = `Modèle introuvable: ${model} (404)`;
              moveToNextKey = true;
              break;
            }

            if (res.status === 429 || isOverloadError(res.status, errText)) {
              if (res.status === 429) st.rateLimitHits += 1;
              const cdMs =
                res.status === 429
                  ? parseRetryAfterMs(res.headers.get("retry-after"), errText)
                  : DEFAULT_OVERLOAD_COOLDOWN_MS;
              markCooldown(entry.slotId, model, cdMs);
              st.lastError = `HTTP ${res.status} (${model}) — cooldown ${Math.round(cdMs / 1000)}s`;
              void logSystemError({
                source: "GEMINI",
                message: `Gemini ${res.status} sur ${model}`,
                detail: errText.slice(0, 500),
              });
              moveToNextKey = true;
              break;
            }

            st.lastError = `HTTP ${res.status} (${model})`;
            void logSystemError({
              source: "GEMINI",
              message: `Erreur HTTP ${res.status} sur ${model}`,
              detail: errText.slice(0, 500),
            });
            moveToNextKey = true;
            break;
          } catch (err) {
            if (params.externalSignal?.aborted) return null;
            markCooldown(entry.slotId, model, DEFAULT_TIMEOUT_COOLDOWN_MS);
            st.lastError =
              err instanceof Error ? err.message.slice(0, 200) : String(err);
            void logSystemError({
              source: "GEMINI",
              message: `Erreur réseau Gemini sur ${model}`,
              detail: st.lastError,
            });
            moveToNextKey = true;
            break;
          } finally {
            cleanup();
          }
        }

        if (moveToNextKey) break;
      }
    }
  }

  return null;
}

export async function callGeminiFreeJson<T>(params: {
  prompt: string;
  system?: string;
  maxOutputTokens?: number;
  temperature?: number;
  timeoutMs?: number;
  shouldStop?: () => boolean;
  parseFn: (raw: string) => T | null;
}): Promise<T | null> {
  const res = await runGeminiGenerateWithRotation({
    contents: [{ role: "user", parts: [{ text: params.prompt }] }],
    system: params.system,
    jsonMode: true,
    maxOutputTokens: params.maxOutputTokens ?? 2800,
    temperature: params.temperature ?? 0.2,
    timeoutMs: params.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    shouldStop: params.shouldStop,
  });
  if (!res) return null;
  return params.parseFn(res.text);
}

export async function callGeminiFreeText(params: {
  prompt: string;
  system?: string;
  maxOutputTokens?: number;
  temperature?: number;
  timeoutMs?: number;
  shouldStop?: () => boolean;
}): Promise<string | null> {
  const res = await runGeminiGenerateWithRotation({
    contents: [{ role: "user", parts: [{ text: params.prompt }] }],
    system: params.system,
    jsonMode: false,
    maxOutputTokens: params.maxOutputTokens ?? 2400,
    temperature: params.temperature ?? 0.25,
    timeoutMs: params.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    shouldStop: params.shouldStop,
  });
  return res?.text ?? null;
}

export async function callGeminiFreeVisionJson<T>(params: {
  imageBase64: string;
  mimeType?: string;
  prompt: string;
  system?: string;
  maxOutputTokens?: number;
  timeoutMs?: number;
  shouldStop?: () => boolean;
  parseFn: (raw: string) => T | null;
}): Promise<T | null> {
  const data = stripDataUrlPrefix(params.imageBase64);
  if (!data) return null;
  const mimeType = inferImageMimeType(params.imageBase64, params.mimeType);

  const res = await runGeminiGenerateWithRotation({
    contents: [
      {
        role: "user",
        parts: [
          { inline_data: { mime_type: mimeType, data } },
          { text: params.prompt },
        ],
      },
    ],
    system: params.system,
    jsonMode: true,
    maxOutputTokens: params.maxOutputTokens ?? 1800,
    temperature: 0.2,
    timeoutMs: params.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    shouldStop: params.shouldStop,
  });
  if (!res) return null;
  return params.parseFn(res.text);
}

export async function describeImageWithGeminiFree(
  imageBase64: string,
  promptContext?: string
): Promise<string | null> {
  const data = stripDataUrlPrefix(imageBase64);
  if (!data) return null;
  const mimeType = inferImageMimeType(imageBase64);

  const res = await runGeminiGenerateWithRotation({
    contents: [
      {
        role: "user",
        parts: [
          { inline_data: { mime_type: mimeType, data } },
          {
            text: `Analyse cette page/figure de cours universitaire vétérinaire en français. Décris les schémas, organes, espèces/races, courbes, relations fléchées et légendes visibles.${
              promptContext ? ` Contexte demandé : ${promptContext}` : ""
            }`,
          },
        ],
      },
    ],
    system:
      "Tu es un enseignant universitaire vétérinaire qui analyse des figures et schémas de cours. Réponds exclusivement en français à partir de l'image fournie.",
    jsonMode: false,
    maxOutputTokens: 1000,
    temperature: 0.2,
  });
  return res?.text ?? null;
}

export async function streamGeminiFreeChat(params: {
  systemPrompt: string;
  messages: Array<{ role: "user" | "assistant"; content: string }>;
  imageBase64?: string;
  signal?: AbortSignal;
}): Promise<{ stream: ReadableStream<string>; model: string } | null> {
  if (params.signal?.aborted) return null;
  const entries = getEffectiveGeminiKeys();
  if (entries.length === 0) return null;
  const hasByokOnly = !isGeminiEnvEnabled() && entries.some((e) => e.isByok);
  const usableEntries = hasByokOnly
    ? entries.filter((e) => e.isByok)
    : entries;
  if (usableEntries.length === 0) return null;

  const st = getState();
  const startKeyIdx = st.roundRobinCursor % usableEntries.length;
  st.roundRobinCursor = (st.roundRobinCursor + 1) % 1_000_000;

  let triedDiscovery = false;
  let models = getConfiguredModelList();

  const geminiContents = params.messages.map((m, idx) => {
    const isLastUser = idx === params.messages.length - 1 && m.role === "user";
    const parts: Array<
      { text: string } | { inline_data: { mime_type: string; data: string } }
    > = [{ text: m.content }];
    if (isLastUser && params.imageBase64) {
      const data = stripDataUrlPrefix(params.imageBase64);
      if (data) {
        parts.unshift({
          inline_data: {
            mime_type: inferImageMimeType(params.imageBase64),
            data,
          },
        });
      }
    }
    return {
      role: m.role === "assistant" ? ("model" as const) : ("user" as const),
      parts,
    };
  });

  const payload = JSON.stringify({
    system_instruction: { parts: [{ text: params.systemPrompt }] },
    contents: geminiContents,
    generationConfig: {
      temperature: 0.25,
      maxOutputTokens: 2048,
    },
  });

  for (let mIdx = 0; mIdx < models.length; mIdx += 1) {
    const model = models[mIdx];
    const hasOtherModel = mIdx < models.length - 1;

    for (let kOffset = 0; kOffset < usableEntries.length; kOffset += 1) {
      if (params.signal?.aborted) return null;
      const entry =
        usableEntries[0].isByok && kOffset === 0
          ? usableEntries[0]
          : usableEntries[(startKeyIdx + kOffset) % usableEntries.length];
      if (isOnCooldown(entry.slotId, model)) continue;

      const paced = await paceModelSlot(
        entry,
        model,
        hasOtherModel || kOffset < usableEntries.length - 1,
        params.signal
      );
      if (!paced || params.signal?.aborted) continue;

      const endpoints = getEndpointCandidates(entry);

      for (let eIdx = 0; eIdx < endpoints.length; eIdx += 1) {
        const endpointMode = endpoints[eIdx];
        const hasFallbackEndpoint = eIdx < endpoints.length - 1;
        const url = buildGenerateUrl(endpointMode, model, true);
        const { signal, cleanup } = linkAbortSignals(
          params.signal,
          DEFAULT_TIMEOUT_MS
        );

        try {
          const res = await fetch(url, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-goog-api-key": entry.key,
            },
            body: payload,
            signal,
            cache: "no-store",
          });

          if (!res.ok || !res.body) {
            const errText = await res.text().catch(() => "");
            cleanup();

            if (isEndpointMismatchStatus(res.status, errText)) {
              if (hasFallbackEndpoint) continue;
              markCooldown(entry.slotId, model, DEFAULT_DAILY_COOLDOWN_MS);
              st.lastError = `Clé refusée (${res.status}) sur ${model}`;
              break;
            }

            if (res.status === 404) {
              if (hasFallbackEndpoint) continue;
              markCooldown(entry.slotId, model, DEFAULT_DAILY_COOLDOWN_MS);
              if (!triedDiscovery && endpointMode === "aistudio") {
                triedDiscovery = true;
                const discovered = await discoverFlashModels(entry.key);
                for (const dm of discovered) {
                  if (!models.includes(dm)) models = [...models, dm];
                }
              }
              st.lastError = `Modèle stream introuvable: ${model} (404)`;
              break;
            }

            if (res.status === 429 || isOverloadError(res.status, errText)) {
              if (res.status === 429) st.rateLimitHits += 1;
              const cdMs =
                res.status === 429
                  ? parseRetryAfterMs(res.headers.get("retry-after"), errText)
                  : DEFAULT_OVERLOAD_COOLDOWN_MS;
              markCooldown(entry.slotId, model, cdMs);
              st.lastError = `HTTP ${res.status} (${model}) — cooldown ${Math.round(cdMs / 1000)}s`;
              void logSystemError({
                source: "GEMINI",
                message: `Gemini stream ${res.status} sur ${model}`,
                detail: errText.slice(0, 500),
              });
              break;
            }

            st.lastError = `HTTP stream ${res.status} (${model})`;
            void logSystemError({
              source: "GEMINI",
              message: `Erreur stream Gemini (${res.status}) sur ${model}`,
              detail: errText.slice(0, 500),
            });
            break;
          }

          recordModelSuccess(entry, model, endpointMode);

          const reader = res.body.getReader();
          const decoder = new TextDecoder();

          const textStream = new ReadableStream<string>({
            async start(controller) {
              let buffer = "";
              try {
                while (true) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  buffer += decoder.decode(value, { stream: true });
                  const lines = buffer.split(/\r?\n/);
                  buffer = lines.pop() ?? "";
                  for (const line of lines) {
                    const trimmed = line.trim();
                    if (!trimmed.startsWith("data:")) continue;
                    const jsonStr = trimmed.slice(5).trim();
                    if (!jsonStr || jsonStr === "[DONE]") continue;
                    try {
                      const parsed = JSON.parse(
                        jsonStr
                      ) as GeminiGenerateResponse;
                      const text = extractCandidateText(parsed);
                      if (text) {
                        controller.enqueue(text);
                      }
                    } catch {
                      // Skip incomplete SSE JSON chunk
                    }
                  }
                }
                controller.close();
              } catch (err) {
                controller.error(err);
              } finally {
                cleanup();
              }
            },
            cancel() {
              cleanup();
              void reader.cancel().catch(() => null);
            },
          });

          return { stream: textStream, model };
        } catch (err) {
          cleanup();
          if (params.signal?.aborted) return null;
          markCooldown(entry.slotId, model, DEFAULT_TIMEOUT_COOLDOWN_MS);
          st.lastError =
            err instanceof Error ? err.message.slice(0, 200) : String(err);
          void logSystemError({
            source: "GEMINI",
            message: `Erreur réseau stream Gemini sur ${model}`,
            detail: st.lastError,
          });
          break;
        }
      }
    }
  }

  return null;
}
