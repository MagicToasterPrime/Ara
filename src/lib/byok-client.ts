export const BYOK_STORAGE_KEY = "ara_user_gemini_key_v1";
export const BYOK_EVENT_NAME = "ara-byok-updated";

export function getStoredUserGeminiKey(): string {
  if (typeof window === "undefined") return "";
  try {
    return (window.localStorage.getItem(BYOK_STORAGE_KEY) || "").trim();
  } catch {
    return "";
  }
}

export function setStoredUserGeminiKey(rawKey: string): string {
  const clean = rawKey.trim();
  if (typeof window !== "undefined") {
    try {
      if (clean) {
        window.localStorage.setItem(BYOK_STORAGE_KEY, clean);
      } else {
        window.localStorage.removeItem(BYOK_STORAGE_KEY);
      }
      window.dispatchEvent(
        new CustomEvent(BYOK_EVENT_NAME, { detail: { configured: Boolean(clean) } })
      );
    } catch {
      // Ignore storage access errors in restricted contexts
    }
  }
  return clean;
}

export function clearStoredUserGeminiKey(): void {
  setStoredUserGeminiKey("");
}

export function getByokHeaders(): Record<string, string> {
  const key = getStoredUserGeminiKey();
  if (!key) return {};
  return { "x-ara-gemini-key": key };
}
