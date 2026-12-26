import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import { readExtractedImageBuffer } from "@/lib/course-images";
import { runWithUserGeminiKey } from "@/lib/gemini-free";
import {
  detectSchemaOcclusions,
  type RawDetectedTextBox,
} from "@/lib/schema-occlusion";
import {
  getSystemSettings,
  hydrateAdminGeminiKeys,
} from "@/lib/system-settings";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Non authentifié" }, { status: 401 });
  }

  try {
    const body = (await req.json()) as {
      imageDataUrl?: string;
      documentId?: string;
      imageFileName?: string;
      pdfTextBoxes?: RawDetectedTextBox[];
      contextText?: string;
      slideTitle?: string;
      useAiRefinement?: boolean;
    };

    let imageBuffer: Buffer | null = null;
    let mimeType = "image/png";
    let imageBase64 = body.imageDataUrl;

    if (body.imageDataUrl) {
      const m = /^data:(image\/[a-zA-Z+]+);base64,(.+)$/.exec(
        body.imageDataUrl
      );
      if (m) {
        mimeType = m[1];
        imageBuffer = Buffer.from(m[2], "base64");
      } else {
        imageBuffer = Buffer.from(body.imageDataUrl, "base64");
      }
    } else if (body.documentId && body.imageFileName) {
      const found = await readExtractedImageBuffer(
        body.documentId,
        body.imageFileName
      );
      if (found) {
        imageBuffer = found.buffer;
        mimeType = found.mimeType;
        imageBase64 = `data:${mimeType};base64,${imageBuffer.toString("base64")}`;
      }
    }

    if (!imageBuffer || imageBuffer.byteLength < 64) {
      return NextResponse.json(
        { error: "Image requise pour la détection des légendes." },
        { status: 400 }
      );
    }

    await hydrateAdminGeminiKeys();
    const settings = await getSystemSettings();
    const allowAi =
      Boolean(settings.userAiAndSpixEnabled) && body.useAiRefinement !== false;

    const rawByokHeader = settings.geminiByokEnabled
      ? (req.headers.get("x-ara-gemini-key") || "").trim()
      : "";
    const userByokKey = rawByokHeader.length >= 10 ? rawByokHeader : null;

    const result = await runWithUserGeminiKey(userByokKey, () =>
      detectSchemaOcclusions({
        imageBuffer,
        imageBase64,
        mimeType,
        pdfTextBoxes: Array.isArray(body.pdfTextBoxes)
          ? body.pdfTextBoxes
          : undefined,
        contextText: body.contextText,
        slideTitle: body.slideTitle,
        useAiRefinement: allowAi,
        shouldStop: () => req.signal.aborted,
      })
    );

    return NextResponse.json(result);
  } catch (err) {
    console.error("[API Occlusion] Error:", err);
    return NextResponse.json(
      { error: "Erreur lors de la détection automatique des légendes." },
      { status: 500 }
    );
  }
}
