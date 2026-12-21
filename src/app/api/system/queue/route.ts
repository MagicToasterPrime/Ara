import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import {
  getGeminiFreeStatus,
  isGeminiFreeEnabled,
} from "@/lib/gemini-free";
import { checkOllamaHealth } from "@/lib/ollama";
import { prisma } from "@/lib/prisma";
import {
  getSharedDailyQuizMetaForToday,
  runScheduled6AmDailyQuizGeneration,
} from "@/lib/revisions";
import {
  ensureStudioSchema,
  getBackgroundQueueSnapshot,
  invalidateStudioArtifactCache,
  requestStopBackgroundQueue,
  requestStopContinuous24hIfOutsideOffPeak,
  runNightlyOffPeakStudyGeneration,
} from "@/lib/studio";
import { clearSystemErrors } from "@/lib/system-logger";
import {
  getSystemSettings,
  normalizeInviteCode,
  updateSystemSettings,
  type GeminiFallbackMode,
  type SiteAnnouncementType,
} from "@/lib/system-settings";

async function buildAdminQueueResponse(notice?: string) {
  const [queue, dailyQuiz] = await Promise.all([
    getBackgroundQueueSnapshot(),
    getSharedDailyQuizMetaForToday(),
  ]);
  return {
    queue,
    settings: queue.settings,
    dailyQuiz,
    gemini: getGeminiFreeStatus(),
    ...(notice ? { notice } : {}),
  };
}

export async function GET() {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Non authentifié" }, { status: 401 });
  }
  if (user.globalRole !== "YEAR_ADMIN") {
    return NextResponse.json(
      { error: "Réservé au Responsable d'Année" },
      { status: 403 }
    );
  }

  return NextResponse.json(await buildAdminQueueResponse());
}

