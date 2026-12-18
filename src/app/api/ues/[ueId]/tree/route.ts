import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getCurrentUser } from "@/lib/auth";
import {
  getUeChapterHierarchyMap,
  setChapterHierarchyMeta,
} from "@/lib/chapter-hierarchy";

export async function POST(
  req: Request,
  { params }: { params: { ueId: string } }
) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Non authentifié" }, { status: 401 });
  }

  try {
    const ue = await prisma.uE.findUnique({
      where: { id: params.ueId },
      select: { id: true },
    });
    if (!ue) {
      return NextResponse.json({ error: "UE introuvable" }, { status: 404 });
    }

    const body = (await req.json()) as {
      folderPaths?: string[][];
      baseParentId?: string | null;
      needRootFallback?: boolean;
    };

    const rawPaths = Array.isArray(body.folderPaths) ? body.folderPaths : [];
    const needRootFallback = Boolean(body.needRootFallback);

    const [chapters, hierarchyMap] = await Promise.all([
      prisma.chapter.findMany({
        where: { ueId: params.ueId },
        orderBy: { order: "asc" },
        select: {
          id: true,
          title: true,
          order: true,
          _count: { select: { documents: true } },
        },
      }),
      getUeChapterHierarchyMap(params.ueId),
    ]);

    const rawBaseParentId = body.baseParentId?.trim() || null;
    const validBaseParentId =
      rawBaseParentId && chapters.some((c) => c.id === rawBaseParentId)
        ? rawBaseParentId
        : null;
    const inheritedTheme = validBaseParentId
      ? hierarchyMap.get(validBaseParentId)?.theme || ""
      : "";

    const lookup = new Map<string, string>();
    let nextOrder = 1;

    for (const ch of chapters) {
      if (ch.order >= nextOrder) nextOrder = ch.order + 1;
      const meta = hierarchyMap.get(ch.id);
      const pid = meta?.parentId || null;
      const key = `${pid ?? "__ROOT__"}::${ch.title.trim().toLowerCase()}`;
      if (!lookup.has(key)) {
        lookup.set(key, ch.id);
      }
    }

    // Collect every unique prefix path sorted by depth ascending
    const prefixMap = new Map<string, string[]>();
    for (const segs of rawPaths) {
      if (!Array.isArray(segs)) continue;
      const cleanSegs = segs.map((s) => String(s || "").trim()).filter(Boolean);
      for (let len = 1; len <= cleanSegs.length; len += 1) {
        const prefix = cleanSegs.slice(0, len);
        const key = prefix.join("/");
        if (!prefixMap.has(key)) {
          prefixMap.set(key, prefix);
        }
      }
    }

    const sortedPrefixes = Array.from(prefixMap.entries()).sort(
      (a, b) => a[1].length - b[1].length || a[0].localeCompare(b[0])
    );

    const pathMap: Record<string, string> = {};
    let createdCount = 0;

    for (const [fullKey, segments] of sortedPrefixes) {
      let currentParentId: string | null = validBaseParentId;
      for (let i = 0; i < segments.length; i += 1) {
        const segTitle = segments[i];
        const partialKey = segments.slice(0, i + 1).join("/");
        if (pathMap[partialKey]) {
          currentParentId = pathMap[partialKey];
          continue;
        }

        const lookupKey = `${currentParentId ?? "__ROOT__"}::${segTitle.toLowerCase()}`;
        const existingId = lookup.get(lookupKey);
        if (existingId) {
          pathMap[partialKey] = existingId;
          currentParentId = existingId;
          continue;
        }

        const created = await prisma.chapter.create({
          data: {
            ueId: params.ueId,
            title: segTitle,
            order: nextOrder,
          },
        });
        nextOrder += 1;
        await setChapterHierarchyMeta(created.id, {
          theme: inheritedTheme,
          parentId: currentParentId,
        });

        lookup.set(lookupKey, created.id);
        pathMap[partialKey] = created.id;
        currentParentId = created.id;
        createdCount += 1;
      }
      if (currentParentId) {
        pathMap[fullKey] = currentParentId;
      }
    }

    let rootChapterId: string | null = validBaseParentId;
    if (needRootFallback && !rootChapterId) {
      const existingGeneral = lookup.get("__ROOT__::général") || lookup.get("__ROOT__::general");
      if (existingGeneral) {
        rootChapterId = existingGeneral;
      } else {
        const emptyDefault = chapters.find(
          (ch) =>
            !(hierarchyMap.get(ch.id)?.parentId) &&
            ch._count.documents === 0 &&
            ch.title.trim().toLowerCase() === "chapitre 1 — introduction"
        );
        if (emptyDefault) {
          rootChapterId = emptyDefault.id;
        } else {
          const createdRoot = await prisma.chapter.create({
            data: {
              ueId: params.ueId,
              title: "Général",
              order: nextOrder,
            },
          });
          await setChapterHierarchyMeta(createdRoot.id, {
            theme: "",
            parentId: null,
          });
          rootChapterId = createdRoot.id;
          createdCount += 1;
        }
      }
    }

    return NextResponse.json({
      pathMap,
      rootChapterId,
      createdCount,
    });
  } catch (error) {
    console.error("[UE Tree POST] Error:", error);
    return NextResponse.json(
      { error: "Impossible de créer l'arborescence." },
      { status: 500 }
    );
  }
}
