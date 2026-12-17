"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useSession } from "next-auth/react";
import {
  Archive,
  ArrowUpRight,
  BookOpen,
  Brain,
  Flame,
  FolderUp,
  Layers,
  MessageSquare,
  MoreVertical,
  PenTool,
  Plus,
  Search,
  Timer,
} from "lucide-react";
import { AppShell } from "@/components/AppShell";
import { BulkUeImportModal } from "@/components/BulkUeImportModal";
import { useSpix } from "@/components/SpixContext";
import {
  CLASS_LEVELS,
  formatExamBadge,
  type ClassLevel,
} from "@/lib/class-levels";

interface UEItem {
  id: string;
  code: string;
  title: string;
  description: string;
  semester: string;
  classLevel?: ClassLevel;
  examType?: string;
  examDate?: string | null;
  coeff?: number;
  accentColor: string;
  order: number;
  updatedAt: string;
  roles: Array<{
    id: string;
    user: { id: string; name: string; email: string };
  }>;
  chapterCount: number;
  officialCount: number;
  noteCount: number;
  pinnedNoteCount: number;
  totalDocCount?: number;
  channels: Array<{ id: string; name: string; type: string }>;
  whiteboards: Array<{ id: string; title: string; updatedAt: string }>;
}

function getMonogram(code: string, title: string): string {
  const letters = title
    .replace(/[^a-zA-ZÀ-ÿ\s]/g, "")
    .trim()
    .slice(0, 2)
    .toUpperCase();
  return letters || code.slice(0, 2).toUpperCase();
}

