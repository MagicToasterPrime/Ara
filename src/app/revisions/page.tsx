"use client";

import dynamic from "next/dynamic";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useSession } from "next-auth/react";
import {
  Award,
  Brain,
  CalendarDays,
  Check,
  CheckCircle2,
  FileText,
  Flag,
  Flame,
  Layers,
  Loader2,
  Power,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Trophy,
  XCircle,
} from "lucide-react";
import { AppShell } from "@/components/AppShell";
import { CommunityQuizSection } from "@/components/CommunityQuizSection";
import {
  InteractiveOcclusionPlayer,
  QuestionVisualFigure,
} from "@/components/InteractiveOcclusionPlayer";
import { RevisionCalendarPanel } from "@/components/RevisionCalendarPanel";
import { useSpix } from "@/components/SpixContext";
import type { UserFlashcardSrsSummary } from "@/lib/flashcard-srs";
import { isRevisionQuestionCorrect } from "@/lib/question-grading";
import type {
  ImagePointAnswer,
  RevisionAnswerValue,
  RevisionQuestion,
} from "@/lib/revisions";

const ImagePointCanvas = dynamic(
  () =>
    import("@/components/ImagePointCanvas").then(
      (mod) => mod.ImagePointCanvas
    ),
  {
    ssr: false,
    loading: () => (
      <div className="flex h-64 items-center justify-center border border-border bg-paper font-mono text-xs uppercase tracking-wider text-stone">
        CHARGEMENT DE L&apos;IMAGE DU COURS...
      </div>
    ),
  }
);

interface UserRevisionState {
  revisionEnabled: boolean;
  currentStreak: number;
  bestStreak: number;
  lastRevisionDate: string | null;
  totalRevisionPoints: number;
  completedToday: boolean;
}

interface DailySessionData {
  id: string;
  dateKey: string;
  questions: RevisionQuestion[];
  answers: Record<string, RevisionAnswerValue>;
  score: number;
  totalQuestions: number;
  completed: boolean;
  completedAt: string | null;
}

interface LeaderboardEntry {
  id: string;
  name: string;
  currentStreak: number;
  bestStreak: number;
  totalRevisionPoints: number;
  completedToday: boolean;
}

interface ErrorBookCard {
  id: string;
  fingerprint: string;
  ueId: string;
  ueCode: string;
  chapterId: string;
  chapterTitle: string;
  wrongCount: number;
  srsBox: number;
  mastered: boolean;
  nextReviewDate: string;
  question: RevisionQuestion;
}

interface WeakChapterSummary {
  ueId: string;
  ueCode: string;
  chapterTitle: string;
  errorCount: number;
  activeItems: number;
}

interface UserErrorBookPayload {
  items: ErrorBookCard[];
  weakChapters: WeakChapterSummary[];
  dueCount: number;
  activeCount: number;
  masteredCount: number;
}

interface SharedQuizMeta {
  dateKey: string;
  ueCode: string | null;
  ueTitle: string | null;
  generatedAt: string;
  generatedByAi: boolean;
}

interface RevisionsPayload {
  dailyQuizGlobalEnabled?: boolean;
  userState: UserRevisionState;
  todayKey: string;
  hasCourseContent: boolean;
  todaySession: DailySessionData | null;
  leaderboard: LeaderboardEntry[];
  errorBook?: UserErrorBookPayload;
  flashcardSrs?: UserFlashcardSrsSummary;
  gradingResults?: Record<string, boolean>;
  sharedQuizMeta?: SharedQuizMeta | null;
}

const TYPE_LABELS: Record<RevisionQuestion["type"], string> = {
  QCU: "QCU",
  QCM: "QCM",
  QROC: "QROC",
  FLASHCARD: "Flashcard",
  FILL_BLANK: "Texte à trou",
  IMAGE_POINT: "Image",
  IMAGE_OCCLUSION: "Schéma",
};

