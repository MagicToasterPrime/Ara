"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  Calendar as CalendarIcon,
  CalendarDays,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  ExternalLink,
  Loader2,
  RefreshCw,
} from "lucide-react";
import type {
  RevisionCalendarPayload,
  RevisionCalendarTaskItem,
} from "@/lib/revision-calendar";

const PASS_LABELS: Record<1 | 2 | 3, { label: string; badgeClass: string }> = {
  1: { label: "Lecture", badgeClass: "border-border bg-paper text-ink" },
  2: { label: "Quiz", badgeClass: "border-slate/40 bg-slate/10 text-slate" },
  3: { label: "J-1", badgeClass: "border-amber bg-pinned text-ink" },
};

const WEEKDAY_HEADERS = ["Lun", "Mar", "Mer", "Jeu", "Ven", "Sam", "Dim"];

function formatDateFr(dateKey: string, todayKey: string): string {
  if (dateKey === todayKey) return "Aujourd'hui";
  const [y, m, d] = dateKey.split("-").map((n) => Number.parseInt(n, 10));
  const dt = new Date(Date.UTC(y, (m || 1) - 1, d || 1));
  return new Intl.DateTimeFormat("fr-FR", {
    timeZone: "UTC",
    weekday: "short",
    day: "numeric",
    month: "short",
  }).format(dt);
}

