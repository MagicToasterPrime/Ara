import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import { readExtractedImageBuffer } from "@/lib/course-images";

export const dynamic = "force-dynamic";

export async function GET(
  _req: Request,
  { params }: { params: { documentId: string; imageName: string } }
) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Non authentifié" }, { status: 401 });
  }

  if (
    !/^[a-zA-Z0-9_-]+$/.test(params.documentId) ||
    !/^[a-zA-Z0-9._-]+$/.test(params.imageName)
  ) {
    return NextResponse.json({ error: "Paramètre invalide." }, { status: 400 });
  }

  const found = await readExtractedImageBuffer(
    params.documentId,
    params.imageName
  );
  if (!found) {
    return NextResponse.json({ error: "Image introuvable." }, { status: 404 });
  }

  return new Response(new Uint8Array(found.buffer), {
    status: 200,
    headers: {
      "Content-Type": found.mimeType,
      "Content-Length": String(found.buffer.byteLength),
      "Cache-Control": "private, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
