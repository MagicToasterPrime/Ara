import crypto from "node:crypto";
import { normalizeClassLevel } from "@/lib/class-levels";
import { prisma } from "@/lib/prisma";
import { ensureUeMetaSchema, getAllUeMetaMap, setUeMeta } from "@/lib/ue-meta";

export interface CalendarExamUe {
  ueId: string;
  ueCode: string;
  ueTitle: string;
  accentColor: string;
  examType: string;
  examDate: string | null;
  isPersonalOverride: boolean;
  coeff: number;
  daysRemaining: number | null;
  documentCount: number;
  completedTasks: number;
  totalTasks: number;
}

export interface RevisionCalendarTaskItem {
  id: string;
  documentId: string;
  documentTitle: string;
  fileName: string;
  pageCount: number;
  mimeType: string;
  chapterTitle: string;
  ueId: string;
  ueCode: string;
  ueTitle: string;
  accentColor: string;
  dateKey: string;
  passNumber: 1 | 2 | 3;
  estimatedMinutes: number;
  completed: boolean;
  completedAt: string | null;
}

export interface RevisionCalendarPrefs {
  dailyMinutes: number;
  studyDays: number[]; // 0 = Sun ... 6 = Sat
  personalExamDates: Record<string, string>;
}

export interface RevisionCalendarPayload {
  todayKey: string;
  prefs: RevisionCalendarPrefs;
  exams: CalendarExamUe[];
  tasks: RevisionCalendarTaskItem[];
  stats: {
    totalDocuments: number;
    totalTasks: number;
    completedTasks: number;
    overdueTasks: number;
    todayMinutes: number;
    todayCount: number;
  };
}

let calendarSchemaEnsured = false;

export async function ensureRevisionCalendarSchema(): Promise<void> {
  if (calendarSchemaEnsured) return;
  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "RevisionCalendarTask" (
        "id" TEXT NOT NULL,
        "userId" TEXT NOT NULL,
        "documentId" TEXT NOT NULL,
        "ueId" TEXT NOT NULL,
        "dateKey" TEXT NOT NULL,
        "passNumber" INTEGER NOT NULL DEFAULT 1,
        "estimatedMinutes" INTEGER NOT NULL DEFAULT 25,
        "completed" BOOLEAN NOT NULL DEFAULT false,
        "completedAt" TIMESTAMP(3),
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "RevisionCalendarTask_pkey" PRIMARY KEY ("id")
      );
    `);
    await prisma.$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS "RevisionCalendarTask_userId_dateKey_idx"
      ON "RevisionCalendarTask"("userId", "dateKey");
    `);
    await prisma.$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS "RevisionCalendarTask_userId_documentId_idx"
      ON "RevisionCalendarTask"("userId", "documentId");
    `);
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "RevisionCalendarPrefs" (
        "userId" TEXT NOT NULL,
        "dailyMinutes" INTEGER NOT NULL DEFAULT 90,
        "studyDaysJson" TEXT NOT NULL DEFAULT '[0,1,2,3,4,5,6]',
        "personalExamDatesJson" TEXT NOT NULL DEFAULT '{}',
        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "RevisionCalendarPrefs_pkey" PRIMARY KEY ("userId")
      );
    `);
    calendarSchemaEnsured = true;
  } catch (err) {
    console.warn("[RevisionCalendar] Schema check warning:", err);
  }
}

export function getParisTodayKey(): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Paris",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const y = parts.find((p) => p.type === "year")?.value || "2026";
  const m = parts.find((p) => p.type === "month")?.value || "01";
  const d = parts.find((p) => p.type === "day")?.value || "01";
  return `${y}-${m}-${d}`;
}

function parseDateKeyToUtcMs(dateKey: string): number {
  const [y, m, d] = dateKey.split("-").map((n) => Number.parseInt(n, 10));
  return Date.UTC(y || 2026, (m || 1) - 1, d || 1);
}