function addDays(dateKey: string, delta: number): string {
  const [y, m, d] = dateKey.split("-").map((n) => Number.parseInt(n, 10));
  const ms = Date.UTC(y, (m || 1) - 1, d || 1) + delta * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

export function RevisionCalendarPanel() {
  const [data, setData] = useState<RevisionCalendarPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<"AGENDA" | "MONTH">("AGENDA");
  const [monthCursor, setMonthCursor] = useState<string>("");
  const [filterUeId, setFilterUeId] = useState<string>("ALL");

  const loadCalendar = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/revisions/calendar", { cache: "no-store" });
      if (!res.ok) throw new Error("Chargement impossible");
      const json = (await res.json()) as RevisionCalendarPayload;
      setData(json);
      setMonthCursor((prev) => prev || json.todayKey.slice(0, 7));
    } catch {
      setError("Impossible de charger le calendrier.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadCalendar();
  }, [loadCalendar]);

  async function postAction(payload: Record<string, unknown>) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/revisions/calendar", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const errData = (await res.json().catch(() => ({}))) as {
          error?: string;
        };
        setError(errData.error || "Erreur calendrier");
        return;
      }
      const updated = (await res.json()) as RevisionCalendarPayload;
      setData(updated);
    } catch {
      setError("Erreur réseau.");
    } finally {
      setBusy(false);
    }
  }

  const filteredTasks = useMemo(() => {
    if (!data) return [];
    if (filterUeId === "ALL") return data.tasks;
    return data.tasks.filter((t) => t.ueId === filterUeId);
  }, [data, filterUeId]);

  const groupedDays = useMemo(() => {
    if (!data) return [];
    const overdue: RevisionCalendarTaskItem[] = [];
    const byDay = new Map<string, RevisionCalendarTaskItem[]>();

    for (const t of filteredTasks) {
      if (!t.completed && t.dateKey < data.todayKey) {
        overdue.push(t);
      } else {
        const list = byDay.get(t.dateKey) || [];
        list.push(t);
        byDay.set(t.dateKey, list);
      }
    }

    const days = Array.from(byDay.entries()).sort((a, b) =>
      a[0].localeCompare(b[0])
    );
    return { overdue, days };
  }, [data, filteredTasks]);

  const monthCells = useMemo(() => {
    if (!data || !monthCursor) return [];
    const [year, month] = monthCursor
      .split("-")
      .map((n) => Number.parseInt(n, 10));
    const firstUtc = new Date(Date.UTC(year, (month || 1) - 1, 1));
    const firstDow = (firstUtc.getUTCDay() + 6) % 7; // Monday = 0
    const daysInMonth = new Date(Date.UTC(year, month || 1, 0)).getUTCDate();

    const examsByDate = new Map<string, typeof data.exams>();
    for (const ex of data.exams) {
      if (!ex.examDate) continue;
      const list = examsByDate.get(ex.examDate) || [];
      list.push(ex);
      examsByDate.set(ex.examDate, list);
    }

    const tasksByDate = new Map<string, RevisionCalendarTaskItem[]>();
    for (const t of filteredTasks) {
      const list = tasksByDate.get(t.dateKey) || [];
      list.push(t);
      tasksByDate.set(t.dateKey, list);
    }

    const cells: Array<{
      dateKey: string | null;
      dayNum: number | null;
      exams: typeof data.exams;
      tasks: RevisionCalendarTaskItem[];
    }> = [];

    for (let i = 0; i < firstDow; i += 1) {
      cells.push({ dateKey: null, dayNum: null, exams: [], tasks: [] });
    }
    for (let d = 1; d <= daysInMonth; d += 1) {
      const key = `${year}-${String(month).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
      cells.push({
        dateKey: key,
        dayNum: d,
        exams: examsByDate.get(key) || [],
        tasks: tasksByDate.get(key) || [],
      });
    }
    return cells;
  }, [data, monthCursor, filteredTasks]);

  function shiftMonth(delta: number) {
    if (!monthCursor) return;
    const [y, m] = monthCursor.split("-").map((n) => Number.parseInt(n, 10));
    const dt = new Date(Date.UTC(y, (m || 1) - 1 + delta, 1));
    setMonthCursor(dt.toISOString().slice(0, 7));
  }

  if (loading) {
    return (
      <div className="border border-border bg-card p-8 font-mono text-xs uppercase tracking-wider text-stone">
        Génération du planning de révision...
      </div>
    );
  }

  if (!data) {
    return (
      <div className="border border-carmine/40 bg-carmine/10 p-4 font-mono text-xs text-carmine">
        {error || "Calendrier indisponible."}
      </div>
    );
  }

  const overdueList = Array.isArray(groupedDays) ? [] : groupedDays.overdue;
  const dayList = Array.isArray(groupedDays) ? [] : groupedDays.days;

  return (
    <div className="space-y-5">
      {error && (
        <div className="border border-carmine/40 bg-carmine/10 px-4 py-2 font-mono text-xs text-carmine">
          {error}
        </div>
      )}

      {/* Examens & Dates par UE */}
      <div
        className="border border-border bg-card p-4"
        style={{ borderTop: "3px solid #3D6B99" }}
      >
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2.5">
          <div className="flex items-center gap-2">
            <CalendarDays className="h-4 w-4 text-ink" />
            <span className="font-mono text-xs font-bold uppercase tracking-wider text-ink">
              Examens &amp; charge ({data.stats.totalDocuments} cours ·{" "}
              {data.stats.completedTasks}/{data.stats.totalTasks} séances)
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-1.5 font-mono text-[10px] uppercase text-stone">
              <Clock className="h-3.5 w-3.5" />
              <select
                disabled={busy}
                value={data.prefs.dailyMinutes}
                onChange={(e) =>
                  postAction({
                    action: "REGENERATE",
                    dailyMinutes: Number(e.target.value),
                  })
                }
                className="border border-border bg-paper px-2 py-1 font-mono text-[11px] text-ink"
              >
                <option value={45}>45 min/j</option>
                <option value={60}>1h / jour</option>
                <option value={90}>1h30 / jour</option>
                <option value={120}>2h / jour</option>
                <option value={180}>3h / jour</option>
                <option value={240}>4h / jour</option>
              </select>
            </label>

            <button
              type="button"
              disabled={busy}
              onClick={() => postAction({ action: "REGENERATE" })}
              className="inline-flex items-center gap-1.5 border border-ink bg-ink px-3 py-1 font-mono text-[10px] uppercase tracking-wider text-card hover:bg-ink/90 disabled:opacity-50"
            >
              {busy ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <RefreshCw className="h-3 w-3" />
              )}
              <span>Recalculer</span>
            </button>
          </div>
        </div>

        {data.exams.length === 0 ? (
          <p className="font-mono text-xs text-stone">
            Aucune UE avec cours importés.
          </p>
        ) : (
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
            {data.exams.map((ex) => {
              const selected = filterUeId === ex.ueId;
              return (
                <div
                  key={ex.ueId}
                  className={`border p-3 transition-colors ${
                    selected
                      ? "border-ink bg-pinned"
                      : "border-border bg-paper"
                  }`}
                  style={{ borderLeft: `3px solid ${ex.accentColor}` }}
                >
                  <div className="flex items-start justify-between gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        setFilterUeId(selected ? "ALL" : ex.ueId)
                      }
                      className="min-w-0 text-left"
                    >
                      <div className="flex items-center gap-1.5">
                        <span className="font-mono text-xs font-bold text-ink">
                          {ex.ueCode}
                        </span>
                        {ex.daysRemaining !== null && (
                          <span
                            className={`px-1.5 py-0.5 font-mono text-[9px] font-bold uppercase ${
                              ex.daysRemaining <= 7 && ex.daysRemaining >= 0
                                ? "bg-carmine/15 text-carmine"
                                : "bg-card text-ink"
                            }`}
                          >
                            {ex.daysRemaining >= 0
                              ? `J-${ex.daysRemaining}`
                              : "Passé"}
                          </span>
                        )}
                      </div>
                      <p className="truncate text-xs text-stone">
                        {ex.ueTitle}
                      </p>
                    </button>
                    <span className="shrink-0 font-mono text-[10px] text-stone">
                      {ex.documentCount} doc(s)
                    </span>
                  </div>

                  <div className="mt-2 flex items-center justify-between gap-2 border-t border-border/60 pt-2">
                    <span className="font-mono text-[10px] uppercase text-stone">
                      {ex.examType}
                    </span>
                    <input
                      type="date"
                      disabled={busy}
                      value={ex.examDate || ""}
                      onChange={(e) =>
                        postAction({
                          action: "SET_EXAM_DATE",
                          ueId: ex.ueId,
                          examDate: e.target.value || null,
                        })
                      }
                      className="border border-border bg-card px-1.5 py-0.5 font-mono text-[10px] text-ink"
                      title="Date d'examen"
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* View Switcher & Today Summary */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setViewMode("AGENDA")}
            className={`border px-3 py-1.5 font-mono text-[11px] uppercase tracking-wider ${
              viewMode === "AGENDA"
                ? "border-ink bg-ink font-semibold text-card"
                : "border-border bg-card text-ink"
            }`}
          >
            Programme
          </button>
          <button
            type="button"
            onClick={() => setViewMode("MONTH")}
            className={`inline-flex items-center gap-1.5 border px-3 py-1.5 font-mono text-[11px] uppercase tracking-wider ${
              viewMode === "MONTH"
                ? "border-ink bg-ink font-semibold text-card"
                : "border-border bg-card text-ink"
            }`}
          >
            <CalendarIcon className="h-3.5 w-3.5" />
            <span>Mois</span>
          </button>
          {filterUeId !== "ALL" && (
            <button
              type="button"
              onClick={() => setFilterUeId("ALL")}
              className="border border-border bg-paper px-2.5 py-1.5 font-mono text-[10px] uppercase text-ink"
            >
              Toutes les UE
            </button>
          )}
        </div>

        <span className="font-mono text-[11px] text-stone">
          Aujourd&apos;hui : {data.stats.todayCount} séance(s) (
          {data.stats.todayMinutes} min)
          {data.stats.overdueTasks > 0
            ? ` · ${data.stats.overdueTasks} en retard`
            : ""}
        </span>
      </div>

      {data.tasks.length === 0 ? (
        <div className="border border-border bg-card p-8 text-center">
          <p className="font-mono text-xs font-semibold uppercase text-ink">
            Aucun document planifiable
          </p>
          <p className="mt-1 text-xs text-stone">
            Importez des cours dans vos UE pour générer votre planning.
          </p>
        </div>
      ) : viewMode === "AGENDA" ? (
        <div className="space-y-4">
          {overdueList.length > 0 && (
            <div className="border border-carmine/50 bg-carmine/5">
              <div className="border-b border-carmine/30 px-4 py-2 font-mono text-[11px] font-bold uppercase tracking-wider text-carmine">
                À rattraper ({overdueList.length})
              </div>
              <div className="divide-y divide-border bg-card">
                {overdueList.map((task) => (
                  <CalendarTaskRow
                    key={task.id}
                    task={task}
                    todayKey={data.todayKey}
                    busy={busy}
                    onToggle={(ok) =>
                      postAction({
                        action: "TOGGLE_TASK",
                        taskId: task.id,
                        completed: ok,
                      })
                    }
                    onPostpone={() =>
                      postAction({
                        action: "MOVE_TASK",
                        taskId: task.id,
                        dateKey: data.todayKey,
                      })
                    }
                    moveLabel="Aujourd'hui"
                  />
                ))}
              </div>
            </div>
          )}

          {dayList.map(([dateKey, items]) => {
            const isToday = dateKey === data.todayKey;
            const totalMin = items.reduce(
              (s, x) => s + (x.completed ? 0 : x.estimatedMinutes),
              0
            );
            const dayExams = data.exams.filter((ex) => ex.examDate === dateKey);

            return (
              <div
                key={dateKey}
                className={`border bg-card ${
                  isToday ? "border-ink" : "border-border"
                }`}
              >
                <div
                  className={`flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2 ${
                    isToday
                      ? "border-ink bg-pinned"
                      : "border-border bg-paper"
                  }`}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-xs font-bold uppercase text-ink">
                      {formatDateFr(dateKey, data.todayKey)}
                    </span>
                    <span className="font-mono text-[10px] text-stone">
                      {dateKey}
                    </span>
                    {dayExams.map((ex) => (
                      <span
                        key={ex.ueId}
                        className="border border-carmine/50 bg-carmine/10 px-2 py-0.5 font-mono text-[10px] font-bold uppercase text-carmine"
                      >
                        EXAM {ex.ueCode}
                      </span>
                    ))}
                  </div>
                  <span className="font-mono text-[10px] text-stone">
                    {items.length} séance(s) · {totalMin} min restantes
                  </span>
                </div>

                <div className="divide-y divide-border">
                  {items.map((task) => (
                    <CalendarTaskRow
                      key={task.id}
                      task={task}
                      todayKey={data.todayKey}
                      busy={busy}
                      onToggle={(ok) =>
                        postAction({
                          action: "TOGGLE_TASK",
                          taskId: task.id,
                          completed: ok,
                        })
                      }
                      onPostpone={() =>
                        postAction({
                          action: "MOVE_TASK",
                          taskId: task.id,
                          dateKey: addDays(task.dateKey, 1),
                        })
                      }
                      moveLabel="+1j"
                    />
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="border border-border bg-card">
          <div className="flex items-center justify-between border-b border-border bg-paper px-4 py-2.5">
            <button
              type="button"
              onClick={() => shiftMonth(-1)}
              className="border border-border bg-card p-1 text-ink hover:bg-pinned"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <span className="font-mono text-xs font-bold uppercase tracking-wider text-ink">
              {monthCursor}
            </span>
            <button
              type="button"
              onClick={() => shiftMonth(1)}
              className="border border-border bg-card p-1 text-ink hover:bg-pinned"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>

          <div className="grid grid-cols-7 border-b border-border bg-paper text-center font-mono text-[10px] font-bold uppercase text-stone">
            {WEEKDAY_HEADERS.map((wd) => (
              <div key={wd} className="border-r border-border py-1.5 last:border-r-0">
                {wd}
              </div>
            ))}
          </div>

          <div className="grid grid-cols-7">
            {monthCells.map((cell, idx) => {
              const isToday = cell.dateKey === data.todayKey;
              return (
                <div
                  key={cell.dateKey || `empty-${idx}`}
                  className={`min-h-[96px] border-b border-r border-border p-1.5 text-[11px] last:border-r-0 ${
                    !cell.dateKey
                      ? "bg-paper/40"
                      : isToday
                      ? "bg-pinned"
                      : "bg-card"
                  }`}
                >
                  {cell.dayNum !== null && (
                    <>
                      <div className="mb-1 flex items-center justify-between font-mono text-[10px] font-bold text-ink">
                        <span>{cell.dayNum}</span>
                        {cell.tasks.length > 0 && (
                          <span className="text-stone">
                            {cell.tasks.filter((t) => t.completed).length}/
                            {cell.tasks.length}
                          </span>
                        )}
                      </div>
                      <div className="space-y-1">
                        {cell.exams.map((ex) => (
                          <div
                            key={ex.ueId}
                            className="truncate bg-carmine/15 px-1 py-0.5 font-mono text-[9px] font-bold uppercase text-carmine"
                          >
                            EXAM {ex.ueCode}
                          </div>
                        ))}
                        {cell.tasks.slice(0, 3).map((t) => (
                          <div
                            key={t.id}
                            className={`truncate border-l-2 px-1 py-0.5 font-mono text-[9px] ${
                              t.completed
                                ? "bg-paper text-stone line-through"
                                : "bg-paper text-ink"
                            }`}
                            style={{ borderLeftColor: t.accentColor }}
                            title={`${t.ueCode} · ${t.documentTitle}`}
                          >
                            {t.ueCode} · {t.documentTitle}
                          </div>
                        ))}
                        {cell.tasks.length > 3 && (
                          <div className="font-mono text-[9px] text-stone">
                            +{cell.tasks.length - 3} autres
                          </div>
                        )}
                      </div>
                    </>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

function CalendarTaskRow({
  task,
  todayKey,
  busy,
  onToggle,
  onPostpone,
  moveLabel,
}: {
  task: RevisionCalendarTaskItem;
  todayKey: string;
  busy: boolean;
  onToggle: (completed: boolean) => void;
  onPostpone: () => void;
  moveLabel: string;
}) {
  const passMeta = PASS_LABELS[task.passNumber];
  return (
    <div
      className={`flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 ${
        task.completed ? "bg-paper/60 opacity-70" : ""
      }`}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2.5">
        <button
          type="button"
          disabled={busy}
          onClick={() => onToggle(!task.completed)}
          className={`flex h-5 w-5 shrink-0 items-center justify-center border ${
            task.completed
              ? "border-forest bg-forest text-card"
              : "border-ink bg-paper text-transparent hover:bg-pinned"
          }`}
          title={task.completed ? "Marquer à revoir" : "Marquer fait"}
        >
          <Check className="h-3 w-3" />
        </button>

        <span
          className="shrink-0 border border-border bg-paper px-1.5 py-0.5 font-mono text-[10px] font-bold text-ink"
          style={{ borderLeft: `3px solid ${task.accentColor}` }}
        >
          {task.ueCode}
        </span>

        <span
          className={`shrink-0 border px-1.5 py-0.5 font-mono text-[9px] uppercase ${passMeta.badgeClass}`}
        >
          {passMeta.label}
        </span>

        <div className="min-w-0 flex-1">
          <p
            className={`truncate text-xs font-medium ${
              task.completed ? "text-stone line-through" : "text-ink"
            }`}
          >
            {task.documentTitle}
          </p>
          <p className="truncate font-mono text-[10px] text-stone">
            {task.chapterTitle} · {task.estimatedMinutes} min
            {task.dateKey < todayKey && !task.completed
              ? ` · prévu ${task.dateKey}`
              : ""}
          </p>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {!task.completed && (
          <button
            type="button"
            disabled={busy}
            onClick={onPostpone}
            className="border border-border bg-paper px-2 py-1 font-mono text-[10px] uppercase text-stone hover:border-ink hover:text-ink"
          >
            {moveLabel}
          </button>
        )}
        <Link
          href={`/ue/${task.ueId}?doc=${task.documentId}`}
          className="inline-flex items-center gap-1 border border-border bg-paper px-2 py-1 font-mono text-[10px] uppercase text-ink hover:bg-pinned"
        >
          <span>Ouvrir</span>
          <ExternalLink className="h-3 w-3" />
        </Link>
      </div>
    </div>
  );
}
