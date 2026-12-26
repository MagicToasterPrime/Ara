import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import {
  getGeminiFreeStatus,
  isGeminiFreeEnabled,
  isGeminiOnlyMode,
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
  clearAdminGeminiKeys,
  getSystemSettings,
  hydrateAdminGeminiKeys,
  normalizeInviteCode,
  saveAdminGeminiKeys,
  updateSystemSettings,
  type GeminiFallbackMode,
  type SiteAnnouncementType,
} from "@/lib/system-settings";

async function buildAdminQueueResponse(notice?: string) {
  await hydrateAdminGeminiKeys();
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
      byokEnabled?: boolean;
      adminGeminiKeys?: string;
      clearAdminGeminiKeys?: boolean;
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
      await hydrateAdminGeminiKeys();
      const validMode: GeminiFallbackMode | undefined =
        body.mode === "FALLBACK_ONLY" ||
        body.mode === "PARALLEL_BOOST" ||
        body.mode === "GEMINI_PRIMARY" ||
        body.mode === "GEMINI_ONLY"
          ? body.mode
          : undefined;

      const notices: string[] = [];

      if (body.clearAdminGeminiKeys) {
        await clearAdminGeminiKeys();
        notices.push("Clés Gemini DB supprimées.");
      } else if (typeof body.adminGeminiKeys === "string" && body.adminGeminiKeys.trim()) {
        const parsedKeys = body.adminGeminiKeys
          .split(/[\s,;]+/)
          .map((k) => k.trim())
          .filter((k) => k.length >= 10);
        if (parsedKeys.length === 0) {
          return NextResponse.json(
            { error: "Aucune clé API valide détectée (10 caractères min.)." },
            { status: 400 }
          );
        }
        const saved = await saveAdminGeminiKeys(parsedKeys);
        notices.push(`${saved.length} clé(s) Gemini enregistrée(s) et chiffrée(s) en base.`);
      }

      const updated = await updateSystemSettings({
        ...(typeof body.enabled === "boolean"
          ? { geminiFallbackEnabled: body.enabled }
          : {}),
        ...(validMode ? { geminiFallbackMode: validMode } : {}),
        ...(typeof body.byokEnabled === "boolean"
          ? { geminiByokEnabled: body.byokEnabled }
          : {}),
      });

      const modeLabel =
        updated.geminiFallbackMode === "GEMINI_ONLY"
          ? "Gemini Only (zéro Ollama)"
          : updated.geminiFallbackMode === "GEMINI_PRIMARY"
          ? "Gemini prioritaire"
          : updated.geminiFallbackMode === "PARALLEL_BOOST"
          ? "Boost parallèle (Ollama + Gemini)"
          : "Fallback auto";

      if (typeof body.byokEnabled === "boolean") {
        notices.push(
          updated.geminiByokEnabled
            ? "Mode BYOK (étudiants) activé."
            : "Mode BYOK (étudiants) désactivé."
        );
      }
      if (typeof body.enabled === "boolean" || validMode) {
        notices.push(
          updated.geminiFallbackEnabled
            ? `Moteur Gemini actif (${modeLabel}).`
            : "Moteur Gemini désactivé."
        );
      }

      return NextResponse.json(
        await buildAdminQueueResponse(notices.join(" ") || "Configuration Gemini mise à jour.")
      );
    }

    if (action === "TOGGLE_24H") {
      const enabled = Boolean(body.enabled);
      await hydrateAdminGeminiKeys();
      const updated = await updateSystemSettings({ continuousGeneration24h: enabled });

      let notice: string | undefined;
      if (enabled) {
        const geminiOnly = isGeminiOnlyMode(updated);
        const geminiReady = isGeminiFreeEnabled(updated);
        const health = geminiOnly ? { online: false, host: "gemini-only" } : await checkOllamaHealth();
        if (geminiOnly ? geminiReady : health.online || geminiReady) {
          void runNightlyOffPeakStudyGeneration({
            mode: "CONTINUOUS_24H",
          });
          await new Promise((resolve) => setTimeout(resolve, 80));
          notice = geminiOnly
            ? "Mode 24h/24 activé en mode Gemini Only (zéro Ollama)."
            : health.online
            ? "Mode génération continue 24h/24 activé. La file d'indexation et de contenus IA tourne en continu."
            : "Mode 24h/24 activé via fallback Gemini gratuit (Ollama hors-ligne).";
        } else {
          notice = geminiOnly
            ? "Mode 24h/24 enregistré, mais aucune clé API Gemini n'est configurée."
            : `Mode 24h/24 enregistré, mais Ollama est hors-ligne (${health.host.replace(/^https?:\/\//, "")}) et Gemini non configuré.`;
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

      await hydrateAdminGeminiKeys();
      const geminiOnly = isGeminiOnlyMode(settings);
      const geminiReady = isGeminiFreeEnabled(settings);
      const health = geminiOnly
        ? { online: false, host: "gemini-only" }
        : await checkOllamaHealth();
      if (!health.online && !geminiReady) {
        return NextResponse.json(
          {
            error: "OLLAMA_OFFLINE",
            message: geminiOnly
              ? "Mode Gemini Only actif mais aucune clé API Gemini n'est configurée."
              : `Serveur Ollama hors-ligne (${health.host.replace(/^https?:\/\//, "")}) et fallback Gemini non configuré.`,
          },
          { status: 503 }
        );
      }

      void runScheduled6AmDailyQuizGeneration({ force: true }).catch((err) => {
        console.error("[Admin DailyQuiz Regen] Error:", err);
      });

      return NextResponse.json(
        await buildAdminQueueResponse(
          geminiOnly
            ? "Génération du quiz journalier lancée via Gemini Only."
            : health.online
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

      await hydrateAdminGeminiKeys();
      const [health, settings] = await Promise.all([
        checkOllamaHealth(),
        getSystemSettings(),
      ]);
      const geminiOnly = isGeminiOnlyMode(settings);
      const geminiReady = isGeminiFreeEnabled(settings);
      if (geminiOnly && !geminiReady) {
        return NextResponse.json(
          {
            error: "GEMINI_NOT_CONFIGURED",
            message: "Mode Gemini Only actif mais aucune clé API Gemini n'est configurée.",
          },
          { status: 503 }
        );
      }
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
          geminiOnly
            ? "Régénération ciblée lancée via Gemini Only."
            : health.online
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
      await hydrateAdminGeminiKeys();
      const [health, settings] = await Promise.all([
        checkOllamaHealth(),
        getSystemSettings(),
      ]);
      const geminiOnly = isGeminiOnlyMode(settings);
      const geminiReady = isGeminiFreeEnabled(settings);
      const canUseGeminiForAction = action !== "START_INDEXING" && geminiReady;
      if (action === "START_INDEXING" && !health.online) {
        return NextResponse.json(
          {
            error: "OLLAMA_OFFLINE",
            message: `Serveur Ollama hors-ligne (${health.host.replace(/^https?:\/\//, "")}). Ollama est requis pour les embeddings pgvector.`,
          },
          { status: 503 }
        );
      }
      if (!health.online && !canUseGeminiForAction) {
        return NextResponse.json(
          {
            error: "OLLAMA_OFFLINE",
            message: geminiOnly
              ? "Mode Gemini Only actif mais aucune clé API Gemini n'est configurée."
              : `Serveur Ollama hors-ligne (${health.host.replace(/^https?:\/\//, "")}). Configurez GEMINI_API_KEY pour le fallback gratuit.`,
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
      const notice = geminiOnly
        ? "File IA lancée via Gemini Only (zéro Ollama)."
        : !health.online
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