export default function HomePage() {
  const { data: session } = useSession();
  const { setPageContext } = useSpix();
  const [ues, setUes] = useState<UEItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [semesterFilter, setSemesterFilter] = useState("ALL");
  const [classFilter, setClassFilter] = useState<string>("MY");
  const [showAllArchives, setShowAllArchives] = useState(false);
  const [bulkUeModalOpen, setBulkUeModalOpen] = useState(false);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [revisionSummary, setRevisionSummary] = useState<{
    revisionEnabled: boolean;
    currentStreak: number;
    completedToday: boolean;
  } | null>(null);
  const [dailyQuizGlobalEnabled, setDailyQuizGlobalEnabled] = useState(true);
  const [srsStats, setSrsStats] = useState<{
    dueTodayCount: number;
    dueByUe: Record<string, number>;
    activeErrorCount: number;
    errorsByUe: Record<string, number>;
  }>({
    dueTodayCount: 0,
    dueByUe: {},
    activeErrorCount: 0,
    errorsByUe: {},
  });

  const userClassLevel = (session?.user?.classLevel || "VET2").toUpperCase();

  useEffect(() => {
    setPageContext({ mode: "GLOBAL" });
  }, [setPageContext]);

  const reloadUEs = useCallback(async () => {
    const ueRes = await fetch("/api/ues", { cache: "no-store" });
    if (ueRes.ok) {
      const data = (await ueRes.json()) as { ues?: UEItem[] };
      if (data.ues) setUes(data.ues);
    }
  }, []);

  useEffect(() => {
    let active = true;
    async function loadUEs() {
      try {
        const [ueRes, revRes] = await Promise.all([
          fetch("/api/ues", { cache: "no-store" }),
          fetch("/api/revisions", { cache: "no-store" }),
        ]);
        if (ueRes.ok) {
          const data = (await ueRes.json()) as { ues?: UEItem[] };
          if (active && data.ues) {
            setUes(data.ues);
          }
        }
        if (revRes.ok) {
          const revData = (await revRes.json()) as {
            dailyQuizGlobalEnabled?: boolean;
            userState?: {
              revisionEnabled: boolean;
              currentStreak: number;
              completedToday: boolean;
            };
            errorBook?: {
              activeCount?: number;
              items?: Array<{ ueId: string; mastered: boolean }>;
            };
            flashcardSrs?: {
              dueTodayCount?: number;
              dueByUe?: Record<string, number>;
            };
          };
          if (active) {
            setDailyQuizGlobalEnabled(revData.dailyQuizGlobalEnabled ?? true);
            if (revData.userState) {
              setRevisionSummary(revData.userState);
            }
            const errorsByUe: Record<string, number> = {};
            for (const item of revData.errorBook?.items || []) {
              if (!item.mastered && item.ueId) {
                errorsByUe[item.ueId] = (errorsByUe[item.ueId] || 0) + 1;
              }
            }
            setSrsStats({
              dueTodayCount: revData.flashcardSrs?.dueTodayCount ?? 0,
              dueByUe: revData.flashcardSrs?.dueByUe || {},
              activeErrorCount: revData.errorBook?.activeCount ?? 0,
              errorsByUe,
            });
          }
        }
      } finally {
        if (active) setLoading(false);
      }
    }
    loadUEs();
    return () => {
      active = false;
    };
  }, []);

  const semesters = useMemo(() => {
    const set = new Set<string>();
    for (const ue of ues) {
      if (ue.semester) set.add(ue.semester);
    }
    return Array.from(set).sort();
  }, [ues]);

  const effectiveClassTarget =
    classFilter === "MY" ? userClassLevel : classFilter;

  const filteredUes = useMemo(() => {
    const q = search.trim().toLowerCase();
    return ues.filter((ue) => {
      const ueCls = (ue.classLevel || "VET2").toUpperCase();
      if (effectiveClassTarget !== "ALL" && ueCls !== effectiveClassTarget) {
        return false;
      }
      if (semesterFilter !== "ALL" && ue.semester !== semesterFilter) {
        return false;
      }
      if (!q) return true;
      return (
        ue.code.toLowerCase().includes(q) ||
        ue.title.toLowerCase().includes(q) ||
        ue.description.toLowerCase().includes(q)
      );
    });
  }, [ues, search, semesterFilter, effectiveClassTarget]);

  const archiveUes = useMemo(() => {
    const q = search.trim().toLowerCase();
    return ues.filter((ue) => {
      const ueCls = (ue.classLevel || "VET2").toUpperCase();
      if (ueCls === userClassLevel) return false;
      if (
        effectiveClassTarget !== "ALL" &&
        effectiveClassTarget !== userClassLevel &&
        ueCls === effectiveClassTarget
      ) {
        return false;
      }
      if (!q) return true;
      return (
        ue.code.toLowerCase().includes(q) ||
        ue.title.toLowerCase().includes(q) ||
        ue.description.toLowerCase().includes(q) ||
        ueCls.toLowerCase().includes(q)
      );
    });
  }, [ues, search, userClassLevel, effectiveClassTarget]);

  const isYearAdmin = session?.user?.globalRole === "YEAR_ADMIN";
  const visibleArchives = showAllArchives ? archiveUes : archiveUes.slice(0, 4);

  const radarUes = useMemo(() => {
    return filteredUes
      .map((ue) => {
        const exam = formatExamBadge(ue.examType, ue.examDate);
        if (exam.daysRemaining === null || exam.daysRemaining < -1) {
          return null;
        }
        const ueErrors = srsStats.errorsByUe[ue.id] || 0;
        const ueDueCards = srsStats.dueByUe[ue.id] || 0;
        const priorityScore =
          (ue.coeff ?? 4) * (100 / Math.max(3, exam.daysRemaining + 3)) +
          ueErrors * 8 +
          ueDueCards * 4;
        return { ue, exam, ueErrors, ueDueCards, priorityScore };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null)
      .sort((a, b) => b.priorityScore - a.priorityScore)
      .slice(0, 4);
  }, [filteredUes, srsStats]);

  return (
    <AppShell>
      {/* Toolbar: Search + Class Filter + Semester Filter */}
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3 border-b border-border pb-4">
        <div>
          <h1 className="text-lg font-bold tracking-tight text-ink">
            Unités d&apos;enseignement
          </h1>
          <p className="font-mono text-[11px] uppercase tracking-wider text-stone">
            {filteredUes.length} UE · {userClassLevel}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-stone" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filtrer une UE..."
              className="w-48 border border-border bg-card py-2 pl-9 pr-3 text-sm text-ink placeholder:text-stone focus:border-ink focus:outline-none"
            />
          </div>

          <select
            value={classFilter}
            onChange={(e) => setClassFilter(e.target.value)}
            className="border border-border bg-card px-3 py-2 font-mono text-xs uppercase tracking-wider text-ink focus:border-ink focus:outline-none"
          >
            <option value="MY">Classe : {userClassLevel}</option>
            <option value="ALL">Toutes classes</option>
            {CLASS_LEVELS.map((lvl) => (
              <option key={lvl} value={lvl}>
                {lvl}
              </option>
            ))}
          </select>

          <select
            value={semesterFilter}
            onChange={(e) => setSemesterFilter(e.target.value)}
            className="border border-border bg-card px-3 py-2 font-mono text-xs uppercase tracking-wider text-ink focus:border-ink focus:outline-none"
          >
            <option value="ALL">Tous semestres</option>
            {semesters.map((sem) => (
              <option key={sem} value={sem}>
                {sem}
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={() => setBulkUeModalOpen(true)}
            className="inline-flex items-center gap-1.5 border border-ink bg-card px-3 py-2 font-mono text-xs uppercase tracking-wider text-ink transition-colors hover:bg-pinned"
          >
            <FolderUp className="h-3.5 w-3.5" />
            <span>Importer une UE</span>
          </button>

          {isYearAdmin && (
            <Link
              href="/admin"
              className="inline-flex items-center gap-1.5 border border-ink bg-ink px-3.5 py-2 font-mono text-xs uppercase tracking-wider text-card transition-colors hover:bg-ink/90"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>Admin UE</span>
            </Link>
          )}
        </div>
      </div>

      {/* Daily Revision & Streak Strip */}
      {(revisionSummary || srsStats.dueTodayCount > 0 || srsStats.activeErrorCount > 0) && (
        <div
          className="mb-6 flex flex-wrap items-center justify-between gap-3 border border-border bg-card px-4 py-2.5"
          style={{
            borderLeft: `3px solid ${
              revisionSummary?.revisionEnabled ? "#D99B26" : "#3D6B99"
            }`,
          }}
        >
          <div className="flex flex-wrap items-center gap-3">
            {revisionSummary && dailyQuizGlobalEnabled && (
              <>
                <Flame
                  className={`h-4 w-4 ${
                    revisionSummary.revisionEnabled ? "text-amber" : "text-stone"
                  }`}
                />
                <span className="font-mono text-xs font-bold uppercase tracking-wider text-ink">
                  {revisionSummary.revisionEnabled
                    ? `Streak : ${revisionSummary.currentStreak} j`
                    : "Révisions en pause"}
                </span>
                {revisionSummary.revisionEnabled && revisionSummary.completedToday && (
                  <span className="font-mono text-[11px] uppercase text-forest">
                    · Fait ✓
                  </span>
                )}
              </>
            )}

            {srsStats.dueTodayCount > 0 && (
              <Link
                href="/revisions#srs-flashcards"
                className="inline-flex items-center gap-1 border border-badge-text/40 bg-badge-bg px-2.5 py-0.5 font-mono text-[10px] font-bold uppercase tracking-wider text-badge-text hover:bg-badge-text hover:text-card"
              >
                <Layers className="h-3 w-3" />
                <span>{srsStats.dueTodayCount} cartes dues</span>
              </Link>
            )}

            {srsStats.activeErrorCount > 0 && (
              <Link
                href="/revisions#carnet-erreurs"
                className="inline-flex items-center gap-1 border border-carmine/40 bg-carmine/10 px-2.5 py-0.5 font-mono text-[10px] font-bold uppercase tracking-wider text-carmine hover:bg-carmine hover:text-card"
              >
                <Brain className="h-3 w-3" />
                <span>{srsStats.activeErrorCount} erreurs</span>
              </Link>
            )}
          </div>

          <Link
            href="/revisions"
            className="inline-flex items-center gap-1.5 border border-ink bg-ink px-3.5 py-1.5 font-mono text-[11px] uppercase tracking-wider text-card hover:bg-ink/90"
          >
            <span>Réviser</span>
            <ArrowUpRight className="h-3.5 w-3.5" />
          </Link>
        </div>
      )}

      {/* Radar Partiels J-X & Priorités */}
      {!loading && radarUes.length > 0 && (
        <section
          className="mb-6 border border-border bg-card p-4"
          style={{ borderTop: "3px solid #C83E4D" }}
        >
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Timer className="h-4 w-4 text-carmine" />
              <span className="font-mono text-xs font-bold uppercase tracking-wider text-ink">
                Priorités examens
              </span>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {radarUes.map(({ ue, exam, ueErrors, ueDueCards }) => {
              const isUrgent =
                exam.daysRemaining !== null && exam.daysRemaining <= 14;
              const isSoon =
                exam.daysRemaining !== null &&
                exam.daysRemaining > 14 &&
                exam.daysRemaining <= 30;
              return (
                <div
                  key={ue.id}
                  className="flex flex-col justify-between border border-border bg-paper p-3"
                >
                  <div>
                    <div className="mb-1.5 flex items-center justify-between gap-2">
                      <span
                        className={`border px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase tracking-wider ${
                          isUrgent
                            ? "border-carmine bg-carmine text-card"
                            : isSoon
                            ? "border-amber bg-amber/20 text-ink"
                            : "border-badge-text/40 bg-badge-bg text-badge-text"
                        }`}
                      >
                        {exam.countdownLabel || exam.dateLabel}
                      </span>
                      <span className="font-mono text-[10px] font-semibold uppercase text-stone">
                        COEFF {ue.coeff ?? 4}
                      </span>
                    </div>
                    <p className="font-mono text-[10px] font-bold uppercase tracking-wider text-stone">
                      {ue.code} · {exam.dateLabel}
                    </p>
                    <p className="mt-0.5 line-clamp-1 text-xs font-bold text-ink">
                      {ue.title}
                    </p>
                    {(ueErrors > 0 || ueDueCards > 0) && (
                      <div className="mt-2 flex flex-wrap gap-1 font-mono text-[9px] uppercase">
                        {ueErrors > 0 && (
                          <span className="border border-carmine/40 bg-carmine/10 px-1.5 py-0.5 text-carmine">
                            {ueErrors} ERREUR{ueErrors > 1 ? "S" : ""}
                          </span>
                        )}
                        {ueDueCards > 0 && (
                          <span className="border border-badge-text/40 bg-badge-bg px-1.5 py-0.5 text-badge-text">
                            {ueDueCards} CARTE{ueDueCards > 1 ? "S" : ""} DUE
                            {ueDueCards > 1 ? "S" : ""}
                          </span>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="mt-3 grid grid-cols-2 gap-1.5 border-t border-border pt-2 font-mono text-[9px] uppercase tracking-wider">
                    <Link
                      href={`/ue/${ue.id}?tab=studio`}
                      className="border border-border bg-card px-2 py-1 text-center font-semibold text-ink hover:border-ink hover:bg-pinned"
                    >
                      STUDIO
                    </Link>
                    <Link
                      href={`/ue/${ue.id}?tab=exam`}
                      className="border border-ink bg-ink px-2 py-1 text-center font-semibold text-card hover:bg-ink/90"
                    >
                      PARTIEL BLANC
                    </Link>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Content */}
      {loading ? (
        <div className="grid grid-cols-1 gap-5 md:grid-cols-2 lg:grid-cols-3">
          {[1, 2, 3].map((idx) => (
            <div
              key={idx}
              className="h-64 animate-pulse border border-border bg-card p-5"
            />
          ))}
        </div>
      ) : ues.length === 0 ? (
        <div className="border border-border bg-card p-10 text-center">
          <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center border border-border bg-paper">
            <BookOpen className="h-5 w-5 text-stone" />
          </div>
          <h2 className="text-base font-bold uppercase tracking-tight text-ink">
            Aucune UE configurée
          </h2>
          {isYearAdmin ? (
            <div className="mt-5 flex flex-wrap justify-center gap-2">
              <button
                type="button"
                onClick={() => setBulkUeModalOpen(true)}
                className="inline-flex items-center gap-2 border border-ink bg-ink px-5 py-2.5 font-mono text-xs uppercase tracking-wider text-card"
              >
                <FolderUp className="h-3.5 w-3.5" />
                <span>Importer un dossier d&apos;UE</span>
              </button>
              <Link
                href="/admin"
                className="inline-flex items-center gap-2 border border-border bg-paper px-5 py-2.5 font-mono text-xs uppercase tracking-wider text-ink"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>Créer une UE</span>
              </Link>
            </div>
          ) : (
            <p className="mt-3 font-mono text-xs uppercase tracking-wider text-stone">
              Aucune matière pour le moment.
            </p>
          )}
        </div>
      ) : filteredUes.length === 0 ? (
        <div className="border border-border bg-card p-8 text-center">
          <p className="font-mono text-xs uppercase tracking-wider text-ink">
            AUCUNE UE TROUVÉE POUR {effectiveClassTarget}
            {search ? ` AVEC "${search}"` : ""}.
          </p>
          <button
            type="button"
            onClick={() => {
              setClassFilter("ALL");
              setSemesterFilter("ALL");
              setSearch("");
            }}
            className="mt-4 border border-ink bg-paper px-4 py-2 font-mono text-xs uppercase tracking-wider text-ink hover:bg-pinned"
          >
            AFFICHER TOUTES LES PROMOTIONS ({ues.length})
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-5 md:grid-cols-2 lg:grid-cols-3">
          {filteredUes.map((ue) => {
            const managers =
              ue.roles.length > 0
                ? ue.roles.map((r) => r.user.name).join(", ")
                : "NON ASSIGNÉ";
            const monogram = getMonogram(ue.code, ue.title);
            const updatedStr = new Date(ue.updatedAt).toLocaleDateString(
              "fr-FR",
              { day: "2-digit", month: "short" }
            );
            const primaryChannel = ue.channels[0];
            const exam = formatExamBadge(ue.examType, ue.examDate);

            return (
              <article
                key={ue.id}
                className="ara-animate-in ara-hover-lift relative flex flex-col justify-between border border-border bg-card p-5"
                style={{ borderTop: `3px solid ${ue.accentColor || "#D99B26"}` }}
              >
                <div>
                  {/* Top Monospace Line */}
                  <div className="mb-4 flex items-center justify-between gap-2 font-mono text-[11px] uppercase tracking-wider text-stone">
                    <span className="font-semibold text-ink">
                      {ue.code} · {ue.semester} · {ue.classLevel || "VET2"}
                    </span>
                    <span className="inline-flex items-center gap-1">
                      {ue.totalDocCount ?? ue.officialCount + ue.noteCount} fichiers
                      <ArrowUpRight className="h-3 w-3" />
                    </span>
                  </div>

                  {/* Monogram + Title + Resp Badge */}
                  <div className="mb-3 flex items-start gap-3">
                    <div
                      className="flex h-10 w-10 shrink-0 items-center justify-center border border-border bg-paper font-mono text-xs font-bold uppercase"
                      style={{ color: ue.accentColor || "#1A1A1A" }}
                    >
                      {monogram}
                    </div>
                    <div className="min-w-0">
                      <h2 className="text-base font-bold uppercase leading-snug tracking-tight text-ink">
                        {ue.title}
                      </h2>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5">
                        <span className="inline-block bg-badge-bg px-2 py-0.5 font-mono text-[10px] uppercase tracking-wider text-badge-text">
                          RESP: {managers}
                        </span>
                        {exam.countdownLabel && (
                          <span
                            className={`border px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase tracking-wider ${
                              exam.daysRemaining !== null &&
                              exam.daysRemaining >= 0 &&
                              exam.daysRemaining <= 14
                                ? "border-carmine/40 bg-carmine/10 text-carmine"
                                : "border-border bg-paper text-ink"
                            }`}
                          >
                            {exam.countdownLabel}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Description */}
                  {ue.description && (
                    <p className="mb-4 line-clamp-2 text-sm leading-relaxed text-stone">
                      {ue.description}
                    </p>
                  )}
                </div>

                <div>
                  {/* Technical Metadata Strip */}
                  <div className="mb-3 grid grid-cols-3 gap-1.5 border-t border-border pt-3 font-mono text-[10px] uppercase tracking-wider text-stone">
                    <div className="truncate border border-border bg-paper px-2 py-1">
                      [{exam.typeLabel.slice(0, 7)} : {exam.dateLabel}]
                    </div>
                    <div className="border border-border bg-paper px-2 py-1">
                      [COEFF : <span className="text-ink">{ue.coeff ?? 4}</span>]
                    </div>
                    <div className="truncate border border-border bg-paper px-2 py-1">
                      MÀJ : <span className="text-ink">{updatedStr}</span>
                    </div>
                  </div>

                  {/* Action Row */}
                  <div className="relative flex items-stretch gap-1.5">
                    <Link
                      href={`/ue/${ue.id}`}
                      className="flex flex-1 items-center justify-center border border-border bg-paper px-4 py-2.5 font-mono text-xs font-semibold uppercase tracking-wider text-ink transition-colors hover:border-ink hover:bg-pinned"
                    >
                      OUVRIR
                    </Link>

                    <button
                      type="button"
                      onClick={() =>
                        setOpenMenuId(openMenuId === ue.id ? null : ue.id)
                      }
                      aria-label="Actions rapides"
                      className="flex w-10 items-center justify-center border border-border bg-paper text-ink transition-colors hover:border-ink hover:bg-pinned"
                    >
                      <MoreVertical className="h-4 w-4" />
                    </button>

                    {openMenuId === ue.id && (
                      <div className="ara-tree-collapse absolute bottom-12 right-0 z-20 w-56 border border-ink bg-card p-1">
                        <Link
                          href={`/ue/${ue.id}?tab=discussion`}
                          className="flex items-center gap-2 px-3 py-2 font-mono text-[11px] uppercase tracking-wider text-ink hover:bg-pinned"
                        >
                          <MessageSquare className="h-3.5 w-3.5" />
                          <span>
                            DISCUSSION{" "}
                            {primaryChannel ? `(${primaryChannel.name})` : ""}
                          </span>
                        </Link>
                        <Link
                          href={`/ue/${ue.id}?tab=whiteboards`}
                          className="flex items-center gap-2 px-3 py-2 font-mono text-[11px] uppercase tracking-wider text-ink hover:bg-pinned"
                        >
                          <PenTool className="h-3.5 w-3.5" />
                          <span>TABLEAUX BLANCS ({ue.whiteboards.length})</span>
                        </Link>
                        <Link
                          href={`/ue/${ue.id}?tab=exam`}
                          className="flex items-center gap-2 px-3 py-2 font-mono text-[11px] uppercase tracking-wider text-ink hover:bg-pinned"
                        >
                          <BookOpen className="h-3.5 w-3.5" />
                          <span>PARTIEL BLANC</span>
                        </Link>
                      </div>
                    )}
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* Section 02: Archives & Autres Promotions */}
      {!loading && archiveUes.length > 0 && (
        <section className="mt-10 border-t border-border pt-6">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="font-mono text-[10px] uppercase tracking-wider text-stone">
                Archives · Hors {userClassLevel}
              </p>
              <h2 className="mt-0.5 flex items-center gap-2 text-sm font-bold uppercase tracking-tight text-ink">
                <Archive className="h-4 w-4 text-stone" />
                <span>Autres promotions</span>
              </h2>
            </div>

            {archiveUes.length > 4 && (
              <button
                type="button"
                onClick={() => setShowAllArchives((p) => !p)}
                className="font-mono text-[11px] uppercase tracking-wider text-ink underline hover:text-stone"
              >
                {showAllArchives
                  ? "RÉDUIRE LES ARCHIVES"
                  : `CONSULTER TOUTES LES ARCHIVES (${archiveUes.length}) →`}
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {visibleArchives.map((ue) => (
              <article
                key={ue.id}
                className="ara-animate-in ara-hover-lift flex flex-col justify-between border border-border bg-card p-4"
              >
                <div>
                  <div className="mb-2 flex items-center justify-between gap-2 font-mono text-[10px] uppercase tracking-wider text-stone">
                    <span>
                      {ue.code} · {ue.classLevel || "VET2"}
                    </span>
                    <span className="text-badge-text">{ue.semester}</span>
                  </div>
                  <h3 className="text-sm font-bold uppercase leading-snug text-ink">
                    {ue.title}
                  </h3>
                  <p className="mt-1.5 line-clamp-2 text-xs leading-relaxed text-stone">
                    {ue.description || ""}
                  </p>
                </div>

                <div className="mt-4 flex items-center justify-between border-t border-border pt-2.5 font-mono text-[10px] uppercase tracking-wider">
                  <span className="text-stone">
                    {ue.totalDocCount ?? ue.officialCount + ue.noteCount} fichiers
                  </span>
                  <Link
                    href={`/ue/${ue.id}`}
                    className="inline-flex items-center gap-1 font-semibold text-ink hover:underline"
                  >
                    <span>Ouvrir</span>
                    <ArrowUpRight className="h-3 w-3" />
                  </Link>
                </div>
              </article>
            ))}
          </div>
        </section>
      )}

      <BulkUeImportModal
        isOpen={bulkUeModalOpen}
        isYearAdmin={isYearAdmin}
        defaultClassLevel={userClassLevel}
        existingUes={ues}
        onClose={() => setBulkUeModalOpen(false)}
        onCompleted={reloadUEs}
      />
    </AppShell>
  );
}