function addDaysToKey(dateKey: string, deltaDays: number): string {
  const ms = parseDateKeyToUtcMs(dateKey) + deltaDays * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

function diffDaysKeys(fromKey: string, toKey: string): number {
  return Math.round(
    (parseDateKeyToUtcMs(toKey) - parseDateKeyToUtcMs(fromKey)) / 86_400_000
  );
}

function getWeekdayOfKey(dateKey: string): number {
  return new Date(parseDateKeyToUtcMs(dateKey)).getUTCDay();
}

function isValidDateKey(raw: string | null | undefined): raw is string {
  return Boolean(raw && /^\d{4}-\d{2}-\d{2}$/.test(raw.trim()));
}

async function getUserPrefs(userId: string): Promise<RevisionCalendarPrefs> {
  await ensureRevisionCalendarSchema();
  const rows = await prisma.$queryRaw<
    Array<{
      dailyMinutes: number;
      studyDaysJson: string;
      personalExamDatesJson: string;
    }>
  >`
    SELECT "dailyMinutes", "studyDaysJson", "personalExamDatesJson"
    FROM "RevisionCalendarPrefs"
    WHERE "userId" = ${userId}
    LIMIT 1
  `;

  if (rows.length === 0) {
    return {
      dailyMinutes: 90,
      studyDays: [0, 1, 2, 3, 4, 5, 6],
      personalExamDates: {},
    };
  }

  let studyDays = [0, 1, 2, 3, 4, 5, 6];
  try {
    const parsed = JSON.parse(rows[0].studyDaysJson);
    if (Array.isArray(parsed) && parsed.length > 0) {
      studyDays = parsed
        .map((n) => Number(n))
        .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6);
    }
  } catch {
    // Keep default
  }
  if (studyDays.length === 0) studyDays = [0, 1, 2, 3, 4, 5, 6];

  let personalExamDates: Record<string, string> = {};
  try {
    const parsed = JSON.parse(rows[0].personalExamDatesJson);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === "string" && isValidDateKey(v)) {
          personalExamDates[k] = v.trim();
        }
      }
    }
  } catch {
    // Keep empty
  }

  return {
    dailyMinutes: Math.max(
      20,
      Math.min(480, Number(rows[0].dailyMinutes) || 90)
    ),
    studyDays,
    personalExamDates,
  };
}

async function saveUserPrefs(
  userId: string,
  prefs: RevisionCalendarPrefs
): Promise<void> {
  await ensureRevisionCalendarSchema();
  const studyJson = JSON.stringify(prefs.studyDays);
  const examJson = JSON.stringify(prefs.personalExamDates);
  const existing = await prisma.$queryRaw<Array<{ userId: string }>>`
    SELECT "userId" FROM "RevisionCalendarPrefs" WHERE "userId" = ${userId} LIMIT 1
  `;

  if (existing.length > 0) {
    await prisma.$executeRaw`
      UPDATE "RevisionCalendarPrefs"
      SET "dailyMinutes" = ${prefs.dailyMinutes},
          "studyDaysJson" = ${studyJson},
          "personalExamDatesJson" = ${examJson},
          "updatedAt" = CURRENT_TIMESTAMP
      WHERE "userId" = ${userId}
    `;
  } else {
    await prisma.$executeRaw`
      INSERT INTO "RevisionCalendarPrefs" ("userId", "dailyMinutes", "studyDaysJson", "personalExamDatesJson")
      VALUES (${userId}, ${prefs.dailyMinutes}, ${studyJson}, ${examJson})
    `;
  }
}

async function fetchVisibleUesAndDocs(userId: string, prefs: RevisionCalendarPrefs) {
  await ensureUeMetaSchema();
  const [userRow, metaMap, ues] = await Promise.all([
    prisma.user.findUnique({
      where: { id: userId },
      select: { globalRole: true, classLevel: true },
    }),
    getAllUeMetaMap(),
    prisma.uE.findMany({
      orderBy: [{ order: "asc" }, { createdAt: "asc" }],
      select: {
        id: true,
        code: true,
        title: true,
        accentColor: true,
        chapters: {
          orderBy: { order: "asc" },
          select: {
            id: true,
            title: true,
            documents: {
              orderBy: [{ isPinned: "desc" }, { createdAt: "asc" }],
              select: {
                id: true,
                title: true,
                fileName: true,
                pageCount: true,
                mimeType: true,
              },
            },
          },
        },
      },
    }),
  ]);

  const isAdmin = userRow?.globalRole === "YEAR_ADMIN";
  const userLevel = normalizeClassLevel(userRow?.classLevel);

  const visibleUes = ues
    .map((u) => {
      const meta = metaMap.get(u.id);
      const ueLevel = meta?.classLevel || "VET2";
      const personalDate = prefs.personalExamDates[u.id] || null;
      const officialDate =
        meta?.examDate && isValidDateKey(meta.examDate) ? meta.examDate : null;
      const effectiveDate = personalDate || officialDate;
      return {
        ...u,
        classLevel: ueLevel,
        examType: meta?.examType || "PARTIEL",
        examDate: effectiveDate,
        isPersonalOverride: Boolean(personalDate),
        coeff: meta?.coeff || 4,
      };
    })
    .filter((u) => isAdmin || u.classLevel === userLevel);

  return visibleUes;
}

