import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { canManageUE, getCurrentUser } from "@/lib/auth";
import {
  ensureStudioSchema,
  invalidateStudioArtifactCache,
  type StudioArtifactContent,
} from "@/lib/studio";

export async function PATCH(
  req: Request,
  { params }: { params: { id: string } }
) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Non authentifié" }, { status: 401 });
  }

  await ensureStudioSchema();

  const existing = await prisma.studyArtifact.findUnique({
    where: { id: params.id },
  });

  if (!existing) {
    return NextResponse.json(
      { error: "Production introuvable." },
      { status: 404 }
    );
  }

  const canManageExistingUe = existing.ueId
    ? await canManageUE(user.id, user.globalRole, existing.ueId)
    : false;

  if (existing.userId !== user.id && !canManageExistingUe) {
    return NextResponse.json({ error: "Accès refusé." }, { status: 403 });
  }

  const body = (await req.json()) as {
    isPublic?: boolean;
    title?: string;
    content?: StudioArtifactContent;
  };

  let nextContentJson: string | undefined;
  if (body.content !== undefined) {
    if (
      !body.content ||
      typeof body.content !== "object" ||
      body.content.kind !== existing.kind
    ) {
      return NextResponse.json(
        { error: "Type de contenu incohérent avec l'artefact cible." },
        { status: 400 }
      );
    }
    nextContentJson = JSON.stringify(body.content);
  }

  const artifact = await prisma.studyArtifact.update({
    where: { id: params.id },
    data: {
      ...(body.isPublic !== undefined ? { isPublic: Boolean(body.isPublic) } : {}),
      ...(body.title?.trim() ? { title: body.title.trim() } : {}),
      ...(nextContentJson !== undefined ? { contentJson: nextContentJson } : {}),
    },
    include: {
      user: { select: { id: true, name: true } },
      ue: { select: { id: true, code: true, title: true } },
    },
  });

  invalidateStudioArtifactCache(params.id);
  return NextResponse.json({ artifact });
}

export async function DELETE(
  _req: Request,
  { params }: { params: { id: string } }
) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Non authentifié" }, { status: 401 });
  }

  await ensureStudioSchema();

  const existing = await prisma.studyArtifact.findUnique({
    where: { id: params.id },
  });

  if (!existing) {
    return NextResponse.json(
      { error: "Production introuvable." },
      { status: 404 }
    );
  }

  if (existing.userId !== user.id && user.globalRole !== "YEAR_ADMIN") {
    return NextResponse.json({ error: "Accès refusé." }, { status: 403 });
  }

  await prisma.studyArtifact.delete({ where: { id: params.id } });
  invalidateStudioArtifactCache(params.id);
  return NextResponse.json({ deleted: true });
}
