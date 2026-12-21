import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import { getAzureFoundryConfig } from "@/lib/azure-foundry";
import {
  getNightBatchDashboardState,
  resumeNightBatchRun,
  runLocalPdfAudit,
  startAzureNightRun,
  tickActiveAzureBatchRuns,
  type NightAuditScope,
} from "@/lib/azure-night-pipeline";
import { prisma } from "@/lib/prisma";
import {
  updateSystemSettings,
  type NightGenAzureMode,
  type NightGenProvider,
} from "@/lib/system-settings";

export const dynamic = "force-dynamic";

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

  try {
    const state = await getNightBatchDashboardState();
    return NextResponse.json(state);
  } catch (err) {
    console.error("[NightBatch GET] Error:", err);
    return NextResponse.json(
      { error: "Erreur lors du chargement du module Génération de Nuit." },
      { status: 500 }
    );
  }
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
        | "UPDATE_SETTINGS"
        | "AUDIT"
        | "START_RUN"
        | "POLL_BATCH_NOW"
        | "RESUME_RUN"
        | "CANCEL_RUN";
      nightGenEnabled?: boolean;
      nightGenProvider?: NightGenProvider;
      nightGenAzureMode?: NightGenAzureMode;
      azureStandardInputPer1M?: number;
      azureStandardCachedPer1M?: number;
      azureStandardOutputPer1M?: number;
      azureBatchInputPer1M?: number;
      azureBatchCachedPer1M?: number;
      azureBatchOutputPer1M?: number;
      scope?: NightAuditScope;
      ueId?: string;
      documentIds?: string[];
      mode?: "STANDARD" | "BATCH";
      forceReprocess?: boolean;
      runId?: string;
    };

    if (body.action === "UPDATE_SETTINGS") {
      if (body.nightGenEnabled === true && !getAzureFoundryConfig().envGuardEnabled) {
        return NextResponse.json(
          {
            error:
              "Activation refusée : ENABLE_NIGHT_GENERATION=\"true\" doit être défini dans .env côté serveur.",
          },
          { status: 403 }
        );
      }
      await updateSystemSettings({
        ...(typeof body.nightGenEnabled === "boolean"
          ? { nightGenEnabled: body.nightGenEnabled }
          : {}),
        ...(body.nightGenProvider ? { nightGenProvider: body.nightGenProvider } : {}),
        ...(body.nightGenAzureMode ? { nightGenAzureMode: body.nightGenAzureMode } : {}),
        ...(typeof body.azureStandardInputPer1M === "number"
          ? { azureStandardInputPer1M: body.azureStandardInputPer1M }
          : {}),
        ...(typeof body.azureStandardCachedPer1M === "number"
          ? { azureStandardCachedPer1M: body.azureStandardCachedPer1M }
          : {}),
        ...(typeof body.azureStandardOutputPer1M === "number"
          ? { azureStandardOutputPer1M: body.azureStandardOutputPer1M }
          : {}),
        ...(typeof body.azureBatchInputPer1M === "number"
          ? { azureBatchInputPer1M: body.azureBatchInputPer1M }
          : {}),
        ...(typeof body.azureBatchCachedPer1M === "number"
          ? { azureBatchCachedPer1M: body.azureBatchCachedPer1M }
          : {}),
        ...(typeof body.azureBatchOutputPer1M === "number"
          ? { azureBatchOutputPer1M: body.azureBatchOutputPer1M }
          : {}),
      });

      const state = await getNightBatchDashboardState();
      return NextResponse.json({
        state,
        notice: "Paramètres Génération de Nuit mis à jour.",
      });
    }

    if (body.action === "AUDIT") {
      const scope: NightAuditScope = body.scope || "SAMPLE_DOCS";
      const audit = await runLocalPdfAudit({
        scope,
        ueId: body.ueId?.trim() || undefined,
        documentIds: Array.isArray(body.documentIds)
          ? body.documentIds
          : undefined,
        forceReprocess: Boolean(body.forceReprocess),
      });
      return NextResponse.json({ audit });
    }

    if (body.action === "START_RUN") {
      const scope: NightAuditScope = body.scope || "SAMPLE_DOCS";
      const mode = body.mode === "BATCH" ? "BATCH" : "STANDARD";
      const res = await startAzureNightRun({
        mode,
        scope,
        ueId: body.ueId?.trim() || undefined,
        documentIds: Array.isArray(body.documentIds)
          ? body.documentIds
          : undefined,
        forceReprocess: Boolean(body.forceReprocess),
      });
      const state = await getNightBatchDashboardState();
      return NextResponse.json({
        state,
        notice: res.message,
        runId: res.runId,
      });
    }

    if (body.action === "POLL_BATCH_NOW") {
      const progressed = await tickActiveAzureBatchRuns();
      const state = await getNightBatchDashboardState();
      return NextResponse.json({
        state,
        notice:
          progressed > 0
            ? `${progressed} lot(s) Batch avancé(s).`
            : "Lots Batch vérifiés auprès d'Azure.",
      });
    }

    if (body.action === "RESUME_RUN" && body.runId) {
      const msg = await resumeNightBatchRun(body.runId);
      const state = await getNightBatchDashboardState();
      return NextResponse.json({ state, notice: msg });
    }

    if (body.action === "CANCEL_RUN" && body.runId) {
      await prisma.$executeRaw`
        UPDATE "NightBatchRun"
        SET "status" = 'CANCELLED', "completedAt" = CURRENT_TIMESTAMP
        WHERE "id" = ${body.runId}
      `;
      const state = await getNightBatchDashboardState();
      return NextResponse.json({
        state,
        notice: "Lot annulé (reprise possible à tout moment).",
      });
    }

    return NextResponse.json({ error: "Action invalide." }, { status: 400 });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Erreur interne";
    return NextResponse.json({ error: msg }, { status: 400 });
  }
}
