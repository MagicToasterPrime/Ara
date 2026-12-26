const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function isValidEmail(email: string): boolean {
  return email.length <= 254 && EMAIL_RE.test(email);
}

/**
 * Validates URLs rendered in images/links: allows relative paths starting with "/"
 * (excluding protocol-relative "//") and http/https URLs only.
 */
export function sanitizeUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Strict SVG sanitizer to mitigate stored XSS before rendering SVG via
 * dangerouslySetInnerHTML or persisting user-edited SVG artifacts.
 */
export function sanitizeSvg(raw: string): string {
  if (!raw || typeof raw !== "string") return "";

  let cleaned = raw;

  // Remove dangerous element blocks (including inner content)
  cleaned = cleaned.replace(
    /<\s*(script|foreignObject|iframe|object|embed|applet|base|meta|link)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi,
    ""
  );
  // Remove self-closing or unclosed dangerous elements
  cleaned = cleaned.replace(
    /<\s*(script|foreignObject|iframe|object|embed|applet|base|meta|link)\b[^>]*\/?>/gi,
    ""
  );

  // Strip dangerous CSS constructs inside <style> blocks
  cleaned = cleaned.replace(
    /(<\s*style\b[^>]*>)([\s\S]*?)(<\s*\/\s*style\s*>)/gi,
    (_m, open: string, css: string, close: string) => {
      const safeCss = css
        .replace(/@import[^;]*;/gi, "")
        .replace(/expression\s*\([^)]*\)/gi, "")
        .replace(/javascript\s*:/gi, "")
        .replace(/vbscript\s*:/gi, "");
      return `${open}${safeCss}${close}`;
    }
  );

  // Strip inline event handlers (on*="...", on*='...', on*=value)
  cleaned = cleaned.replace(
    /\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi,
    ""
  );

  // Strip javascript:, vbscript:, and data:text/html URLs in href / xlink:href / src / action / formaction
  cleaned = cleaned.replace(
    /\s+(xlink:href|href|src|action|formaction)\s*=\s*(?:"\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^"]*"|'\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^']*'|\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^\s>]*)/gi,
    ""
  );

  // Strip CSS url(javascript:...) inside inline style attributes
  cleaned = cleaned.replace(
    /style\s*=\s*(["'])([\s\S]*?)\1/gi,
    (_m, quote: string, val: string) => {
      const safeVal = val
        .replace(/expression\s*\([^)]*\)/gi, "")
        .replace(/javascript\s*:/gi, "")
        .replace(/vbscript\s*:/gi, "");
      return `style=${quote}${safeVal}${quote}`;
    }
  );

  return cleaned.trim();
}