export async function regenerateRevisionCalendar(
  userId: string,
  patchPrefs?: {
    dailyMinutes?: number;
    studyDays?: number[];
  }
): Promise<RevisionCalendarPayload> {
  await ensureRevisionCalendarSchema();
  const currentPrefs = await getUserPrefs(userId);
  const nextPrefs: RevisionCalendarPrefs = {
    dailyMinutes:
      typeof patchPrefs?.dailyMinutes === "number" &&
      Number.isFinite(patchPrefs.dailyMinutes)
        ? Math.max(20, Math.min(480, Math.round(patchPrefs.dailyMinutes)))
        : currentPrefs.dailyMinutes,
    studyDays:
      Array.isArray(patchPrefs?.studyDays) && patchPrefs.studyDays.length > 0
        ? patchPrefs.studyDays
            .map((n) => Number(n))
            .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6)
        : currentPrefs.studyDays,
    personalExamDates: currentPrefs.personalExamDates,
  };
  if (nextPrefs.studyDays.length === 0) {
    nextPrefs.studyDays = [0, 1, 2, 3, 4, 5, 6];
  }
  if (patchPrefs) {
    await saveUserPrefs(userId, nextPrefs);
  }

  const todayKey = getParisTodayKey();
  const visibleUes = await fetchVisibleUesAndDocs(userId, nextPrefs);

  // Preserve already completed tasks so user progress isn't lost on recalculation
  const existingRows = await prisma.$queryRaw<
    Array<{
      id: string;
      documentId: string;
      ueId: string;
      dateKey: string;
      passNumber: number;
      estimatedMinutes: number;
      completed: boolean;
      completedAt: Date | string | null;
    }>
  >`
    SELECT "id", "documentId", "ueId", "dateKey", "passNumber", "estimatedMinutes", "completed", "completedAt"
    FROM "RevisionCalendarTask"
    WHERE "userId" = ${userId}
  `;

  const completedKeySet = new Set<string>();
  const dayLoadMinutes = new Map<string, number>();
  for (const r of existingRows) {
    if (r.completed) {
      completedKeySet.add(`${r.documentId}:${r.passNumber}`);
      if (r.dateKey >= todayKey) {
        dayLoadMinutes.set(
          r.dateKey,
          (dayLoadMinutes.get(r.dateKey) || 0) + Number(r.estimatedMinutes || 20)
        );
      }
    }
  }

  // Delete incomplete tasks before rescheduling
  await prisma.$executeRaw`
    DELETE FROM "RevisionCalendarTask"
    WHERE "userId" = ${userId} AND "completed" = false
  `;

  const studyDaySet = new Set(nextPrefs.studyDays);

  function findSlot(
    preferredStartKey: string,
    maxEndKey: string,
    durationMin: number
  ): string {
    const start = preferredStartKey < todayKey ? todayKey : preferredStartKey;
    const hardEnd = maxEndKey >= todayKey ? maxEndKey : todayKey;
    const totalDays = Math.max(0, diffDaysKeys(start, hardEnd));

    for (let offset = 0; offset <= totalDays; offset += 1) {
      const candidate = addDaysToKey(start, offset);
      if (!studyDaySet.has(getWeekdayOfKey(candidate))) continue;
      const used = dayLoadMinutes.get(candidate) || 0;
      if (used + durationMin <= nextPrefs.dailyMinutes || used === 0) {
        dayLoadMinutes.set(candidate, used + durationMin);
        return candidate;
      }
    }

    // Overflow: pick the least loaded day in [start, hardEnd]
    let bestDay = start;
    let bestLoad = Number.POSITIVE_INFINITY;
    for (let offset = 0; offset <= totalDays; offset += 1) {
      const candidate = addDaysToKey(start, offset);
      if (!studyDaySet.has(getWeekdayOfKey(candidate)) && offset < totalDays) {
        continue;
      }
      const used = dayLoadMinutes.get(candidate) || 0;
      if (used < bestLoad) {
        bestLoad = used;
        bestDay = candidate;
      }
    }
    dayLoadMinutes.set(bestDay, (dayLoadMinutes.get(bestDay) || 0) + durationMin);
    return bestDay;
  }

  // Sort UEs by exam urgency (earliest upcoming exam first, then coeff desc)
  const sortedUes = [...visibleUes].sort((a, b) => {
    const aDays = a.examDate ? diffDaysKeys(todayKey, a.examDate) : 9999;
    const bDays = b.examDate ? diffDaysKeys(todayKey, b.examDate) : 9999;
    const aUpcoming = aDays >= 0 ? aDays : 10_000 + Math.abs(aDays);
    const bUpcoming = bDays >= 0 ? bDays : 10_000 + Math.abs(bDays);
    if (aUpcoming !== bUpcoming) return aUpcoming - bUpcoming;
    return b.coeff - a.coeff;
  });

  const pendingInserts: Array<{
    id: string;
    documentId: string;
    ueId: string;
    dateKey: string;
    passNumber: 1 | 2 | 3;
    estimatedMinutes: number;
  }> = [];

  for (const ue of sortedUes) {
    const docs = ue.chapters.flatMap((c) => c.documents);
    if (docs.length === 0) continue;

    const daysUntil = ue.examDate ? diffDaysKeys(todayKey, ue.examDate) : null;
    const deadlineKey =
      daysUntil !== null && daysUntil >= 1
        ? addDaysToKey(ue.examDate!, -1)
        : addDaysToKey(todayKey, 28);
    const spanDays = Math.max(1, diffDaysKeys(todayKey, deadlineKey));

    // Spread Pass 1 across first 60% of window before exam
    const pass1WindowEnd = addDaysToKey(
      todayKey,
      Math.max(0, Math.floor(spanDays * 0.6))
    );

    for (let idx = 0; idx < docs.length; idx += 1) {
      const doc = docs[idx];
      const baseReadMin = Math.max(
        15,
        Math.min(55, Math.round(Math.max(1, doc.pageCount) * 1.3))
      );

      // Pass 1: initial reading/notes
      let pass1Date = todayKey;
      if (!completedKeySet.has(`${doc.id}:1`)) {
        const idealOffset =
          docs.length > 1
            ? Math.floor(
                (idx / docs.length) * Math.max(0, Math.floor(spanDays * 0.55))
              )
            : 0;
        pass1Date = findSlot(
          addDaysToKey(todayKey, idealOffset),
          pass1WindowEnd,
          baseReadMin
        );
        pendingInserts.push({
          id: `cal-${crypto.randomUUID()}`,
          documentId: doc.id,
          ueId: ue.id,
          dateKey: pass1Date,
          passNumber: 1,
          estimatedMinutes: baseReadMin,
        });
      }

      // Pass 2: spaced recall / quiz (if >= 3 days until exam)
      if (spanDays >= 3 && !completedKeySet.has(`${doc.id}:2`)) {
        const gap2 = Math.max(2, Math.min(5, Math.floor(spanDays * 0.35)));
        const idealPass2 = addDaysToKey(pass1Date, gap2);
        const cappedPass2 = idealPass2 > deadlineKey ? deadlineKey : idealPass2;
        const pass2Date = findSlot(cappedPass2, deadlineKey, 20);
        pendingInserts.push({
          id: `cal-${crypto.randomUUID()}`,
          documentId: doc.id,
          ueId: ue.id,
          dateKey: pass2Date,
          passNumber: 2,
          estimatedMinutes: 20,
        });
      }

      // Pass 3: J-1 / J-2 final review before exam (when official/personal exam date >= 5 days away)
      if (
        daysUntil !== null &&
        daysUntil >= 5 &&
        !completedKeySet.has(`${doc.id}:3`)
      ) {
        const finalStart = addDaysToKey(deadlineKey, -1);
        const pass3Date = findSlot(finalStart, deadlineKey, 15);
        pendingInserts.push({
          id: `cal-${crypto.randomUUID()}`,
          documentId: doc.id,
          ueId: ue.id,
          dateKey: pass3Date,
          passNumber: 3,
          estimatedMinutes: 15,
        });
      }
    }
  }

  for (const item of pendingInserts) {
    await prisma.$executeRaw`
      INSERT INTO "RevisionCalendarTask" (
        "id", "userId", "documentId", "ueId", "dateKey", "passNumber", "estimatedMinutes", "completed"
      )
      VALUES (
        ${item.id}, ${userId}, ${item.documentId}, ${item.ueId},
        ${item.dateKey}, ${item.passNumber}, ${item.estimatedMinutes}, false
      )
    `;
  }

  return getRevisionCalendarPayload(userId, true);
}

