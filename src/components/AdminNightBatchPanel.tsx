"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  Calculator,
  CheckCircle2,
  Cloud,
  DollarSign,
  ExternalLink,
  Loader2,
  Moon,
  Play,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  XCircle,
} from "lucide-react";

interface DashboardDoc {
  id: string;
  title: string;
  fileName: string;
  kind: string;
  pageCount: number;
  ueId: string;
  ueCode: string;
  ueTitle: string;
  lunaProcessed: boolean;
}

interface DashboardState {
  azureStatus: {
    envGuardEnabled: boolean;
    configured: boolean;
    endpointHost: string | null;
    deploymentStandard: string;
    deploymentBatch: string;
    apiVersion: string;
  };
  settings: {
    nightGenEnabled: boolean;
    nightGenProvider: "LOCAL_OLLAMA" | "AZURE_FOUNDRY";
    nightGenAzureMode: "STANDARD" | "BATCH";
    azureStandardInputPer1M: number;
    azureStandardCachedPer1M: number;
    azureStandardOutputPer1M: number;
    azureBatchInputPer1M: number;
    azureBatchCachedPer1M: number;
    azureBatchOutputPer1M: number;
  };
  totals: {
    actualCostUsd: number;
    promptTokens: number;
    completionTokens: number;
    completedDocsCount: number;
    occlusionSchemasCount: number;
  };
  documents: DashboardDoc[];
  runs: Array<{
    id: string;
    provider: string;
    scope: string;
    status: string;
    totalDocs: number;
    completedDocs: number;
    skippedDocs: number;
    failedDocs: number;
    promptTokens: number;
    cachedTokens: number;
    completionTokens: number;
    estimatedCostUsd: number;
    actualCostUsd: number;
    azureBatches: Array<{
      phase: string;
      fileName: string;
      batchId: string;
      status: string;
      requestCount: number;
    }>;
    startedAt: string;
    completedAt: string | null;
  }>;
  latestJobs: Array<{
    id: string;
    documentId: string;
    documentTitle: string;
    stage: string;
    promptTokens: number;
    completionTokens: number;
    costUsd: number;
    lastError: string | null;
  }>;
}

interface AuditReport {
  scope: string;
  totalCandidateDocs: number;
  pendingDocs: number;
  skippedIdempotentDocs: number;
  totalPages: number;
  totalEstimatedWindows: number;
  totalEstimatedAssets: number;
  estPromptTokens: number;
  estCompletionTokens: number;
  estStandardCostUsd: number;
  estBatchCostUsd: number;
}

