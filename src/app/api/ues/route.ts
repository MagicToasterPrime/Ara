import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getCurrentUser } from "@/lib/auth";
import { normalizeClassLevel } from "@/lib/class-levels";
import { getAllUeMetaMap, setUeMeta } from "@/lib/ue-meta";

export async function GET() {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Non authentifié" }, { status: 401 });
  }

  const [ues, metaMap, chapterCounts, docAggRows] = await Promise.all([
    prisma.uE.findMany({
      orderBy: [{ order: "asc" }, { code: "asc" }],
      include: {
        roles: {
          include: {
            user: {
              select: { id: true, name: true, email: true },
            },
          },
        },
        channels: {
          select: { id: true, name: true, type: true },
        },
        whiteboards: {
          where: {
            OR: [
              { isIntegrated: true },
              { isPublic: true },
              { creatorId: user.id },
            ],
          },
          select: {
            id: true,
            title: true,
            isIntegrated: true,
            isPublic: true,
            updatedAt: true,
          },
        },
      },
    }),
    getAllUeMetaMap(),
    prisma.chapter.groupBy({
      by: ["ueId"],
      _count: { _all: true },
    }),
    prisma.$queryRaw<
      Array<{
        ueId: string;
        category: string;
        isPinned: boolean;
        cnt: number;
      }>
    >`
      SELECT c."ueId" AS "ueId",
             d."category"::text AS "category",
             d."isPinned" AS "isPinned",
             COUNT(*)::int AS "cnt"
      FROM "Document" d
      JOIN "Chapter" c ON c."id" = d."chapterId"
      GROUP BY c."ueId", d."category", d."isPinned"
    `,
  ]);

  const chapterCountMap = new Map<string, number>();
  for (const row of chapterCounts) {
    chapterCountMap.set(row.ueId, row._count._all);
  }

  const docStatsMap = new Map<
    string,
    { officialCount: number; noteCount: number; pinnedNoteCount: number }
  >();
  for (const row of docAggRows) {
    const entry = docStatsMap.get(row.ueId) || {
      officialCount: 0,
      noteCount: 0,
      pinnedNoteCount: 0,
    };
    const count = Number(row.cnt || 0);
    if (row.category === "OFFICIAL_COURSE") {
      entry.officialCount += count;
    } else if (row.category === "STUDENT_NOTE") {
      entry.noteCount += count;
      if (row.isPinned) entry.pinnedNoteCount += count;
    }
    docStatsMap.set(row.ueId, entry);
  }

  const payload = ues.map((ue) => {
    const stats = docStatsMap.get(ue.id) || {
      officialCount: 0,
      noteCount: 0,
      pinnedNoteCount: 0,
    };
    const meta = metaMap.get(ue.id);

    return {
      id: ue.id,
      code: ue.code,
      title: ue.title,
      description: ue.description,
      semester: ue.semester,
      classLevel: meta?.classLevel ?? "VET2",
      examType: meta?.examType ?? "PARTIEL",
      examDate: meta?.examDate ?? null,
      coeff: meta?.coeff ?? 4,
      accentColor: ue.accentColor,
      order: ue.order,
      updatedAt: ue.updatedAt,
      roles: ue.roles,
      chapterCount: chapterCountMap.get(ue.id) ?? 0,
      officialCount: stats.officialCount,
      noteCount: stats.noteCount,
      pinnedNoteCount: stats.pinnedNoteCount,
      totalDocCount: stats.officialCount + stats.noteCount,
      channels: ue.channels,
      whiteboards: ue.whiteboards,
    };
  });

  return NextResponse.json({ ues: payload });
}

export async function POST(req: Request) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Non authentifié" }, { status: 401 });
  }
  if (user.globalRole !== "YEAR_ADMIN") {
    return NextResponse.json(
      { error: "Réservé au Responsable d'Année (YEAR_ADMIN)" },
      { status: 403 }
    );
  }

  try {
    const body = (await req.json()) as {
      code?: string;
      title?: string;
      description?: string;
      semester?: string;
      classLevel?: string;
      examType?: string;
      examDate?: string | null;
      coeff?: number;
      accentColor?: string;
      order?: number;
      skipDefaultChapter?: boolean;
    };

    const code = body.code?.trim().toUpperCase() || "";
    const title = body.title?.trim() || "";
    const description = body.description?.trim() || "";
    const semester = body.semester?.trim().toUpperCase() || "S1";
    const classLevel = normalizeClassLevel(body.classLevel);
    const examType = (body.examType?.trim() || "PARTIEL").toUpperCase();
    const examDate = body.examDate?.trim() || null;
    const coeff = Number.isFinite(body.coeff) ? Number(body.coeff) : 4;
    const accentColor = body.accentColor?.trim() || "#D99B26";
    const order = Number.isFinite(body.order) ? Number(body.order) : 0;

    if (!code || !title) {
      return NextResponse.json(
        { error: "Le code et le titre de l'UE sont requis." },
        { status: 400 }
      );
    }

    const existing = await prisma.uE.findUnique({ where: { code } });
    if (existing) {
      return NextResponse.json(
        { error: `Une UE avec le code ${code} existe déjà.` },
        { status: 409 }
      );
    }

    const slug = code.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    const channelName = `#ue-${slug}`;

    const ue = await prisma.$transaction(async (tx) => {
      const created = await tx.uE.create({
        data: {
          code,
          title,
          description,
          semester,
          accentColor,
          order,
        },
      });

      if (!body.skipDefaultChapter) {
        await tx.chapter.create({
          data: {
            ueId: created.id,
            title: "Chapitre 1 — Introduction",
            order: 1,
          },
        });
      }

      const existingChannel = await tx.channel.findUnique({
        where: { name: channelName },
      });

      await tx.channel.create({
        data: {
          name: existingChannel ? `${channelName}-${created.id.slice(-4)}` : channelName,
          type: "UE_CHANNEL",
          ueId: created.id,
        },
      });

      return created;
    });

    await setUeMeta(ue.id, {
      classLevel,
      examType,
      examDate,
      coeff,
    });

    return NextResponse.json(
      {
        ue: {
          ...ue,
          classLevel,
          examType,
          examDate,
          coeff,
        },
      },
      { status: 201 }
    );
  } catch (error) {
    console.error("[UEs POST] Error:", error);
    return NextResponse.json(
      { error: "Erreur lors de la création de l'UE." },
      { status: 500 }
    );
  }
}
