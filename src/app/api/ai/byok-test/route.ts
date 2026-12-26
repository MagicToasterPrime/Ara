import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import { testGeminiApiKey } from "@/lib/gemini-free";
import { checkRateLimit } from "@/lib/security";
import { getSystemSettings } from "@/lib/system-settings";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json(
      { ok: false, error: "Authentification requise." },
      { status: 401 }
    );
  }

  const settings = await getSystemSettings();
  if (!settings.geminiByokEnabled && user.globalRole !== "YEAR_ADMIN") {
    return NextResponse.json(
      {
        ok: false,
        error: "Le mode BYOK est actuellement désactivé par l'administrateur.",
      },
      { status: 403 }
    );
  }

  const rl = checkRateLimit(`byok-test:${user.id}`, 10, 5 * 60 * 1000);
  if (!rl.allowed) {
    return NextResponse.json(
      {
        ok: false,
        error: `Trop de tests rapprochés. Réessayez dans ${rl.retryAfterSec}s.`,
      },
      { status: 429 }
    );
  }

  const rawKey = req.headers.get("x-ara-gemini-key") || "";
  const result = await testGeminiApiKey(rawKey);
  return NextResponse.json(result, { status: result.ok ? 200 : 400 });
}