export async function getRevisionCalendarPayload(
  userId: string,
  skipAutoBuild = false
): Promise<RevisionCalendarPayload> {
  await ensureRevisionCalendarSchema();
  const prefs = await getUserPrefs(userId);
  const todayKey = getParisTodayKey();

  const [visibleUes, rawTasks] = await Promise.all([
    fetchVisibleUesAndDocs(userId, prefs),
    prisma.$queryRaw<
      Array<{
        id: string;
        documentId: string;
        ueId: string;
        dateKey: string;
        passNumber: number;
        estimatedMinutes: number;
        completed: boolean;
        completedAt: Date | string | null;
      }>
    >`
      SELECT "id", "documentId", "ueId", "dateKey", "passNumber", "estimatedMinutes", "completed", "completedAt"
      FROM "RevisionCalendarTask"
      WHERE "userId" = ${userId}
      ORDER BY "dateKey" ASC, "passNumber" ASC, "createdAt" ASC
    `,
  ]);

  const docLookup = new Map<
    string,
    {
      title: string;
      fileName: string;
      pageCount: number;
      mimeType: string;
      chapterTitle: string;
      ueId: string;
      ueCode: string;
      ueTitle: string;
      accentColor: string;
    }
  >();

  for (const ue of visibleUes) {
    for (const ch of ue.chapters) {
      for (const doc of ch.documents) {
        docLookup.set(doc.id, {
          title: doc.title,
          fileName: doc.fileName,
          pageCount: doc.pageCount,
          mimeType: doc.mimeType,
          chapterTitle: ch.title,
          ueId: ue.id,
          ueCode: ue.code,
          ueTitle: ue.title,
          accentColor: ue.accentColor,
        });
      }
    }
  }

  // Auto-generate calendar on first visit or when new documents were uploaded without tasks
  const scheduledDocIds = new Set(rawTasks.map((t) => t.documentId));
  const hasUnscheduledDocs = Array.from(docLookup.keys()).some(
    (docId) => !scheduledDocIds.has(docId)
  );
  if (!skipAutoBuild && docLookup.size > 0 && (rawTasks.length === 0 || hasUnscheduledDocs)) {
    return regenerateRevisionCalendar(userId);
  }

  const tasks: RevisionCalendarTaskItem[] = [];
  for (const t of rawTasks) {
    const doc = docLookup.get(t.documentId);
    if (!doc) continue;
    const pNum = t.passNumber === 2 ? 2 : t.passNumber === 3 ? 3 : 1;
    tasks.push({
      id: t.id,
      documentId: t.documentId,
      documentTitle: doc.title,
      fileName: doc.fileName,
      pageCount: doc.pageCount,
      mimeType: doc.mimeType,
      chapterTitle: doc.chapterTitle,
      ueId: doc.ueId,
      ueCode: doc.ueCode,
      ueTitle: doc.ueTitle,
      accentColor: doc.accentColor,
      dateKey: t.dateKey,
      passNumber: pNum,
      estimatedMinutes: Number(t.estimatedMinutes || 20),
      completed: Boolean(t.completed),
      completedAt:
        t.completedAt instanceof Date
          ? t.completedAt.toISOString()
          : t.completedAt
          ? String(t.completedAt)
          : null,
    });
  }

  const tasksByUe = new Map<string, { total: number; done: number }>();
  for (const t of tasks) {
    const entry = tasksByUe.get(t.ueId) || { total: 0, done: 0 };
    entry.total += 1;
    if (t.completed) entry.done += 1;
    tasksByUe.set(t.ueId, entry);
  }

  const exams: CalendarExamUe[] = visibleUes
    .map((u) => {
      const counts = tasksByUe.get(u.id) || { total: 0, done: 0 };
      const docCount = u.chapters.reduce((s, c) => s + c.documents.length, 0);
      return {
        ueId: u.id,
        ueCode: u.code,
        ueTitle: u.title,
        accentColor: u.accentColor,
        examType: u.examType,
        examDate: u.examDate,
        isPersonalOverride: u.isPersonalOverride,
        coeff: u.coeff,
        daysRemaining: u.examDate ? diffDaysKeys(todayKey, u.examDate) : null,
        documentCount: docCount,
        completedTasks: counts.done,
        totalTasks: counts.total,
      };
    })
    .sort((a, b) => {
      const ad = a.daysRemaining ?? 9999;
      const bd = b.daysRemaining ?? 9999;
      const au = ad >= 0 ? ad : 10_000 + Math.abs(ad);
      const bu = bd >= 0 ? bd : 10_000 + Math.abs(bd);
      return au - bu || b.coeff - a.coeff;
    });

  let completedTasks = 0;
  let overdueTasks = 0;
  let todayMinutes = 0;
  let todayCount = 0;

  for (const t of tasks) {
    if (t.completed) {
      completedTasks += 1;
    } else if (t.dateKey < todayKey) {
      overdueTasks += 1;
    }
    if (t.dateKey === todayKey && !t.completed) {
      todayMinutes += t.estimatedMinutes;
      todayCount += 1;
    }
  }

  return {
    todayKey,
    prefs,
    exams,
    tasks,
    stats: {
      totalDocuments: docLookup.size,
      totalTasks: tasks.length,
      completedTasks,
      overdueTasks,
      todayMinutes,
      todayCount,
    },
  };
}