export async function POST(req: Request) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Non authentifié" }, { status: 401 });
  }
  if (user.globalRole !== "YEAR_ADMIN") {
    return NextResponse.json(
      { error: "Réservé au Responsable d'Année" },
      { status: 403 }
    );
  }

  try {
    const body = (await req.json()) as {
      action?:
        | "START_ALL"
        | "START_INDEXING"
        | "START_AI"
        | "STOP"
        | "TOGGLE_24H"
        | "TOGGLE_DAILY_QUIZ"
        | "REGENERATE_DAILY_QUIZ"
        | "TOGGLE_USER_AI"
        | "UPDATE_ANNOUNCEMENT"
        | "UPDATE_INVITE_CODE"
        | "UPDATE_GEMINI_FALLBACK"
        | "REGENERATE_DOCUMENT_AI"
        | "CLEAR_ERROR_LOGS";
      enabled?: boolean;
      mode?: GeminiFallbackMode;
      announcementType?: SiteAnnouncementType;
      announcementMessage?: string;
      inviteCode?: string;
      chapterId?: string;
      documentId?: string;
    };
    const action = body.action;
    const chapterId = body.chapterId?.trim() || undefined;
    const documentId = body.documentId?.trim() || undefined;

    if (action === "UPDATE_GEMINI_FALLBACK") {
      const validMode: GeminiFallbackMode | undefined =
        body.mode === "FALLBACK_ONLY" ||
        body.mode === "PARALLEL_BOOST" ||
        body.mode === "GEMINI_PRIMARY"
          ? body.mode
          : undefined;
      const updated = await updateSystemSettings({
        ...(typeof body.enabled === "boolean"
          ? { geminiFallbackEnabled: body.enabled }
          : {}),
        ...(validMode ? { geminiFallbackMode: validMode } : {}),
      });
      const modeLabel =
        updated.geminiFallbackMode === "GEMINI_PRIMARY"
          ? "Gemini prioritaire"
          : updated.geminiFallbackMode === "PARALLEL_BOOST"
          ? "Boost parallèle (Ollama + Gemini)"
          : "Fallback auto";
      const notice = updated.geminiFallbackEnabled
        ? `Fallback Gemini gratuit activé (${modeLabel}).`
        : "Fallback Gemini gratuit désactivé.";
      return NextResponse.json(await buildAdminQueueResponse(notice));
    }

    if (action === "TOGGLE_24H") {
      const enabled = Boolean(body.enabled);
      const updated = await updateSystemSettings({ continuousGeneration24h: enabled });

      let notice: string | undefined;
      if (enabled) {
        const health = await checkOllamaHealth();
        const geminiReady = isGeminiFreeEnabled(updated);
        if (health.online || geminiReady) {
          void runNightlyOffPeakStudyGeneration({
            mode: "CONTINUOUS_24H",
          });
          await new Promise((resolve) => setTimeout(resolve, 80));
          notice = health.online
            ? "Mode génération continue 24h/24 activé. La file d'indexation et de contenus IA tourne en continu."
            : "Mode 24h/24 activé via fallback Gemini gratuit (Ollama hors-ligne).";
        } else {
          notice = `Mode 24h/24 enregistré, mais Ollama est hors-ligne (${health.host.replace(/^https?:\/\//, "")}) et Gemini non configuré.`;
        }
      } else {
        requestStopContinuous24hIfOutsideOffPeak();
        notice =
          "Mode 24h/24 désactivé. Retour automatique à la fenêtre heures creuses (00h00–07h00).";
      }

      return NextResponse.json(await buildAdminQueueResponse(notice));
    }

    if (action === "TOGGLE_DAILY_QUIZ") {
      const enabled = Boolean(body.enabled);
      await updateSystemSettings({ dailyQuizEnabled: enabled });

      const notice = enabled
        ? "Quiz journalier activé pour toute la promotion (génération automatique à 06h00 et au premier accès)."
        : "Quiz journalier désactivé : la génération automatique de 06h00 est mise en pause et la bannière est masquée sur l'accueil.";

      return NextResponse.json(await buildAdminQueueResponse(notice));
    }

    if (action === "TOGGLE_USER_AI") {
      const enabled = Boolean(body.enabled);
      await updateSystemSettings({ userAiAndSpixEnabled: enabled });

      const notice = enabled
        ? "Génération IA par les utilisateurs et assistant Spix activés."
        : "Génération IA par les utilisateurs et assistant Spix désactivés : les fiches, flashcards et quiz déjà générés restent consultables.";

      return NextResponse.json(await buildAdminQueueResponse(notice));
    }

    if (action === "UPDATE_ANNOUNCEMENT") {
      const enabled = Boolean(body.enabled);
      const validType: SiteAnnouncementType | undefined =
        body.announcementType === "IMPORTANT" ||
        body.announcementType === "INFO" ||
        body.announcementType === "PREVENTION"
          ? body.announcementType
          : undefined;
      const trimmedMsg =
        typeof body.announcementMessage === "string"
          ? body.announcementMessage.trim()
          : undefined;

      const currentSettings = await getSystemSettings();
      const effectiveMsg =
        trimmedMsg !== undefined
          ? trimmedMsg
          : currentSettings.announcementMessage.trim();

      if (enabled && !effectiveMsg) {
        return NextResponse.json(
          {
            error: "ANNOUNCEMENT_EMPTY",
            message:
              "Saisissez un message d'annonce avant de publier la bannière.",
          },
          { status: 400 }
        );
      }

      const updated = await updateSystemSettings({
        announcementEnabled: enabled,
        ...(validType ? { announcementType: validType } : {}),
        ...(trimmedMsg !== undefined
          ? { announcementMessage: trimmedMsg }
          : {}),
      });

      const typeLabel =
        updated.announcementType === "IMPORTANT"
          ? "Important (Rouge)"
          : updated.announcementType === "PREVENTION"
          ? "Prévention (Orange)"
          : "Information (Bleu)";

      const notice = enabled
        ? `Annonce [${typeLabel}] publiée en bannière sur tout le site.`
        : "Bannière d'annonce globale désactivée sur le site.";

      return NextResponse.json(await buildAdminQueueResponse(notice));
    }

    if (action === "UPDATE_INVITE_CODE") {
      const enabled = Boolean(body.enabled);
      const normalizedCode =
        typeof body.inviteCode === "string"
          ? normalizeInviteCode(body.inviteCode)
          : undefined;

      const currentSettings = await getSystemSettings();
      const effectiveCode =
        normalizedCode !== undefined
          ? normalizedCode
          : currentSettings.inviteCode;

      if (enabled && !effectiveCode) {
        return NextResponse.json(
          {
            error:
              "Veuillez saisir ou générer un code d'accès avant de l'activer.",
          },
          { status: 400 }
        );
      }

      const updated = await updateSystemSettings({
        inviteCodeEnabled: enabled,
        ...(normalizedCode !== undefined ? { inviteCode: normalizedCode } : {}),
      });

      const notice = updated.inviteCodeEnabled
        ? `Code d'accès direct activé (${updated.inviteCode}) — les nouveaux inscrits avec ce code sont validés immédiatement.`
        : "Code d'accès direct désactivé — validation manuelle requise pour les nouvelles inscriptions.";

      return NextResponse.json(await buildAdminQueueResponse(notice));
    }

    if (action === "REGENERATE_DAILY_QUIZ") {
      const settings = await getSystemSettings();
      if (!settings.dailyQuizEnabled) {
        return NextResponse.json(
          {
            error: "DAILY_QUIZ_DISABLED",
            message:
              "Activez d'abord le Quiz journalier avant de lancer sa génération.",
          },
          { status: 400 }
        );
      }

      const health = await checkOllamaHealth();
      const geminiReady = isGeminiFreeEnabled(settings);
      if (!health.online && !geminiReady) {
        return NextResponse.json(
          {
            error: "OLLAMA_OFFLINE",
            message: `Serveur Ollama hors-ligne (${health.host.replace(/^https?:\/\//, "")}) et fallback Gemini non configuré.`,
          },
          { status: 503 }
        );
      }

      void runScheduled6AmDailyQuizGeneration({ force: true }).catch((err) => {
        console.error("[Admin DailyQuiz Regen] Error:", err);
      });

      return NextResponse.json(
        await buildAdminQueueResponse(
          health.online
            ? "Génération d'un nouveau quiz journalier lancée en arrière-plan (20 questions · 5 chapitres aléatoires)."
            : "Génération du quiz journalier lancée via fallback Gemini gratuit (Ollama hors-ligne)."
        )
      );
    }

    if (action === "CLEAR_ERROR_LOGS") {
      await clearSystemErrors();
      return NextResponse.json(
        await buildAdminQueueResponse("Journal d'erreurs système vidé.")
      );
    }

    if (action === "REGENERATE_DOCUMENT_AI") {
      if (!documentId || typeof documentId !== "string") {
        return NextResponse.json(
          { error: "documentId manquant." },
          { status: 400 }
        );
      }

      const [health, settings] = await Promise.all([
        checkOllamaHealth(),
        getSystemSettings(),
      ]);
      const geminiReady = isGeminiFreeEnabled(settings);
      if (!health.online && !geminiReady) {
        return NextResponse.json(
          {
            error: "OLLAMA_OFFLINE",
            message: `Serveur Ollama hors-ligne (${health.host.replace(/^https?:\/\//, "")}) et fallback Gemini non configuré.`,
          },
          { status: 503 }
        );
      }

      await ensureStudioSchema();
      await prisma.studyArtifact.deleteMany({
        where: {
          documentId,
          isPublic: true,
          kind: { in: ["SUMMARY", "FLASHCARDS", "QUIZ"] },
        },
      });
      invalidateStudioArtifactCache();

      void runNightlyOffPeakStudyGeneration({
        force: true,
        mode: "ADMIN_MANUAL",
        scope: "AI_ONLY",
        documentId,
      });

      await new Promise((resolve) => setTimeout(resolve, 60));
      return NextResponse.json(
        await buildAdminQueueResponse(
          health.online
            ? "Régénération ciblée du document lancée en arrière-plan (Fiche, Flashcards, Quiz)."
            : "Régénération ciblée lancée via fallback Gemini gratuit (Ollama hors-ligne)."
        )
      );
    }

    if (action === "STOP") {
      requestStopBackgroundQueue();
      return NextResponse.json(await buildAdminQueueResponse());
    }

    if (
      action === "START_ALL" ||
      action === "START_INDEXING" ||
      action === "START_AI"
    ) {
      const [health, settings] = await Promise.all([
        checkOllamaHealth(),
        getSystemSettings(),
      ]);
      const geminiReady = isGeminiFreeEnabled(settings);
      const canUseGeminiForAction = action !== "START_INDEXING" && geminiReady;
      if (!health.online && !canUseGeminiForAction) {
        return NextResponse.json(
          {
            error: "OLLAMA_OFFLINE",
            message: `Serveur Ollama hors-ligne (${health.host.replace(/^https?:\/\//, "")}).${
              action === "START_INDEXING"
                ? " Ollama est requis pour les embeddings pgvector."
                : " Configurez GEMINI_API_KEY pour le fallback gratuit."
            }`,
          },
          { status: 503 }
        );
      }

      const scope =
        action === "START_INDEXING"
          ? "INDEXING_ONLY"
          : action === "START_AI"
          ? "AI_ONLY"
          : "ALL";

      void runNightlyOffPeakStudyGeneration({
        force: true,
        mode: "ADMIN_MANUAL",
        scope,
        chapterId,
        documentId,
      });

      // Short yield so the worker sets isRunning=true before returning the snapshot
      await new Promise((resolve) => setTimeout(resolve, 60));
      const notice = !health.online
        ? "File IA lancée via fallback Gemini gratuit (Ollama hors-ligne)."
        : undefined;
      return NextResponse.json(await buildAdminQueueResponse(notice));
    }

    return NextResponse.json({ error: "Action inconnue." }, { status: 400 });
  } catch (error) {
    console.error("[System Queue POST] Error:", error);
    return NextResponse.json(
      { error: "Erreur lors du pilotage de la file d'attente." },
      { status: 500 }
    );
  }
}