export default function RevisionsPage() {
  const { data: session } = useSession();
  const { setPageContext } = useSpix();

  const [data, setData] = useState<RevisionsPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [answers, setAnswers] = useState<Record<string, RevisionAnswerValue>>(
    {}
  );
  const [gradingResults, setGradingResults] = useState<
    Record<string, boolean> | null
  >(null);
  const [flippedCards, setFlippedCards] = useState<Record<string, boolean>>({});
  const [revealedErrorIds, setRevealedErrorIds] = useState<
    Record<string, boolean>
  >({});

  // Global Flashcards SRS Deck state
  const [srsIdx, setSrsIdx] = useState(0);
  const [srsFlipped, setSrsFlipped] = useState(false);
  const [srsBusy, setSrsBusy] = useState(false);
  const [srsTouchStartX, setSrsTouchStartX] = useState<number | null>(null);

  // Carnet d'erreurs filter + Quiz de rattrapage state
  const [errorUeFilter, setErrorUeFilter] = useState<string>("ALL");
  const [catchupActive, setCatchupActive] = useState(false);
  const [catchupAnswers, setCatchupAnswers] = useState<
    Record<string, RevisionAnswerValue>
  >({});
  const [catchupResults, setCatchupResults] = useState<
    Record<string, boolean> | null
  >(null);
  const [catchupSubmitted, setCatchupSubmitted] = useState(false);
  const [catchupBusy, setCatchupBusy] = useState(false);

  // Content issue reporting state
  const [reportingQId, setReportingQId] = useState<string | null>(null);
  const [reportText, setReportText] = useState("");
  const [reportSentIds, setReportSentIds] = useState<Record<string, boolean>>(
    {}
  );
  const [reportBusy, setReportBusy] = useState(false);
  const [activeTab, setActiveTab] = useState<"DAILY" | "CALENDAR">("DAILY");

  useEffect(() => {
    if (typeof window !== "undefined") {
      const sp = new URLSearchParams(window.location.search);
      if (sp.get("tab") === "calendar") {
        setActiveTab("CALENDAR");
      }
    }
  }, []);

  useEffect(() => {
    setPageContext({ mode: "GLOBAL" });
  }, [setPageContext]);

  const loadRevisions = useCallback(async () => {
    try {
      const res = await fetch("/api/revisions", { cache: "no-store" });
      if (!res.ok) return;
      const json = (await res.json()) as RevisionsPayload;
      setData(json);
      if (json.todaySession) {
        setAnswers(json.todaySession.answers || {});
        if (!json.todaySession.completed) {
          setGradingResults(null);
          setFlippedCards({});
        }
      }
    } catch {
      setError("Impossible de charger les révisions.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadRevisions();
  }, [loadRevisions]);

  async function postAction(body: Record<string, unknown>) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/revisions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const json = (await res.json()) as RevisionsPayload & { error?: string };
      if (!res.ok) {
        setError(json.error || "Erreur lors de l'opération.");
        return;
      }
      setData(json);
      if (json.todaySession) {
        setAnswers(json.todaySession.answers || {});
      }
      if (json.gradingResults) {
        setGradingResults(json.gradingResults);
      } else if (json.todaySession && !json.todaySession.completed) {
        setGradingResults(null);
        setFlippedCards({});
      }
    } finally {
      setBusy(false);
    }
  }

  function handleSelectQCU(questionId: string, optionIdx: number) {
    if (data?.todaySession?.completed) return;
    setAnswers((prev) => ({ ...prev, [questionId]: [optionIdx] }));
  }

  function handleToggleQCM(questionId: string, optionIdx: number) {
    if (data?.todaySession?.completed) return;
    setAnswers((prev) => {
      const current = Array.isArray(prev[questionId])
        ? (prev[questionId] as number[])
        : [];
      const exists = current.includes(optionIdx);
      const next = exists
        ? current.filter((i) => i !== optionIdx)
        : [...current, optionIdx];
      return { ...prev, [questionId]: next };
    });
  }

  function handleTextAnswer(questionId: string, val: string) {
    if (data?.todaySession?.completed) return;
    setAnswers((prev) => ({ ...prev, [questionId]: val }));
  }

  function handleImagePoint(questionId: string, val: ImagePointAnswer) {
    if (data?.todaySession?.completed) return;
    setAnswers((prev) => ({ ...prev, [questionId]: val }));
  }

  async function handleRateSrsCard(
    rating: "AGAIN" | "HARD" | "GOOD" | "EASY"
  ) {
    const deck = data?.flashcardSrs?.dueDeck || [];
    const card = deck[srsIdx];
    if (!card || srsBusy) return;
    setSrsBusy(true);
    try {
      const res = await fetch("/api/studio/srs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          artifactId: card.artifactId,
          cardKey: card.cardKey,
          front: card.front,
          ueId: card.ueId,
          ueCode: card.ueCode,
          documentId: card.documentId,
          rating,
        }),
      });
      if (res.ok) {
        setSrsFlipped(false);
        await loadRevisions();
        setSrsIdx((prev) => (prev >= Math.max(0, deck.length - 2) ? 0 : prev));
      }
    } finally {
      setSrsBusy(false);
    }
  }

  async function handleSubmitDailyReport(q: RevisionQuestion) {
    if (!reportText.trim() || reportBusy) return;
    setReportBusy(true);
    try {
      const res = await fetch("/api/studio/reports", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ueId: q.ueId,
          ueCode: q.ueCode,
          documentId: q.documentId,
          targetKind: "DAILY_QUIZ",
          itemLabel: `Quiz jour · ${q.type} · ${q.prompt.slice(0, 70)}`,
          description: reportText.trim(),
        }),
      });
      if (res.ok) {
        setReportSentIds((p) => ({ ...p, [q.id]: true }));
        setReportingQId(null);
        setReportText("");
      }
    } finally {
      setReportBusy(false);
    }
  }

  async function handleSubmitCatchupQuiz(
    items: Array<{ id: string; question: RevisionQuestion }>
  ) {
    if (catchupBusy || items.length === 0) return;
    setCatchupBusy(true);
    try {
      const resMap: Record<string, boolean> = {};
      await Promise.all(
        items.map(async (item) => {
          const ok = isRevisionQuestionCorrect(
            item.question,
            catchupAnswers[item.id]
          );
          resMap[item.id] = ok;
          await fetch("/api/revisions", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "REVIEW_ERROR",
              errorItemId: item.id,
              rating: ok ? "GOOD" : "AGAIN",
            }),
          }).catch(() => null);
        })
      );
      setCatchupResults(resMap);
      setCatchupSubmitted(true);
      await loadRevisions();
    } finally {
      setCatchupBusy(false);
    }
  }

  const dailyQuizGlobalEnabled = data?.dailyQuizGlobalEnabled ?? true;
  const userState = data?.userState;
  const sessionData = data?.todaySession;
  const sharedMeta = data?.sharedQuizMeta || null;
  const isYearAdmin = session?.user?.globalRole === "YEAR_ADMIN";
  const leaderboard = data?.leaderboard || [];
  const errorBook = data?.errorBook;
  const activeErrorItems = (errorBook?.items || []).filter(
    (item) => !item.mastered
  );
  const sessionUe = sessionData?.questions?.[0]
    ? {
        code: sessionData.questions[0].ueCode,
        title: sessionData.questions[0].ueTitle,
      }
    : null;
  const sessionGeneratedByAi = Boolean(
    sessionData?.questions?.some((q) => q.generatedByAi)
  );

  return (
    <AppShell>
      <div className="space-y-6">
        {/* Top Masthead + Activation Toggle */}
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-border pb-4">
          <div>
            <h1 className="text-lg font-bold uppercase tracking-tight text-ink">
              Révisions
            </h1>
            <p className="font-mono text-[11px] uppercase tracking-wider text-stone">
              Quiz du jour · Flashcards SRS · Carnet d&apos;erreurs
            </p>
          </div>

          {userState &&
            (dailyQuizGlobalEnabled ? (
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  postAction({
                    action: "TOGGLE",
                    enabled: !userState.revisionEnabled,
                  })
                }
                className={`inline-flex items-center gap-2 border px-4 py-2 font-mono text-xs uppercase tracking-wider transition-colors disabled:opacity-50 ${
                  userState.revisionEnabled
                    ? "border-forest bg-forest/10 font-semibold text-forest hover:bg-forest/20"
                    : "border-ink bg-ink text-card hover:bg-ink/90"
                }`}
              >
                <Power className="h-3.5 w-3.5" />
                <span>
                  {userState.revisionEnabled
                    ? "RÉVISIONS JOURNALIÈRES : ACTIVÉES"
                    : "ACTIVER LES RÉVISIONS JOURNALIÈRES"}
                </span>
              </button>
            ) : (
              <span className="inline-flex items-center gap-2 border border-carmine/40 bg-carmine/10 px-4 py-2 font-mono text-xs font-semibold uppercase tracking-wider text-carmine">
                <Power className="h-3.5 w-3.5" />
                <span>QUIZ JOURNALIER EN PAUSE (ADMIN)</span>
              </span>
            ))}
        </div>

        {/* Navigation Tabs: Quiz/SRS vs Calendrier d'examens */}
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => setActiveTab("DAILY")}
            className={`inline-flex items-center gap-2 border px-4 py-2 font-mono text-xs uppercase tracking-wider transition-colors ${
              activeTab === "DAILY"
                ? "border-ink bg-ink font-semibold text-card"
                : "border-border bg-card text-ink hover:bg-paper"
            }`}
          >
            <Flame className="h-3.5 w-3.5" />
            <span>Quiz &amp; Flashcards</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab("CALENDAR")}
            className={`inline-flex items-center gap-2 border px-4 py-2 font-mono text-xs uppercase tracking-wider transition-colors ${
              activeTab === "CALENDAR"
                ? "border-ink bg-ink font-semibold text-card"
                : "border-border bg-card text-ink hover:bg-paper"
            }`}
          >
            <CalendarDays className="h-3.5 w-3.5" />
            <span>Calendrier de révision</span>
          </button>
        </div>

        {activeTab === "CALENDAR" ? (
          <RevisionCalendarPanel />
        ) : (
          <>

        {error && (
          <div className="border border-carmine/40 bg-carmine/10 px-4 py-2.5 font-mono text-xs text-carmine">
            {error}
          </div>
        )}

        {/* Metrics Row */}
        {userState && (
          <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
            <div
              className="border border-border bg-card p-4"
              style={{ borderTop: "3px solid #D99B26" }}
            >
              <div className="flex items-center justify-between font-mono text-[10px] uppercase tracking-wider text-stone">
                <span>STREAK ACTUEL</span>
                <Flame className="h-4 w-4 text-amber" />
              </div>
              <p className="mt-1.5 font-mono text-xl font-bold text-ink">
                {userState.currentStreak} JOURS
              </p>
            </div>

            <div
              className="border border-border bg-card p-4"
              style={{ borderTop: "3px solid #3D6B99" }}
            >
              <div className="flex items-center justify-between font-mono text-[10px] uppercase tracking-wider text-stone">
                <span>RECORD PERSONNEL</span>
                <Trophy className="h-4 w-4 text-slate" />
              </div>
              <p className="mt-1.5 font-mono text-xl font-bold text-ink">
                {userState.bestStreak} JOURS
              </p>
            </div>

            <div
              className="border border-border bg-card p-4"
              style={{ borderTop: "3px solid #3B7A57" }}
            >
              <div className="flex items-center justify-between font-mono text-[10px] uppercase tracking-wider text-stone">
                <span>POINTS CUMULÉS</span>
                <Award className="h-4 w-4 text-forest" />
              </div>
              <p className="mt-1.5 font-mono text-xl font-bold text-ink">
                {userState.totalRevisionPoints} PTS
              </p>
            </div>

            <div
              className="border border-border bg-card p-4"
              style={{
                borderTop: `3px solid ${
                  userState.completedToday ? "#3B7A57" : "#C83E4D"
                }`,
              }}
            >
              <div className="flex items-center justify-between font-mono text-[10px] uppercase tracking-wider text-stone">
                <span>SÉANCE DU JOUR</span>
                <CheckCircle2
                  className={`h-4 w-4 ${
                    userState.completedToday ? "text-forest" : "text-stone"
                  }`}
                />
              </div>
              <p
                className={`mt-1.5 font-mono text-sm font-bold uppercase ${
                  userState.completedToday ? "text-forest" : "text-ink"
                }`}
              >
                {!dailyQuizGlobalEnabled
                  ? "EN PAUSE (ADMIN)"
                  : userState.completedToday
                  ? "VALIDÉE AUJOURD'HUI"
                  : userState.revisionEnabled
                  ? "EN ATTENTE"
                  : "INACTIVE"}
              </p>
            </div>
          </div>
        )}

        {loading || !data ? (
          <div className="border border-border bg-card p-8 font-mono text-xs uppercase tracking-wider text-stone">
            CHARGEMENT DES SÉANCES DE RÉVISION...
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
            {/* Left 8 Columns: Daily Quiz Engine */}
            <section className="space-y-4 lg:col-span-8">
              {!dailyQuizGlobalEnabled ? (
                <div
                  className="border border-border bg-card p-8"
                  style={{ borderTop: "3px solid #C83E4D" }}
                >
                  <p className="font-mono text-xs font-semibold uppercase tracking-wider text-carmine">
                    QUIZ JOURNALIER MOMENTANÉMENT DÉSACTIVÉ
                  </p>
                  <h2 className="mt-2 text-lg font-bold uppercase tracking-tight text-ink">
                    Quiz du jour en pause
                  </h2>
                  <p className="mt-1 text-sm text-stone">
                    Vos flashcards SRS, carnet d&apos;erreurs et quiz promo restent actifs.
                  </p>
                  {isYearAdmin && (
                    <Link
                      href="/admin"
                      className="mt-5 inline-flex items-center gap-2 border border-ink bg-ink px-5 py-2.5 font-mono text-xs uppercase tracking-wider text-card hover:bg-ink/90"
                    >
                      <Power className="h-4 w-4" />
                      <span>RÉACTIVER DANS L&apos;ESPACE ADMIN</span>
                    </Link>
                  )}
                </div>
              ) : !userState?.revisionEnabled ? (
                <div
                  className="border border-border bg-card p-8"
                  style={{ borderTop: "3px solid #D99B26" }}
                >
                  <p className="font-mono text-xs font-semibold uppercase tracking-wider text-stone">
                    PROGRAMME QUOTIDIEN DÉSACTIVÉ
                  </p>
                  <h2 className="mt-2 text-lg font-bold uppercase tracking-tight text-ink">
                    Quiz quotidien désactivé
                  </h2>
                  <p className="mt-1 text-sm text-stone">
                    Activez-le pour recevoir une séance quotidienne sur vos UE.
                  </p>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      postAction({ action: "TOGGLE", enabled: true })
                    }
                    className="mt-5 inline-flex items-center gap-2 border border-ink bg-ink px-5 py-2.5 font-mono text-xs uppercase tracking-wider text-card hover:bg-ink/90"
                  >
                    <Flame className="h-4 w-4" />
                    <span>ACTIVER ET GÉNÉRER MA SÉANCE DU JOUR</span>
                  </button>
                </div>
              ) : !data.hasCourseContent ? (
                <div className="border border-border bg-card p-8 text-center">
                  <p className="font-mono text-xs font-semibold uppercase tracking-wider text-ink">
                    Aucun cours indexé pour le quiz
                  </p>
                  <p className="mt-1 text-sm text-stone">
                    Importez au moins un document texte dans une UE.
                  </p>
                  <Link
                    href="/"
                    className="mt-4 inline-block border border-ink bg-ink px-4 py-2 font-mono text-xs uppercase tracking-wider text-card"
                  >
                    VOIR LES UE
                  </Link>
                </div>
              ) : !sessionData || sessionData.questions.length === 0 ? (
                <div className="border border-border bg-card p-8 text-center">
                  <p className="font-mono text-xs uppercase tracking-wider text-stone">
                    PRÊT À GÉNÉRER VOTRE SÉANCE DU JOUR ({data.todayKey})
                  </p>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => postAction({ action: "GENERATE_DAILY" })}
                    className="mt-4 inline-flex items-center gap-2 border border-ink bg-ink px-5 py-2.5 font-mono text-xs uppercase tracking-wider text-card"
                  >
                    {busy ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <RefreshCw className="h-4 w-4" />
                    )}
                    <span>GÉNÉRER LE QUIZ DU JOUR</span>
                  </button>
                </div>
              ) : (
                <div className="space-y-4">
                  {/* Session Status Header */}
                  <div className="flex flex-wrap items-center justify-between gap-3 border border-border bg-card px-4 py-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-xs font-bold uppercase tracking-wider text-ink">
                        SÉANCE DU {sessionData.dateKey} ·{" "}
                        {sessionData.questions.length} QUESTIONS
                      </span>
                      <span className="border border-ink bg-ink px-2 py-0.5 font-mono text-[10px] font-bold uppercase tracking-wider text-card">
                        QUIZ COMMUN 06H00
                        {sharedMeta?.generatedAt
                          ? ` · ${new Date(
                              sharedMeta.generatedAt
                            ).toLocaleTimeString("fr-FR", {
                              hour: "2-digit",
                              minute: "2-digit",
                            })}`
                          : ""}
                      </span>
                      {sessionUe && (
                        <span className="border border-border bg-paper px-2 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-ink">
                          UE : {sessionUe.code} — {sessionUe.title}
                        </span>
                      )}
                      {sessionGeneratedByAi && (
                        <span className="inline-flex items-center gap-1 border border-forest/40 bg-forest/10 px-2 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-forest">
                          <Sparkles className="h-3 w-3" />
                          <span>GÉNÉRÉ PAR IA SPIX</span>
                        </span>
                      )}
                      {sessionData.completed && (
                        <span className="bg-badge-bg px-2 py-0.5 font-mono text-[11px] font-bold uppercase tracking-wider text-badge-text">
                          SCORE : {sessionData.score} /{" "}
                          {sessionData.totalQuestions}
                        </span>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      {isYearAdmin && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            postAction({
                              action: "GENERATE_DAILY",
                              forceShared: true,
                            })
                          }
                          className="inline-flex items-center gap-1.5 border border-ink bg-paper px-3 py-1.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-ink hover:bg-pinned disabled:opacity-50"
                        >
                          <RefreshCw
                            className={`h-3.5 w-3.5 ${busy ? "animate-spin" : ""}`}
                          />
                          <span>REGÉNÉRER LE QUIZ COMMUN (POUR TOUS)</span>
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => postAction({ action: "GENERATE_BONUS" })}
                        className="inline-flex items-center gap-1.5 border border-border bg-paper px-3 py-1.5 font-mono text-[11px] uppercase tracking-wider text-ink hover:border-ink disabled:opacity-50"
                      >
                        <RefreshCw
                          className={`h-3.5 w-3.5 ${busy ? "animate-spin" : ""}`}
                        />
                        <span>QUIZ BONUS D&apos;ENTRAÎNEMENT</span>
                      </button>
                    </div>
                  </div>

                  {/* 5 Random Chapters Summary Strip */}
                  {(() => {
                    const chapters: Array<{
                      title: string;
                      count: number;
                      slotIndex: number;
                    }> = [];
                    const map = new Map<
                      string,
                      { title: string; count: number; slotIndex: number }
                    >();
                    sessionData.questions.forEach((q, idx) => {
                      const key = `${Math.floor(idx / 4)}:${q.chapterId || q.chapterTitle}`;
                      const existing = map.get(key);
                      if (existing) {
                        existing.count += 1;
                      } else {
                        const entry = {
                          title: q.chapterTitle,
                          count: 1,
                          slotIndex: chapters.length + 1,
                        };
                        map.set(key, entry);
                        chapters.push(entry);
                      }
                    });
                    return (
                      <div className="border border-border bg-paper px-4 py-3">
                        <p className="mb-2 font-mono text-[10px] font-semibold uppercase tracking-wider text-stone">
                          {chapters.length} CHAPITRE
                          {chapters.length > 1 ? "S" : ""} ALÉATOIRE
                          {chapters.length > 1 ? "S" : ""} DE{" "}
                          {sessionUe?.code || "L'UE"} (1 QUIZ TOUT NEUF PAR
                          CHAPITRE) :
                        </p>
                        <div className="flex flex-wrap gap-1.5">
                          {chapters.map((ch) => (
                            <span
                              key={`${ch.slotIndex}-${ch.title}`}
                              className="border border-border bg-card px-2 py-1 font-mono text-[10px] text-ink"
                            >
                              <strong className="text-badge-text">
                                {ch.slotIndex}.
                              </strong>{" "}
                              {ch.title} ({ch.count} Q)
                            </span>
                          ))}
                        </div>
                      </div>
                    );
                  })()}

                  {/* Questions List */}
                  {sessionData.questions.map((q, qIdx) => {
                    const isGraded = sessionData.completed;
                    const isCorrect = gradingResults
                      ? gradingResults[q.id]
                      : undefined;
                    const totalSlots = Math.max(
                      1,
                      Math.ceil(sessionData.questions.length / 4)
                    );
                    const chapterSlotNum = Math.floor(qIdx / 4) + 1;
                    const isStartOfChapterQuiz = qIdx % 4 === 0;

                    return (
                      <div key={q.id} className="space-y-3">
                        {isStartOfChapterQuiz && (
                          <div
                            className="flex flex-wrap items-center justify-between gap-2 border border-border bg-paper px-4 py-2"
                            style={{ borderLeft: "3px solid #3D6B99" }}
                          >
                            <span className="font-mono text-[11px] font-bold uppercase tracking-wider text-ink">
                              QUIZ CHAPITRE {chapterSlotNum}/{totalSlots} ·{" "}
                              {q.chapterTitle}
                            </span>
                            <span className="font-mono text-[10px] uppercase tracking-wider text-stone">
                              {q.ueCode} · QCU · QCM · QROC · FLASHCARD
                            </span>
                          </div>
                        )}
                      <article
                        className={`ara-animate-in border bg-card p-5 ${
                          isGraded && isCorrect === true
                            ? "border-forest"
                            : isGraded && isCorrect === false
                            ? "border-carmine"
                            : "border-border"
                        }`}
                      >
                        {/* Meta Header */}
                        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="border border-ink bg-ink px-2 py-0.5 font-mono text-[10px] font-bold uppercase tracking-wider text-card">
                              Q{qIdx + 1}
                            </span>
                            <span className="bg-badge-bg px-2 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-badge-text">
                              {TYPE_LABELS[q.type]}
                            </span>
                            <span className="border border-border bg-paper px-2 py-0.5 font-mono text-[10px] uppercase tracking-wider text-stone">
                              CH.{chapterSlotNum}/{totalSlots} · {q.chapterTitle}
                            </span>
                          </div>

                          <Link
                            href={`/ue/${q.ueId}?doc=${encodeURIComponent(
                              q.documentId
                            )}&page=${q.pageNumber}`}
                            className="inline-flex items-center gap-1 font-mono text-[10px] uppercase tracking-wider text-badge-text hover:underline"
                          >
                            <FileText className="h-3 w-3" />
                            <span>
                              {q.fileName} · P.{q.pageNumber}
                            </span>
                          </Link>
                        </div>

                        {q.clinicalCase && (
                          <div
                            className="mb-3 border border-[#3D6B99]/40 bg-[#EEF4FA] px-3.5 py-2.5 text-xs text-ink"
                            style={{ borderLeft: "3px solid #3D6B99" }}
                          >
                            <p className="mb-1 font-mono text-[10px] font-bold uppercase tracking-wider text-[#3D6B99]">
                              CAS CLINIQUE · ÉTAPE {q.clinicalCase.stepIndex}/
                              {q.clinicalCase.totalSteps}
                              {q.clinicalCase.stepTitle
                                ? ` · ${q.clinicalCase.stepTitle}`
                                : ""}
                            </p>
                            <p className="leading-relaxed text-ink">
                              {q.clinicalCase.vignette}
                            </p>
                          </div>
                        )}

                        <p className="mb-4 text-sm font-semibold leading-relaxed text-ink">
                          {q.prompt}
                        </p>

                        {q.type !== "IMAGE_OCCLUSION" &&
                          (q.imageUrl || q.imageDataUrl) && (
                            <QuestionVisualFigure
                              imageUrl={q.imageUrl}
                              imageDataUrl={q.imageDataUrl}
                              caption={q.imageCaption}
                              spoilerMasks={q.spoilerMasks}
                              revealSpoilers={isGraded}
                            />
                          )}

                        {q.type === "IMAGE_OCCLUSION" && q.masks && (
                          <InteractiveOcclusionPlayer
                            questionId={`daily-${q.id}`}
                            imageUrl={q.imageUrl}
                            imageDataUrl={q.imageDataUrl}
                            masks={q.masks}
                            showWordBank={q.showWordBank !== false}
                            value={
                              answers[q.id] &&
                              typeof answers[q.id] === "object" &&
                              !Array.isArray(answers[q.id]) &&
                              !("matchedTarget" in (answers[q.id] as object))
                                ? (answers[q.id] as Record<string, string>)
                                : {}
                            }
                            disabled={isGraded}
                            showCorrection={isGraded}
                            onChange={(nextMap) => {
                              if (!isGraded) {
                                setAnswers((prev) => ({
                                  ...prev,
                                  [q.id]: nextMap,
                                }));
                              }
                            }}
                          />
                        )}

                        {/* QCU / QCM */}
                        {(q.type === "QCU" || q.type === "QCM") && q.options && (
                          <div className="space-y-2">
                            {q.options.map((opt, optIdx) => {
                              const selectedArr = Array.isArray(answers[q.id])
                                ? (answers[q.id] as number[])
                                : [];
                              const isSelected = selectedArr.includes(optIdx);
                              const isExpected =
                                q.correctIndices?.includes(optIdx) ?? false;

                              let boxStyle =
                                "border-border bg-paper text-ink hover:border-ink";
                              if (isGraded) {
                                if (isExpected) {
                                  boxStyle =
                                    "border-forest bg-forest/10 text-ink";
                                } else if (isSelected && !isExpected) {
                                  boxStyle =
                                    "border-carmine bg-carmine/10 text-ink";
                                }
                              } else if (isSelected) {
                                boxStyle = "border-ink bg-pinned text-ink";
                              }

                              const optReason = q.optionExplanations?.[optIdx];
                              const letter = String.fromCharCode(65 + optIdx);

                              return (
                                <div key={optIdx} className="space-y-1">
                                  <button
                                    type="button"
                                    disabled={isGraded}
                                    onClick={() =>
                                      q.type === "QCU"
                                        ? handleSelectQCU(q.id, optIdx)
                                        : handleToggleQCM(q.id, optIdx)
                                    }
                                    className={`flex w-full items-start gap-3 border p-3 text-left text-sm transition-colors ${boxStyle}`}
                                  >
                                    <span
                                      className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center border font-mono text-[10px] font-bold ${
                                        isSelected
                                          ? "border-ink bg-ink text-card"
                                          : "border-border bg-card text-stone"
                                      }`}
                                    >
                                      {isSelected ? "✓" : letter}
                                    </span>
                                    <span className="flex-1 leading-snug">
                                      {opt}
                                    </span>
                                  </button>
                                  {isGraded && optReason && (
                                    <p
                                      className={`ml-2 border-l-2 pl-2.5 text-xs leading-snug ${
                                        isExpected
                                          ? "border-forest text-forest"
                                          : isSelected
                                          ? "border-carmine text-carmine"
                                          : "border-border text-stone"
                                      }`}
                                    >
                                      {letter} : {optReason}
                                    </p>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}

                        {/* QROC */}
                        {q.type === "QROC" && (
                          <div className="space-y-3">
                            <textarea
                              rows={3}
                              disabled={isGraded}
                              value={
                                typeof answers[q.id] === "string"
                                  ? (answers[q.id] as string)
                                  : ""
                              }
                              onChange={(e) =>
                                handleTextAnswer(q.id, e.target.value)
                              }
                              placeholder="Rédigez votre réponse courte (mot-clé, définition, mécanisme)..."
                              className="w-full border border-border bg-paper px-3 py-2.5 text-sm text-ink placeholder:text-stone focus:border-ink focus:outline-none disabled:opacity-75"
                            />

                            {isGraded && q.correctAnswer && (
                              <div className="border border-forest/40 bg-forest/10 p-3 text-xs text-ink">
                                <p className="font-mono text-[10px] font-bold uppercase tracking-wider text-forest">
                                  RÉPONSE ATTENDUE : {q.correctAnswer}
                                </p>
                                {q.acceptedKeywords &&
                                  q.acceptedKeywords.length > 1 && (
                                    <p className="mt-1 font-mono text-[10px] uppercase tracking-wider text-stone">
                                      MOTS-CLÉS ACCEPTÉS :{" "}
                                      {q.acceptedKeywords.join(" · ")}
                                    </p>
                                  )}
                              </div>
                            )}
                          </div>
                        )}

                        {/* FLASHCARD */}
                        {q.type === "FLASHCARD" && (
                          <div className="space-y-3">
                            {!flippedCards[q.id] && !isGraded ? (
                              <div className="ara-flip-in border border-border bg-paper p-5 text-center">
                                <p className="font-mono text-[10px] uppercase tracking-wider text-stone">
                                  RECTO · FORMULEZ MENTALEMENT LA RÉPONSE PUIS
                                  RETOURNEZ LA CARTE
                                </p>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setFlippedCards((prev) => ({
                                      ...prev,
                                      [q.id]: true,
                                    }))
                                  }
                                  className="mt-3 inline-flex items-center gap-2 border border-ink bg-ink px-4 py-2 font-mono text-xs uppercase tracking-wider text-card hover:bg-ink/90"
                                >
                                  <RotateCcw className="h-3.5 w-3.5" />
                                  <span>
                                    RETOURNER LA FLASHCARD (VOIR LE VERSO)
                                  </span>
                                </button>
                              </div>
                            ) : (
                              <div className="ara-flip-in space-y-3">
                                <div
                                  className="border border-border bg-paper p-4"
                                  style={{ borderLeft: "3px solid #3D6B99" }}
                                >
                                  <div className="mb-1.5 flex items-center justify-between gap-2">
                                    <span className="font-mono text-[10px] font-bold uppercase tracking-wider text-slate">
                                      VERSO · RÉPONSE DU COURS
                                    </span>
                                    {!isGraded && (
                                      <button
                                        type="button"
                                        onClick={() =>
                                          setFlippedCards((prev) => ({
                                            ...prev,
                                            [q.id]: false,
                                          }))
                                        }
                                        className="font-mono text-[10px] uppercase tracking-wider text-stone hover:text-ink"
                                      >
                                        MASQUER LE VERSO
                                      </button>
                                    )}
                                  </div>
                                  <p className="text-sm leading-relaxed text-ink">
                                    {q.flashcardBack || q.explanation}
                                  </p>
                                </div>

                                <div className="flex flex-wrap gap-2">
                                  <button
                                    type="button"
                                    disabled={isGraded}
                                    onClick={() =>
                                      handleTextAnswer(q.id, "KNOWN")
                                    }
                                    className={`inline-flex flex-1 items-center justify-center gap-1.5 border px-3 py-2.5 font-mono text-xs font-semibold uppercase tracking-wider transition-colors ${
                                      answers[q.id] === "KNOWN"
                                        ? "border-forest bg-forest text-card"
                                        : "border-forest/50 bg-forest/10 text-forest hover:bg-forest/20"
                                    } disabled:opacity-80`}
                                  >
                                    <Check className="h-3.5 w-3.5" />
                                    <span>JE SAVAIS (MAÎTRISÉ)</span>
                                  </button>

                                  <button
                                    type="button"
                                    disabled={isGraded}
                                    onClick={() =>
                                      handleTextAnswer(q.id, "REVIEW")
                                    }
                                    className={`inline-flex flex-1 items-center justify-center gap-1.5 border px-3 py-2.5 font-mono text-xs font-semibold uppercase tracking-wider transition-colors ${
                                      answers[q.id] === "REVIEW"
                                        ? "border-carmine bg-carmine text-card"
                                        : "border-carmine/50 bg-carmine/10 text-carmine hover:bg-carmine/20"
                                    } disabled:opacity-80`}
                                  >
                                    <XCircle className="h-3.5 w-3.5" />
                                    <span>À REVOIR (CARNET SRS)</span>
                                  </button>
                                </div>
                              </div>
                            )}
                          </div>
                        )}

                        {/* FILL_BLANK */}
                        {q.type === "FILL_BLANK" && (
                          <div className="space-y-3">
                            <div className="border border-border bg-paper p-3.5 text-sm leading-relaxed text-ink">
                              {q.sentenceWithBlank}
                            </div>

                            <input
                              type="text"
                              disabled={isGraded}
                              value={
                                typeof answers[q.id] === "string"
                                  ? (answers[q.id] as string)
                                  : ""
                              }
                              onChange={(e) =>
                                handleTextAnswer(q.id, e.target.value)
                              }
                              placeholder="Tapez le terme exact ou sélectionnez-le ci-dessous..."
                              className="w-full border border-border bg-paper px-3 py-2 font-mono text-xs text-ink focus:border-ink focus:outline-none disabled:opacity-75"
                            />

                            {q.wordBank && q.wordBank.length > 0 && (
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-mono text-[10px] uppercase tracking-wider text-stone">
                                  SUGGESTIONS :
                                </span>
                                {q.wordBank.map((term) => {
                                  const selected = answers[q.id] === term;
                                  return (
                                    <button
                                      key={term}
                                      type="button"
                                      disabled={isGraded}
                                      onClick={() =>
                                        handleTextAnswer(q.id, term)
                                      }
                                      className={`border px-2.5 py-1 font-mono text-xs transition-colors ${
                                        selected
                                          ? "border-ink bg-ink text-card"
                                          : "border-border bg-paper text-ink hover:border-ink"
                                      }`}
                                    >
                                      {term}
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        )}

                        {/* IMAGE_POINT */}
                        {q.type === "IMAGE_POINT" && (
                          <ImagePointCanvas
                            documentId={q.documentId}
                            pageNumber={q.pageNumber}
                            targetPhrase={q.targetPhrase}
                            fallbackZones={q.fallbackZones}
                            correctZoneId={q.correctZoneId}
                            value={
                              answers[q.id] &&
                              typeof answers[q.id] === "object" &&
                              !Array.isArray(answers[q.id])
                                ? (answers[q.id] as ImagePointAnswer)
                                : undefined
                            }
                            disabled={isGraded}
                            showCorrection={isGraded}
                            onChange={(val) => handleImagePoint(q.id, val)}
                          />
                        )}

                        {/* Correction / Explanation Box */}
                        {isGraded && (
                          <div className="mt-4 flex items-start gap-2.5 border-t border-border pt-3">
                            {isCorrect === false ? (
                              <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-carmine" />
                            ) : (
                              <Check className="mt-0.5 h-4 w-4 shrink-0 text-forest" />
                            )}
                            <div className="text-xs leading-relaxed text-ink">
                              <p className="font-mono text-[10px] font-bold uppercase tracking-wider text-stone">
                                CORRECTION &amp; SOURCE
                              </p>
                              <p className="mt-0.5">{q.explanation}</p>
                            </div>
                          </div>
                        )}

                        {/* Issue Report Row */}
                        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2">
                          {reportSentIds[q.id] ? (
                            <span className="font-mono text-[10px] uppercase tracking-wider text-forest">
                              ✓ SIGNALEMENT ENVOYÉ À L&apos;ADMINISTRATION
                            </span>
                          ) : reportingQId === q.id ? (
                            <div className="w-full space-y-2">
                              <textarea
                                rows={2}
                                value={reportText}
                                onChange={(e) => setReportText(e.target.value)}
                                placeholder="Décrivez brièvement l'erreur (réponse fausse, imprécision, coquille...)"
                                className="w-full border border-border bg-paper px-2.5 py-1.5 text-xs text-ink focus:border-ink focus:outline-none"
                              />
                              <div className="flex items-center justify-end gap-2">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setReportingQId(null);
                                    setReportText("");
                                  }}
                                  className="border border-border bg-paper px-2.5 py-1 font-mono text-[10px] uppercase text-stone hover:text-ink"
                                >
                                  ANNULER
                                </button>
                                <button
                                  type="button"
                                  disabled={reportBusy || reportText.trim().length < 4}
                                  onClick={() => void handleSubmitDailyReport(q)}
                                  className="border border-carmine bg-carmine px-3 py-1 font-mono text-[10px] font-semibold uppercase text-card disabled:opacity-50"
                                >
                                  {reportBusy ? "ENVOI..." : "ENVOYER SIGNALEMENT"}
                                </button>
                              </div>
                            </div>
                          ) : (
                            <button
                              type="button"
                              onClick={() => {
                                setReportingQId(q.id);
                                setReportText("");
                              }}
                              className="inline-flex items-center gap-1 font-mono text-[10px] uppercase tracking-wider text-stone hover:text-carmine"
                            >
                              <Flag className="h-3 w-3" />
                              <span>SIGNALER UNE ERREUR</span>
                            </button>
                          )}
                        </div>
                      </article>
                      </div>
                    );
                  })}

                  {/* Submit Button */}
                  {!sessionData.completed && (
                    <div className="flex justify-end border border-border bg-card p-4">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          postAction({ action: "SUBMIT", answers })
                        }
                        className="inline-flex items-center gap-2 border border-ink bg-ink px-6 py-3 font-mono text-xs font-semibold uppercase tracking-wider text-card hover:bg-ink/90 disabled:opacity-50"
                      >
                        {busy ? (
                          <Loader2 className="h-4 w-4 animate-spin" />
                        ) : (
                          <Flame className="h-4 w-4 text-amber" />
                        )}
                        <span>VALIDER LA SÉANCE &amp; MON STREAK</span>
                      </button>
                    </div>
                  )}
                </div>
              )}
            </section>

            {/* Right 4 Columns: Streak Leaderboard */}
            <aside className="space-y-4 lg:col-span-4">
              <div
                className="border border-border bg-card"
                style={{ borderTop: "3px solid #D99B26" }}
              >
                <div className="flex items-center justify-between border-b border-border bg-paper px-4 py-3">
                  <div className="flex items-center gap-2">
                    <Trophy className="h-4 w-4 text-amber" />
                    <span className="font-mono text-xs font-bold uppercase tracking-wider text-ink">
                      CLASSEMENT DE STREAK
                    </span>
                  </div>
                  <span className="font-mono text-[10px] uppercase tracking-wider text-stone">
                    PROMO
                  </span>
                </div>

                {leaderboard.length === 0 ? (
                  <div className="p-6 text-center font-mono text-xs uppercase tracking-wider text-stone">
                    AUCUN ÉTUDIANT N&apos;A ENCORE ACTIVÉ LES RÉVISIONS.
                  </div>
                ) : (
                  <div className="divide-y divide-border">
                    {leaderboard.map((entry, idx) => {
                      const isMe = entry.id === session?.user?.id;
                      return (
                        <div
                          key={entry.id}
                          className={`flex items-center justify-between gap-3 px-4 py-3 ${
                            isMe ? "bg-pinned" : "bg-card"
                          }`}
                        >
                          <div className="flex min-w-0 items-center gap-3">
                            <span
                              className={`flex h-7 w-7 shrink-0 items-center justify-center border font-mono text-xs font-bold ${
                                idx === 0
                                  ? "border-ink bg-ink text-card"
                                  : "border-border bg-paper text-ink"
                              }`}
                            >
                              {String(idx + 1).padStart(2, "0")}
                            </span>
                            <div className="min-w-0">
                              <p className="truncate text-sm font-bold text-ink">
                                {entry.name}
                                {isMe && (
                                  <span className="ml-1.5 font-mono text-[10px] uppercase text-badge-text">
                                    (VOUS)
                                  </span>
                                )}
                              </p>
                              <p className="font-mono text-[10px] uppercase tracking-wider text-stone">
                                RECORD : {entry.bestStreak}J ·{" "}
                                {entry.totalRevisionPoints} PTS
                              </p>
                            </div>
                          </div>

                          <div className="shrink-0 text-right">
                            <span className="inline-flex items-center gap-1 border border-border bg-paper px-2 py-0.5 font-mono text-xs font-bold text-ink">
                              <Flame className="h-3 w-3 text-amber" />
                              {entry.currentStreak}J
                            </span>
                            {entry.completedToday && (
                              <p className="mt-1 font-mono text-[9px] uppercase tracking-wider text-forest">
                                ✓ FAIT AUJOURD&apos;HUI
                              </p>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </aside>
          </div>
        )}

        {/* Flashcards SRS (SM-2) du jour */}
        {!loading &&
          data?.flashcardSrs &&
          data.flashcardSrs.dueDeck.length > 0 &&
          (() => {
            const deck = data.flashcardSrs.dueDeck;
            const currentSrsCard = deck[Math.min(srsIdx, deck.length - 1)];
            return (
              <section
                id="srs-flashcards"
                className="space-y-4 border-t border-border pt-6"
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="flex items-center gap-2 text-base font-bold uppercase tracking-tight text-ink">
                      <Layers className="h-4 w-4 text-badge-text" />
                      <span>
                        FLASHCARDS À RÉVISER AUJOURD&apos;HUI (SRS SM-2)
                      </span>
                    </h2>
                    <p className="font-mono text-[11px] uppercase tracking-wider text-stone">
                      [ {data.flashcardSrs.dueTodayCount} CARTE
                      {data.flashcardSrs.dueTodayCount > 1 ? "S" : ""} DUE
                      {data.flashcardSrs.dueTodayCount > 1 ? "S" : ""} ·{" "}
                      {data.flashcardSrs.masteredCount} MAÎTRISÉE
                      {data.flashcardSrs.masteredCount > 1 ? "S" : ""} · SWIPE OU
                      CLIC POUR RETOURNER ]
                    </p>
                  </div>
                  <span className="border border-badge-text/40 bg-badge-bg px-2.5 py-1 font-mono text-[10px] font-bold uppercase text-badge-text">
                    {Math.min(srsIdx, deck.length - 1) + 1} / {deck.length}
                  </span>
                </div>

                {currentSrsCard && (
                  <div
                    className="mx-auto max-w-2xl border border-ink bg-card p-5"
                    onTouchStart={(e) =>
                      setSrsTouchStartX(e.changedTouches[0]?.clientX ?? null)
                    }
                    onTouchEnd={(e) => {
                      if (srsTouchStartX === null) return;
                      const dx =
                        (e.changedTouches[0]?.clientX ?? srsTouchStartX) -
                        srsTouchStartX;
                      setSrsTouchStartX(null);
                      if (Math.abs(dx) > 55) {
                        setSrsFlipped(false);
                        setSrsIdx((i) =>
                          dx < 0
                            ? Math.min(deck.length - 1, i + 1)
                            : Math.max(0, i - 1)
                        );
                      }
                    }}
                  >
                    <div className="mb-3 flex flex-wrap items-center justify-between gap-2 font-mono text-[10px] uppercase tracking-wider text-stone">
                      <span className="bg-badge-bg px-2 py-0.5 font-bold text-badge-text">
                        {currentSrsCard.ueCode || "ARA"} · {currentSrsCard.tag}
                      </span>
                      <span>
                        {currentSrsCard.fileName} (P.{currentSrsCard.pageNumber}
                        )
                      </span>
                    </div>

                    <button
                      type="button"
                      onClick={() => setSrsFlipped((f) => !f)}
                      className={`flex min-h-[160px] w-full flex-col justify-center border border-border p-5 text-center transition-colors ${
                        srsFlipped ? "bg-pinned" : "bg-paper"
                      }`}
                    >
                      <p className="mb-2 font-mono text-[10px] uppercase tracking-wider text-stone">
                        {srsFlipped ? "VERSO · RÉPONSE" : "RECTO · QUESTION"}
                      </p>
                      {currentSrsCard.imageUrl && (
                        <div className="mb-3" onClick={(e) => e.stopPropagation()}>
                          <QuestionVisualFigure
                            imageUrl={currentSrsCard.imageUrl}
                            spoilerMasks={currentSrsCard.spoilerMasks}
                            revealSpoilers={srsFlipped}
                            compact
                          />
                        </div>
                      )}
                      <p className="text-sm font-bold leading-relaxed text-ink sm:text-base">
                        {srsFlipped
                          ? currentSrsCard.back
                          : currentSrsCard.front}
                      </p>
                    </button>

                    {srsFlipped ? (
                      <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
                        {(
                          [
                            {
                              r: "AGAIN",
                              lbl: "À REVOIR (<1J)",
                              cls: "border-carmine bg-carmine/10 text-carmine hover:bg-carmine hover:text-card",
                            },
                            {
                              r: "HARD",
                              lbl: "DIFFICILE (1J)",
                              cls: "border-amber bg-amber/15 text-ink hover:bg-amber hover:text-card",
                            },
                            {
                              r: "GOOD",
                              lbl: "BIEN (3J+)",
                              cls: "border-badge-text bg-badge-bg text-badge-text hover:bg-badge-text hover:text-card",
                            },
                            {
                              r: "EASY",
                              lbl: "FACILE · ACQUIS",
                              cls: "border-forest bg-forest/15 text-forest hover:bg-forest hover:text-card",
                            },
                          ] as const
                        ).map((btn) => (
                          <button
                            key={btn.r}
                            type="button"
                            disabled={srsBusy}
                            onClick={() => void handleRateSrsCard(btn.r)}
                            className={`min-h-[42px] border px-2.5 py-2 font-mono text-[10px] font-bold uppercase tracking-wider transition-colors disabled:opacity-50 ${btn.cls}`}
                          >
                            {btn.lbl}
                          </button>
                        ))}
                      </div>
                    ) : (
                      <div className="mt-4 flex justify-center">
                        <button
                          type="button"
                          onClick={() => setSrsFlipped(true)}
                          className="min-h-[40px] border border-ink bg-ink px-5 py-2 font-mono text-xs uppercase tracking-wider text-card hover:bg-ink/90"
                        >
                          AFFICHER LA RÉPONSE
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </section>
            );
          })()}

        {/* Carnet d'Erreurs & Répétition Espacée (SRS) */}
        {!loading &&
          errorBook &&
          (() => {
            const ueCodes = Array.from(
              new Set(activeErrorItems.map((i) => i.ueCode).filter(Boolean))
            ).sort();
            const filteredErrorItems =
              errorUeFilter === "ALL"
                ? activeErrorItems
                : activeErrorItems.filter((i) => i.ueCode === errorUeFilter);
            const catchupItems = filteredErrorItems
              .filter((i) => i.question.type !== "IMAGE_POINT")
              .slice(0, 15);
            const catchupScore = catchupResults
              ? catchupItems.filter((it) => catchupResults[it.id]).length
              : 0;

            return (
              <section
                id="carnet-erreurs"
                className="space-y-4 border-t border-border pt-6"
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="flex items-center gap-2 text-base font-bold uppercase tracking-tight text-ink">
                      <Brain className="h-4 w-4 text-carmine" />
                      <span>CARNET D&apos;ERREURS &amp; RÉPÉTITION ESPACÉE (SRS)</span>
                    </h2>
                    <p className="font-mono text-[11px] uppercase tracking-wider text-stone">
                      [ REPRISE AUTOMATIQUE DES NOTIONS RATÉES EN QUIZ, STUDIO OU PARTIEL BLANC ]
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 font-mono text-[10px] uppercase tracking-wider">
                    <span className="border border-carmine/40 bg-carmine/10 px-2.5 py-1 text-carmine">
                      {errorBook.dueCount} À REVOIR AUJOURD&apos;HUI
                    </span>
                    <span className="border border-border bg-card px-2.5 py-1 text-ink">
                      {errorBook.activeCount} ACTIVES · {errorBook.masteredCount}{" "}
                      MAÎTRISÉES
                    </span>
                    {catchupItems.length > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          setCatchupActive((a) => !a);
                          setCatchupAnswers({});
                          setCatchupResults(null);
                          setCatchupSubmitted(false);
                        }}
                        className="border border-ink bg-ink px-3 py-1 font-semibold text-card hover:bg-ink/90"
                      >
                        {catchupActive
                          ? "FERMER LE QUIZ DE RATTRAPAGE"
                          : `LANCER UN QUIZ DE RATTRAPAGE (${catchupItems.length})`}
                      </button>
                    )}
                  </div>
                </div>

                {ueCodes.length > 1 && (
                  <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px] uppercase tracking-wider">
                    <button
                      type="button"
                      onClick={() => setErrorUeFilter("ALL")}
                      className={`border px-2.5 py-1 ${
                        errorUeFilter === "ALL"
                          ? "border-ink bg-ink text-card"
                          : "border-border bg-card text-ink hover:border-ink"
                      }`}
                    >
                      TOUTES ({activeErrorItems.length})
                    </button>
                    {ueCodes.map((code) => (
                      <button
                        key={code}
                        type="button"
                        onClick={() => setErrorUeFilter(code)}
                        className={`border px-2.5 py-1 ${
                          errorUeFilter === code
                            ? "border-ink bg-ink text-card"
                            : "border-border bg-card text-ink hover:border-ink"
                        }`}
                      >
                        {code} (
                        {activeErrorItems.filter((i) => i.ueCode === code).length}
                        )
                      </button>
                    ))}
                  </div>
                )}

                {catchupActive && catchupItems.length > 0 && (
                  <div
                    className="space-y-4 border border-ink bg-card p-5"
                    style={{ borderTop: "3px solid #C83E4D" }}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
                      <span className="font-mono text-xs font-bold uppercase tracking-wider text-ink">
                        QUIZ DE RATTRAPAGE CIBLÉ ({catchupItems.length} QUESTIONS)
                      </span>
                      {catchupSubmitted && (
                        <span className="bg-badge-bg px-2.5 py-1 font-mono text-xs font-bold uppercase text-badge-text">
                          SCORE : {catchupScore} / {catchupItems.length} · BOÎTES SRS MISES À JOUR
                        </span>
                      )}
                    </div>

                    <div className="space-y-4">
                      {catchupItems.map((item, idx) => {
                        const q = item.question;
                        const ok = catchupResults
                          ? catchupResults[item.id]
                          : undefined;
                        return (
                          <div
                            key={`cu-${item.id}`}
                            className={`border p-4 ${
                              catchupSubmitted && ok === true
                                ? "border-forest bg-forest/5"
                                : catchupSubmitted && ok === false
                                ? "border-carmine bg-carmine/5"
                                : "border-border bg-paper"
                            }`}
                          >
                            <div className="mb-2 flex items-center justify-between gap-2 font-mono text-[10px] uppercase text-stone">
                              <span>
                                Q{idx + 1} · {item.ueCode} · {q.type}
                              </span>
                              <span>{item.chapterTitle}</span>
                            </div>
                            <p className="mb-3 text-sm font-semibold text-ink">
                              {q.prompt}
                            </p>

                            {q.type !== "IMAGE_OCCLUSION" &&
                              (q.imageUrl || q.imageDataUrl) && (
                                <QuestionVisualFigure
                                  imageUrl={q.imageUrl}
                                  imageDataUrl={q.imageDataUrl}
                                  caption={q.imageCaption}
                                  spoilerMasks={q.spoilerMasks}
                                  revealSpoilers={catchupSubmitted}
                                  compact
                                />
                              )}

                            {q.type === "IMAGE_OCCLUSION" && q.masks && (
                              <InteractiveOcclusionPlayer
                                questionId={`cu-${item.id}`}
                                imageUrl={q.imageUrl}
                                imageDataUrl={q.imageDataUrl}
                                masks={q.masks}
                                showWordBank={q.showWordBank !== false}
                                value={
                                  catchupAnswers[item.id] &&
                                  typeof catchupAnswers[item.id] === "object" &&
                                  !Array.isArray(catchupAnswers[item.id]) &&
                                  !(
                                    "matchedTarget" in
                                    (catchupAnswers[item.id] as object)
                                  )
                                    ? (catchupAnswers[item.id] as Record<
                                        string,
                                        string
                                      >)
                                    : {}
                                }
                                disabled={catchupSubmitted}
                                showCorrection={catchupSubmitted}
                                onChange={(nextMap) =>
                                  setCatchupAnswers((p) => ({
                                    ...p,
                                    [item.id]: nextMap,
                                  }))
                                }
                              />
                            )}

                            {(q.type === "QCU" || q.type === "QCM") &&
                              q.options && (
                                <div className="space-y-1.5">
                                  {q.options.map((opt, oIdx) => {
                                    const sel = Array.isArray(
                                      catchupAnswers[item.id]
                                    )
                                      ? (catchupAnswers[item.id] as number[])
                                      : [];
                                    const active = sel.includes(oIdx);
                                    const exp =
                                      q.correctIndices?.includes(oIdx) ?? false;
                                    return (
                                      <button
                                        key={oIdx}
                                        type="button"
                                        disabled={catchupSubmitted}
                                        onClick={() => {
                                          if (q.type === "QCU") {
                                            setCatchupAnswers((p) => ({
                                              ...p,
                                              [item.id]: [oIdx],
                                            }));
                                          } else {
                                            const next = active
                                              ? sel.filter((x) => x !== oIdx)
                                              : [...sel, oIdx];
                                            setCatchupAnswers((p) => ({
                                              ...p,
                                              [item.id]: next,
                                            }));
                                          }
                                        }}
                                        className={`flex w-full items-center gap-2 border px-3 py-2 text-left text-xs ${
                                          catchupSubmitted && exp
                                            ? "border-forest bg-forest/10 font-semibold text-ink"
                                            : catchupSubmitted && active && !exp
                                            ? "border-carmine bg-carmine/10 text-carmine"
                                            : active
                                            ? "border-ink bg-pinned font-semibold text-ink"
                                            : "border-border bg-card text-ink"
                                        }`}
                                      >
                                        <span className="font-mono font-bold">
                                          {String.fromCharCode(65 + oIdx)}.
                                        </span>
                                        <span>{opt}</span>
                                      </button>
                                    );
                                  })}
                                </div>
                              )}

                            {(q.type === "QROC" || q.type === "FILL_BLANK") && (
                              <input
                                type="text"
                                disabled={catchupSubmitted}
                                value={
                                  typeof catchupAnswers[item.id] === "string"
                                    ? (catchupAnswers[item.id] as string)
                                    : ""
                                }
                                onChange={(e) =>
                                  setCatchupAnswers((p) => ({
                                    ...p,
                                    [item.id]: e.target.value,
                                  }))
                                }
                                placeholder="Votre réponse..."
                                className="w-full border border-border bg-card px-3 py-2 text-xs text-ink"
                              />
                            )}

                            {q.type === "FLASHCARD" && (
                              <div className="space-y-2">
                                <p className="border border-border bg-card p-2 text-xs text-ink">
                                  Verso : {q.flashcardBack || q.explanation}
                                </p>
                                <div className="flex gap-2">
                                  <button
                                    type="button"
                                    disabled={catchupSubmitted}
                                    onClick={() =>
                                      setCatchupAnswers((p) => ({
                                        ...p,
                                        [item.id]: "KNOWN",
                                      }))
                                    }
                                    className={`flex-1 border px-3 py-1.5 font-mono text-[10px] uppercase ${
                                      catchupAnswers[item.id] === "KNOWN"
                                        ? "border-forest bg-forest text-card"
                                        : "border-border bg-card text-forest"
                                    }`}
                                  >
                                    JE SAVAIS
                                  </button>
                                  <button
                                    type="button"
                                    disabled={catchupSubmitted}
                                    onClick={() =>
                                      setCatchupAnswers((p) => ({
                                        ...p,
                                        [item.id]: "REVIEW",
                                      }))
                                    }
                                    className={`flex-1 border px-3 py-1.5 font-mono text-[10px] uppercase ${
                                      catchupAnswers[item.id] === "REVIEW"
                                        ? "border-carmine bg-carmine text-card"
                                        : "border-border bg-card text-carmine"
                                    }`}
                                  >
                                    À REVOIR
                                  </button>
                                </div>
                              </div>
                            )}

                            {catchupSubmitted && (
                              <p className="mt-2 border-t border-border pt-2 text-xs text-stone">
                                {q.explanation}
                              </p>
                            )}
                          </div>
                        );
                      })}
                    </div>

                    {!catchupSubmitted && (
                      <div className="flex justify-end">
                        <button
                          type="button"
                          disabled={catchupBusy}
                          onClick={() =>
                            void handleSubmitCatchupQuiz(catchupItems)
                          }
                          className="border border-ink bg-ink px-5 py-2.5 font-mono text-xs font-semibold uppercase tracking-wider text-card hover:bg-ink/90 disabled:opacity-50"
                        >
                          {catchupBusy
                            ? "CORRECTION..."
                            : "CORRIGER & METTRE À JOUR MON SRS"}
                        </button>
                      </div>
                    )}
                  </div>
                )}

            {filteredErrorItems.length === 0 ? (
              <div className="border border-border bg-card p-6 text-center font-mono text-xs uppercase tracking-wider text-stone">
                CARNET D&apos;ERREURS VIERGE — TOUTES VOS QUESTIONS RATÉES ONT
                ÉTÉ MAÎTRISÉES OU AUCUNE ERREUR ENREGISTRÉE.
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
                {/* Weak Chapters Ranking */}
                <div className="border border-border bg-card lg:col-span-4">
                  <div className="border-b border-border bg-paper px-4 py-2.5 font-mono text-xs font-semibold uppercase tracking-wider text-ink">
                    CHAPITRES PRIORITAIRES ({errorBook.weakChapters.length})
                  </div>
                  <div className="divide-y divide-border">
                    {errorBook.weakChapters.map((wc) => (
                      <div key={`${wc.ueCode}-${wc.chapterTitle}`} className="p-3.5">
                        <div className="flex items-center justify-between gap-2 font-mono text-[10px] uppercase tracking-wider">
                          <span className="bg-badge-bg px-1.5 py-0.5 font-bold text-badge-text">
                            {wc.ueCode}
                          </span>
                          <span className="text-carmine">
                            {wc.errorCount} ERREUR{wc.errorCount > 1 ? "S" : ""}
                          </span>
                        </div>
                        <p className="mt-1.5 text-xs font-semibold text-ink">
                          {wc.chapterTitle}
                        </p>
                        <p className="mt-0.5 font-mono text-[10px] uppercase text-stone">
                          {wc.activeItems} NOTION{wc.activeItems > 1 ? "S" : ""} EN
                          COURS DE RÉTENTION
                        </p>
                      </div>
                    ))}
                  </div>
                </div>

                {/* SRS Error Cards */}
                <div className="space-y-3 lg:col-span-8">
                  {filteredErrorItems.slice(0, 6).map((item) => {
                    const q = item.question;
                    const revealed = Boolean(revealedErrorIds[item.id]);
                    const isDue = item.nextReviewDate <= (data?.todayKey || "");

                    return (
                      <article
                        key={item.id}
                        className="border border-border bg-card p-4"
                        style={{
                          borderLeft: `3px solid ${
                            isDue ? "#C83E4D" : "#D99B26"
                          }`,
                        }}
                      >
                        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px] uppercase tracking-wider">
                            <span className="bg-badge-bg px-2 py-0.5 font-bold text-badge-text">
                              {item.ueCode}
                            </span>
                            <span className="border border-border bg-paper px-2 py-0.5 text-ink">
                              BOÎTE SRS {item.srsBox}/5
                            </span>
                            <span className="border border-carmine/30 bg-carmine/10 px-2 py-0.5 text-carmine">
                              RATÉE {item.wrongCount}×
                            </span>
                          </div>
                          <span className="font-mono text-[10px] uppercase tracking-wider text-stone">
                            PROCHAINE RÉVISION : {item.nextReviewDate}
                          </span>
                        </div>

                        <p className="text-sm font-semibold text-ink">
                          {q.prompt}
                        </p>
                        {(q.imageUrl || q.imageDataUrl) && (
                          <div className="mt-2">
                            <QuestionVisualFigure
                              imageUrl={q.imageUrl}
                              imageDataUrl={q.imageDataUrl}
                              caption={q.imageCaption}
                              spoilerMasks={q.spoilerMasks}
                              revealSpoilers={revealed}
                              compact
                            />
                          </div>
                        )}
                        {q.sentenceWithBlank && (
                          <p className="mt-1.5 border border-border bg-paper px-3 py-2 text-xs text-ink">
                            {q.sentenceWithBlank}
                          </p>
                        )}

                        {!revealed ? (
                          <button
                            type="button"
                            onClick={() =>
                              setRevealedErrorIds((p) => ({
                                ...p,
                                [item.id]: true,
                              }))
                            }
                            className="mt-3 inline-flex items-center gap-1.5 border border-ink bg-paper px-3 py-1.5 font-mono text-[10px] uppercase tracking-wider text-ink hover:bg-pinned"
                          >
                            <RotateCcw className="h-3 w-3" />
                            <span>AFFICHER LA RÉPONSE &amp; ÉVALUER (SRS)</span>
                          </button>
                        ) : (
                          <div className="mt-3 space-y-3 border-t border-border pt-3">
                            <div className="border border-forest/40 bg-forest/10 p-3 text-xs text-ink">
                              {q.options && q.correctIndices && (
                                <p className="font-semibold">
                                  Réponse(s) attendue(s) :{" "}
                                  {q.correctIndices
                                    .map((i) => q.options?.[i])
                                    .filter(Boolean)
                                    .join(" · ")}
                                </p>
                              )}
                              {q.correctAnswer && (
                                <p className="font-semibold">
                                  {q.type === "QROC"
                                    ? "Réponse attendue : "
                                    : "Mot-clé attendu : "}
                                  {q.correctAnswer}
                                </p>
                              )}
                              {q.flashcardBack && (
                                <p className="font-semibold">
                                  Verso : {q.flashcardBack}
                                </p>
                              )}
                              <p className="mt-1 text-stone">{q.explanation}</p>
                            </div>

                            <div className="flex flex-wrap items-center gap-1.5">
                              {(
                                [
                                  {
                                    rating: "AGAIN",
                                    label: "À REVOIR (<1M)",
                                    cls: "border-carmine bg-carmine/10 text-carmine hover:bg-carmine hover:text-card",
                                  },
                                  {
                                    rating: "HARD",
                                    label: "DIFFICILE (1J)",
                                    cls: "border-amber bg-amber/15 text-ink hover:bg-amber hover:text-card",
                                  },
                                  {
                                    rating: "GOOD",
                                    label: "BIEN (3J)",
                                    cls: "border-badge-text bg-badge-bg text-badge-text hover:bg-badge-text hover:text-card",
                                  },
                                  {
                                    rating: "EASY",
                                    label: "FACILE · MAÎTRISÉ (7J)",
                                    cls: "border-forest bg-forest/15 text-forest hover:bg-forest hover:text-card",
                                  },
                                ] as const
                              ).map((btn) => (
                                <button
                                  key={btn.rating}
                                  type="button"
                                  disabled={busy}
                                  onClick={() => {
                                    setRevealedErrorIds((p) => ({
                                      ...p,
                                      [item.id]: false,
                                    }));
                                    void postAction({
                                      action: "REVIEW_ERROR",
                                      errorItemId: item.id,
                                      rating: btn.rating,
                                    });
                                  }}
                                  className={`border px-2.5 py-1.5 font-mono text-[10px] font-semibold uppercase tracking-wider transition-colors ${btn.cls}`}
                                >
                                  {btn.label}
                                </button>
                              ))}
                            </div>
                          </div>
                        )}
                      </article>
                    );
                  })}
                </div>
              </div>
            )}
              </section>
            );
          })()}

        {/* Community Custom Quizzes & Image Occlusion Editor */}
        <section className="border-t border-border pt-6">
          <CommunityQuizSection />
        </section>
          </>
        )}
      </div>
    </AppShell>
  );
}