export async function toggleCalendarTask(
  userId: string,
  taskId: string,
  completed: boolean
): Promise<RevisionCalendarPayload> {
  await ensureRevisionCalendarSchema();
  if (completed) {
    await prisma.$executeRaw`
      UPDATE "RevisionCalendarTask"
      SET "completed" = true, "completedAt" = CURRENT_TIMESTAMP
      WHERE "id" = ${taskId} AND "userId" = ${userId}
    `;
  } else {
    await prisma.$executeRaw`
      UPDATE "RevisionCalendarTask"
      SET "completed" = false, "completedAt" = NULL
      WHERE "id" = ${taskId} AND "userId" = ${userId}
    `;
  }
  return getRevisionCalendarPayload(userId, true);
}

export async function moveCalendarTask(
  userId: string,
  taskId: string,
  newDateKey: string
): Promise<RevisionCalendarPayload> {
  await ensureRevisionCalendarSchema();
  if (isValidDateKey(newDateKey)) {
    await prisma.$executeRaw`
      UPDATE "RevisionCalendarTask"
      SET "dateKey" = ${newDateKey.trim()}
      WHERE "id" = ${taskId} AND "userId" = ${userId}
    `;
  }
  return getRevisionCalendarPayload(userId, true);
}

export async function setExamDateForCalendar(
  userId: string,
  isYearAdmin: boolean,
  ueId: string,
  examDate: string | null
): Promise<RevisionCalendarPayload> {
  await ensureRevisionCalendarSchema();
  const cleanDate = isValidDateKey(examDate) ? examDate.trim() : null;

  if (isYearAdmin) {
    await setUeMeta(ueId, { examDate: cleanDate });
    const prefs = await getUserPrefs(userId);
    if (prefs.personalExamDates[ueId]) {
      delete prefs.personalExamDates[ueId];
      await saveUserPrefs(userId, prefs);
    }
  } else {
    const prefs = await getUserPrefs(userId);
    if (cleanDate) {
      prefs.personalExamDates[ueId] = cleanDate;
    } else {
      delete prefs.personalExamDates[ueId];
    }
    await saveUserPrefs(userId, prefs);
  }

  return regenerateRevisionCalendar(userId);
}
