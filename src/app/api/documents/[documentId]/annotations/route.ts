import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import {
  getUserPdfAnnotations,
  upsertUserPdfAnnotation,
  type PdfHighlightRect,
} from "@/lib/pdf-annotations";

export async function GET(
  _req: Request,
  { params }: { params: { documentId: string } }
) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Non authentifié" }, { status: 401 });
  }

  try {
    const annotations = await getUserPdfAnnotations(user.id, params.documentId);
    return NextResponse.json({ annotations });
  } catch (error) {
    console.error("[PDF Annotations GET] Error:", error);
    return NextResponse.json(
      { error: "Impossible de charger les annotations." },
      { status: 500 }
    );
  }
}

export async function POST(
  req: Request,
  { params }: { params: { documentId: string } }
) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Non authentifié" }, { status: 401 });
  }

  try {
    const body = (await req.json()) as {
      pageNumber?: number;
      isBookmarked?: boolean;
      noteText?: string;
      highlights?: PdfHighlightRect[];
    };

    const pageNumber = Number(body.pageNumber);
    if (!Number.isFinite(pageNumber) || pageNumber < 1 || pageNumber > 5000) {
      return NextResponse.json(
        { error: "Numéro de page invalide." },
        { status: 400 }
      );
    }

    const docExists = await prisma.document.findUnique({
      where: { id: params.documentId },
      select: { id: true },
    });
    if (!docExists) {
      return NextResponse.json(
        { error: "Document introuvable." },
        { status: 404 }
      );
    }

    const safeNoteText =
      typeof body.noteText === "string" ? body.noteText.slice(0, 10_000) : "";
    const safeHighlights = Array.isArray(body.highlights)
      ? body.highlights.slice(0, 200)
      : [];

    await upsertUserPdfAnnotation({
      userId: user.id,
      documentId: params.documentId,
      pageNumber: Math.floor(pageNumber),
      isBookmarked: Boolean(body.isBookmarked),
      noteText: safeNoteText,
      highlights: safeHighlights,
    });

    const annotations = await getUserPdfAnnotations(user.id, params.documentId);
    return NextResponse.json({ annotations });
  } catch (error) {
    console.error("[PDF Annotations POST] Error:", error);
    return NextResponse.json(
      { error: "Impossible d'enregistrer l'annotation." },
      { status: 500 }
    );
  }
}