export function AdminNightBatchPanel() {
  const [state, setState] = useState<DashboardState | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [scope, setScope] = useState<
    "SAMPLE_DOCS" | "SINGLE_UE" | "ALL_UNPROCESSED"
  >("SAMPLE_DOCS");
  const [selectedDocIds, setSelectedDocIds] = useState<string[]>([]);
  const [selectedUeId, setSelectedUeId] = useState<string>("");
  const [docSearch, setDocSearch] = useState("");
  const [forceReprocess, setForceReprocess] = useState(false);
  const [audit, setAudit] = useState<AuditReport | null>(null);

  const loadState = useCallback(async () => {
    try {
      const res = await fetch("/api/admin/night-batch", { cache: "no-store" });
      if (!res.ok) return;
      const json = (await res.json()) as DashboardState;
      setState(json);
      if (!selectedUeId && json.documents.length > 0) {
        setSelectedUeId(json.documents[0].ueId);
      }
    } finally {
      setLoading(false);
    }
  }, [selectedUeId]);

  useEffect(() => {
    void loadState();
  }, [loadState]);

  const activeRun = state?.runs?.[0];
  const isRunMoving = Boolean(
    activeRun &&
      ["RUNNING", "BATCH_PASS1_SUBMITTED", "BATCH_PASS2_SUBMITTED", "CONSOLIDATING"].includes(
        activeRun.status
      )
  );

  useEffect(() => {
    if (!isRunMoving) return;
    const t = window.setInterval(() => {
      void loadState();
    }, 5000);
    return () => window.clearInterval(t);
  }, [isRunMoving, loadState]);

  const ueOptions = useMemo(() => {
    if (!state) return [];
    const map = new Map<string, { ueId: string; ueCode: string; ueTitle: string; count: number }>();
    for (const d of state.documents) {
      const ex = map.get(d.ueId);
      if (ex) ex.count += 1;
      else map.set(d.ueId, { ueId: d.ueId, ueCode: d.ueCode, ueTitle: d.ueTitle, count: 1 });
    }
    return Array.from(map.values()).sort((a, b) =>
      a.ueCode.localeCompare(b.ueCode)
    );
  }, [state]);

  const filteredDocs = useMemo(() => {
    if (!state) return [];
    const q = docSearch.trim().toLowerCase();
    if (!q) return state.documents.slice(0, 60);
    return state.documents
      .filter(
        (d) =>
          d.title.toLowerCase().includes(q) ||
          d.fileName.toLowerCase().includes(q) ||
          d.ueCode.toLowerCase().includes(q)
      )
      .slice(0, 60);
  }, [state, docSearch]);

  async function postAction(payload: Record<string, unknown>) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/admin/night-batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = (await res.json().catch(() => ({}))) as {
        error?: string;
        notice?: string;
        state?: DashboardState;
        audit?: AuditReport;
      };
      if (!res.ok) {
        setError(json.error || "Erreur opération Azure Batch");
        return;
      }
      if (json.state) setState(json.state);
      if (json.audit) setAudit(json.audit);
      if (json.notice) setNotice(json.notice);
    } finally {
      setBusy(false);
    }
  }

  if (loading || !state) {
    return (
      <div className="border border-border bg-card p-4 font-mono text-xs uppercase text-stone">
        Chargement du module Génération de Nuit / Azure AI Foundry...
      </div>
    );
  }

  const { azureStatus, settings, totals } = state;
  const canLaunchAzure =
    azureStatus.envGuardEnabled &&
    settings.nightGenEnabled &&
    azureStatus.configured;

  return (
    <div
      className="border border-ink bg-card p-5"
      style={{ borderTop: "3px solid #3D6B99" }}
    >
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-border pb-4">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <Moon className="h-4 w-4 text-ink" />
            <h3 className="font-mono text-xs font-bold uppercase tracking-wider text-ink">
              Génération de Nuit / Batch — Azure AI Foundry (gpt-6-luna)
            </h3>
            <span
              className={`border px-2 py-0.5 font-mono text-[10px] font-bold uppercase ${
                azureStatus.envGuardEnabled
                  ? "border-forest/50 bg-forest/10 text-forest"
                  : "border-carmine/50 bg-carmine/10 text-carmine"
              }`}
            >
              {azureStatus.envGuardEnabled
                ? "ENV ACTIF"
                : "VERROUILLÉ (ENABLE_NIGHT_GENERATION != true)"}
            </span>
            <span
              className={`border px-2 py-0.5 font-mono text-[10px] uppercase ${
                azureStatus.configured
                  ? "border-badge-text/40 bg-badge-bg text-badge-text"
                  : "border-border bg-paper text-stone"
              }`}
            >
              {azureStatus.configured
                ? `AZURE PRÊT (${azureStatus.endpointHost})`
                : "CLÉS AZURE NON CONFIGURÉES (.ENV)"}
            </span>
          </div>
          <p className="mt-1 font-mono text-[11px] text-stone">
            Short context 12 p. · Set-of-Mark pixel exact · Déploiements :{" "}
            {azureStatus.deploymentStandard} (Std) / {azureStatus.deploymentBatch} (Batch -50 %)
          </p>
        </div>

        <button
          type="button"
          disabled={busy || (!settings.nightGenEnabled && !azureStatus.envGuardEnabled)}
          onClick={() =>
            void postAction({
              action: "UPDATE_SETTINGS",
              nightGenEnabled: !settings.nightGenEnabled,
            })
          }
          className={`inline-flex items-center gap-1.5 border px-3.5 py-2 font-mono text-[11px] font-bold uppercase tracking-wider disabled:opacity-45 ${
            settings.nightGenEnabled
              ? "border-forest bg-forest/15 text-forest"
              : "border-ink bg-ink text-card"
          }`}
        >
          <ShieldCheck className="h-3.5 w-3.5" />
          <span>
            {settings.nightGenEnabled ? "ACCÈS NUIT : ON" : "ACCÈS NUIT : OFF"}
          </span>
        </button>
      </div>

      {error && (
        <div className="mt-3 flex items-center gap-2 border border-carmine/40 bg-carmine/10 px-3 py-2 font-mono text-xs text-carmine">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}
      {notice && (
        <div className="mt-3 flex items-center gap-2 border border-forest/40 bg-forest/10 px-3 py-2 font-mono text-xs text-forest">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          <span>{notice}</span>
        </div>
      )}

      {/* Cumulated Metrics */}
      <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div className="border border-border bg-paper p-3">
          <p className="font-mono text-[10px] uppercase text-stone">
            COURS TRAITÉS LUNA
          </p>
          <p className="mt-1 font-mono text-base font-bold text-ink">
            {totals.completedDocsCount} / {state.documents.length}
          </p>
        </div>
        <div className="border border-border bg-paper p-3">
          <p className="font-mono text-[10px] uppercase text-stone">
            SCHÉMAS SET-OF-MARK
          </p>
          <p className="mt-1 font-mono text-base font-bold text-ink">
            {totals.occlusionSchemasCount}
          </p>
        </div>
        <div className="border border-border bg-paper p-3">
          <p className="font-mono text-[10px] uppercase text-stone">
            TOKENS CUMULÉS
          </p>
          <p className="mt-1 font-mono text-sm font-bold text-ink">
            {totals.promptTokens.toLocaleString("fr-FR")} in ·{" "}
            {totals.completionTokens.toLocaleString("fr-FR")} out
          </p>
        </div>
        <div className="border border-border bg-paper p-3">
          <p className="font-mono text-[10px] uppercase text-stone">
            COÛT RÉEL CUMULÉ
          </p>
          <p className="mt-1 font-mono text-base font-bold text-forest">
            ${totals.actualCostUsd.toFixed(4)}
          </p>
        </div>
      </div>

      {/* Mode Selection + Pricing */}
      <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-12">
        <div className="space-y-3 border border-border bg-paper p-4 lg:col-span-5">
          <p className="font-mono text-[10px] font-bold uppercase tracking-wider text-ink">
            1. MOTEUR &amp; SOUS-MODE
          </p>
          <div className="grid grid-cols-1 gap-2">
            {[
              {
                label: "Local Ollama (existant, 0 $)",
                active: settings.nightGenProvider === "LOCAL_OLLAMA",
                onClick: () =>
                  postAction({
                    action: "UPDATE_SETTINGS",
                    nightGenProvider: "LOCAL_OLLAMA",
                  }),
              },
              {
                label: "Azure Foundry (gpt-6-luna) · Global Standard (tests / 2 PDF)",
                active:
                  settings.nightGenProvider === "AZURE_FOUNDRY" &&
                  settings.nightGenAzureMode === "STANDARD",
                onClick: () =>
                  postAction({
                    action: "UPDATE_SETTINGS",
                    nightGenProvider: "AZURE_FOUNDRY",
                    nightGenAzureMode: "STANDARD",
                  }),
              },
              {
                label: "Azure Foundry (gpt-6-luna) · Global Batch (-50 % · .jsonl)",
                active:
                  settings.nightGenProvider === "AZURE_FOUNDRY" &&
                  settings.nightGenAzureMode === "BATCH",
                onClick: () =>
                  postAction({
                    action: "UPDATE_SETTINGS",
                    nightGenProvider: "AZURE_FOUNDRY",
                    nightGenAzureMode: "BATCH",
                  }),
              },
            ].map((opt) => (
              <button
                key={opt.label}
                type="button"
                disabled={busy}
                onClick={() => void opt.onClick()}
                className={`border px-3 py-2 text-left font-mono text-[11px] transition-colors ${
                  opt.active
                    ? "border-ink bg-ink font-semibold text-card"
                    : "border-border bg-card text-ink hover:border-ink"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <div className="border-t border-border pt-2.5 font-mono text-[10px] text-stone">
            Tarifs gpt-6-luna Short Context ($ / 1M tokens) :
            <div className="mt-1 text-ink">
              Standard : ${settings.azureStandardInputPer1M} in · $
              {settings.azureStandardCachedPer1M} cache · $
              {settings.azureStandardOutputPer1M} out
            </div>
            <div className="text-forest">
              Batch (-50 %) : ${settings.azureBatchInputPer1M} in · $
              {settings.azureBatchCachedPer1M} cache · $
              {settings.azureBatchOutputPer1M} out
            </div>
          </div>
        </div>

        {/* Target Selector + Free Audit + Launch */}
        <div className="space-y-3 border border-border bg-paper p-4 lg:col-span-7">
          <p className="font-mono text-[10px] font-bold uppercase tracking-wider text-ink">
            2. CIBLAGE &amp; AUDIT GRATUIT AVANT ENVOI
          </p>

          <div className="flex flex-wrap gap-1.5">
            {(
              [
                { k: "SAMPLE_DOCS", label: "PDF témoins / Sélection" },
                { k: "SINGLE_UE", label: "1 UE complète" },
                { k: "ALL_UNPROCESSED", label: "Tous les cours non traités" },
              ] as const
            ).map((sc) => (
              <button
                key={sc.k}
                type="button"
                onClick={() => {
                  setScope(sc.k);
                  setAudit(null);
                }}
                className={`border px-3 py-1.5 font-mono text-[10px] uppercase ${
                  scope === sc.k
                    ? "border-ink bg-ink font-semibold text-card"
                    : "border-border bg-card text-ink hover:border-ink"
                }`}
              >
                {sc.label}
              </button>
            ))}
          </div>

          {scope === "SINGLE_UE" && (
            <select
              value={selectedUeId}
              onChange={(e) => setSelectedUeId(e.target.value)}
              className="w-full border border-border bg-card px-3 py-2 font-mono text-xs text-ink"
            >
              {ueOptions.map((u) => (
                <option key={u.ueId} value={u.ueId}>
                  {u.ueCode} — {u.ueTitle} ({u.count} cours)
                </option>
              ))}
            </select>
          )}

          {scope === "SAMPLE_DOCS" && (
            <div className="space-y-2 border border-border bg-card p-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="relative flex-1">
                  <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-stone" />
                  <input
                    type="text"
                    value={docSearch}
                    onChange={(e) => setDocSearch(e.target.value)}
                    placeholder="Rechercher 2 PDF témoins (poly dense + diapo schémas)..."
                    className="w-full border border-border bg-paper py-1 pl-7 pr-2 text-xs text-ink"
                  />
                </div>
                <span className="font-mono text-[10px] font-bold text-ink">
                  {selectedDocIds.length} sélectionné(s)
                </span>
              </div>

              <div className="max-h-40 divide-y divide-border overflow-y-auto border border-border">
                {filteredDocs.map((d) => {
                  const checked = selectedDocIds.includes(d.id);
                  return (
                    <label
                      key={d.id}
                      className={`flex cursor-pointer items-center justify-between gap-2 px-2.5 py-1.5 text-xs ${
                        checked ? "bg-pinned" : "hover:bg-paper"
                      }`}
                    >
                      <span className="flex min-w-0 flex-1 items-center gap-2">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() =>
                            setSelectedDocIds((prev) =>
                              prev.includes(d.id)
                                ? prev.filter((id) => id !== d.id)
                                : [...prev, d.id]
                            )
                          }
                          className="accent-ink"
                        />
                        <span className="truncate font-medium text-ink">
                          [{d.ueCode}] {d.title}
                        </span>
                      </span>
                      <span className="shrink-0 font-mono text-[10px] text-stone">
                        {d.pageCount} p.
                        {d.lunaProcessed ? " · LUNA ✓" : ""}
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>
          )}

          <label className="flex cursor-pointer items-center gap-2 font-mono text-[10px] text-stone">
            <input
              type="checkbox"
              checked={forceReprocess}
              onChange={(e) => setForceReprocess(e.target.checked)}
              className="accent-ink"
            />
            <span>
              Forcer le retraitement même si le SHA-256 est déjà validé (sinon 0 $ idempotent)
            </span>
          </label>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              disabled={
                busy || (scope === "SAMPLE_DOCS" && selectedDocIds.length === 0)
              }
              onClick={() =>
                void postAction({
                  action: "AUDIT",
                  scope,
                  ueId: selectedUeId,
                  documentIds: selectedDocIds,
                  forceReprocess,
                })
              }
              className="inline-flex items-center gap-1.5 border border-ink bg-card px-3.5 py-2 font-mono text-[10px] font-bold uppercase tracking-wider text-ink hover:bg-pinned disabled:opacity-45"
            >
              <Calculator className="h-3.5 w-3.5" />
              <span>1. Audit local gratuit (0 $)</span>
            </button>

            <button
              type="button"
              disabled={
                busy ||
                !canLaunchAzure ||
                settings.nightGenProvider !== "AZURE_FOUNDRY" ||
                (scope === "SAMPLE_DOCS" && selectedDocIds.length === 0)
              }
              onClick={() => {
                if (
                  scope === "ALL_UNPROCESSED" &&
                  !confirm(
                    "Lancer la génération Azure AI Foundry sur tous les cours non traités ? Vérifiez d'abord l'audit et vos 2 PDF témoins."
                  )
                ) {
                  return;
                }
                void postAction({
                  action: "START_RUN",
                  mode: settings.nightGenAzureMode,
                  scope,
                  ueId: selectedUeId,
                  documentIds: selectedDocIds,
                  forceReprocess,
                });
              }}
              className="inline-flex items-center gap-1.5 border border-ink bg-ink px-4 py-2 font-mono text-[10px] font-bold uppercase tracking-wider text-card hover:bg-ink/90 disabled:opacity-45"
            >
              {busy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Play className="h-3.5 w-3.5" />
              )}
              <span>
                2. Lancer Azure ({settings.nightGenAzureMode})
              </span>
            </button>
          </div>

          {audit && (
            <div className="border border-ink/50 bg-pinned p-3 font-mono text-[11px]">
              <div className="flex flex-wrap items-center justify-between gap-2 font-bold text-ink">
                <span className="inline-flex items-center gap-1.5">
                  <DollarSign className="h-3.5 w-3.5 text-forest" />
                  <span>DEVIS AUDIT GRATUIT</span>
                </span>
                <span>
                  {audit.pendingDocs} à traiter · {audit.skippedIdempotentDocs} déjà en cache (0 $)
                </span>
              </div>
              <div className="mt-1.5 grid grid-cols-2 gap-2 text-[10px] text-ink sm:grid-cols-4">
                <span>Pages : {audit.totalPages}</span>
                <span>Blocs 12p : {audit.totalEstimatedWindows}</span>
                <span>Images est. : ~{audit.totalEstimatedAssets}</span>
                <span>
                  Tokens : ~
                  {Math.round(
                    (audit.estPromptTokens + audit.estCompletionTokens) / 1000
                  )}
                  k
                </span>
              </div>
              <div className="mt-2 flex flex-wrap gap-3 border-t border-border pt-1.5 text-xs font-bold">
                <span className="text-ink">
                  Standard : ~${audit.estStandardCostUsd.toFixed(4)}
                </span>
                <span className="text-forest">
                  Global Batch (-50 %) : ~${audit.estBatchCostUsd.toFixed(4)}
                </span>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Latest Runs & Granular Per-Document Progress */}
      {state.runs.length > 0 && (
        <div className="mt-4 space-y-3 border-t border-border pt-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-bold uppercase text-ink">
              <Cloud className="h-3.5 w-3.5" />
              <span>Dernier lot ({activeRun?.provider} · {activeRun?.status})</span>
            </span>
            <div className="flex flex-wrap gap-1.5">
              <button
                type="button"
                disabled={busy}
                onClick={() => void postAction({ action: "POLL_BATCH_NOW" })}
                className="inline-flex items-center gap-1 border border-border bg-paper px-2.5 py-1 font-mono text-[10px] uppercase text-ink hover:border-ink"
              >
                <RefreshCw className="h-3 w-3" />
                <span>Poller Batch</span>
              </button>
              {activeRun && activeRun.failedDocs > 0 && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void postAction({
                      action: "RESUME_RUN",
                      runId: activeRun.id,
                    })
                  }
                  className="inline-flex items-center gap-1 border border-amber bg-pinned px-2.5 py-1 font-mono text-[10px] font-bold uppercase text-ink"
                >
                  <Sparkles className="h-3 w-3" />
                  <span>Reprendre erreurs</span>
                </button>
              )}
              {isRunMoving && activeRun && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void postAction({
                      action: "CANCEL_RUN",
                      runId: activeRun.id,
                    })
                  }
                  className="inline-flex items-center gap-1 border border-carmine/50 bg-carmine/10 px-2.5 py-1 font-mono text-[10px] uppercase text-carmine"
                >
                  <XCircle className="h-3 w-3" />
                  <span>Annuler</span>
                </button>
              )}
            </div>
          </div>

          {activeRun && (
            <div className="grid grid-cols-2 gap-2 border border-border bg-paper p-3 font-mono text-[10px] sm:grid-cols-5">
              <span>
                Terminés : {activeRun.completedDocs}/{activeRun.totalDocs}
              </span>
              <span>Échecs : {activeRun.failedDocs}</span>
              <span>Prompt : {activeRun.promptTokens.toLocaleString("fr-FR")}</span>
              <span>Sortie : {activeRun.completionTokens.toLocaleString("fr-FR")}</span>
              <span className="font-bold text-forest">
                Coût réel : ${activeRun.actualCostUsd.toFixed(4)}
              </span>
            </div>
          )}

          {state.latestJobs.length > 0 && (
            <div className="max-h-48 divide-y divide-border overflow-y-auto border border-border bg-paper">
              {state.latestJobs.map((j) => {
                const docMeta = state.documents.find((d) => d.id === j.documentId);
                return (
                  <div
                    key={j.id}
                    className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-semibold text-ink">
                        {j.documentTitle}
                      </p>
                      {j.lastError && (
                        <p className="truncate font-mono text-[10px] text-carmine">
                          {j.lastError}
                        </p>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-2 font-mono text-[10px]">
                      <span
                        className={`border px-1.5 py-0.5 uppercase ${
                          j.stage === "COMPLETED"
                            ? "border-forest/40 bg-forest/10 text-forest"
                            : j.stage === "FAILED"
                            ? "border-carmine/40 bg-carmine/10 text-carmine"
                            : "border-border bg-card text-ink"
                        }`}
                      >
                        {j.stage}
                      </span>
                      <span>${j.costUsd.toFixed(4)}</span>
                      {j.stage === "COMPLETED" && docMeta && (
                        <Link
                          href={`/ue/${docMeta.ueId}?doc=${docMeta.id}`}
                          className="inline-flex items-center gap-1 border border-ink bg-card px-2 py-0.5 text-ink hover:bg-pinned"
                        >
                          <span>Inspecter</span>
                          <ExternalLink className="h-2.5 w-2.5" />
                        </Link>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
