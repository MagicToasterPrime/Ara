import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import { extractCourseImagesFromDocument } from "@/lib/course-images";
import { prisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";

export async function GET(
  _req: Request,
  { params }: { params: { documentId: string } }
) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Non authentifié" }, { status: 401 });
  }

  const doc = await prisma.document.findUnique({
    where: { id: params.documentId },
    select: {
      id: true,
      title: true,
      fileName: true,
      mimeType: true,
      localPath: true,
      chapter: {
        select: {
          title: true,
          ue: { select: { id: true, code: true, title: true } },
        },
      },
    },
  });

  if (!doc) {
    return NextResponse.json(
      { error: "Document introuvable." },
      { status: 404 }
    );
  }

  const images = await extractCourseImagesFromDocument({
    id: doc.id,
    title: doc.title,
    fileName: doc.fileName,
    mimeType: doc.mimeType,
    localPath: doc.localPath,
    chapterTitle: doc.chapter.title,
    ueId: doc.chapter.ue.id,
    ueCode: doc.chapter.ue.code,
    ueTitle: doc.chapter.ue.title,
  });

  return NextResponse.json({ images });
}
