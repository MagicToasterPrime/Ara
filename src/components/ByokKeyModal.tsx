"use client";

import { useEffect, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import {
  clearStoredUserGeminiKey,
  getStoredUserGeminiKey,
  setStoredUserGeminiKey,
} from "@/lib/byok-client";

interface ByokKeyModalProps {
  isOpen: boolean;
  onClose: () => void;
}

interface TestState {
  status: "idle" | "testing" | "ok" | "error";
  message?: string;
}

export function ByokKeyModal({ isOpen, onClose }: ByokKeyModalProps) {
  const [draft, setDraft] = useState("");
  const [hasStoredKey, setHasStoredKey] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const [testState, setTestState] = useState<TestState>({ status: "idle" });
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    const current = getStoredUserGeminiKey();
    setDraft(current);
    setHasStoredKey(Boolean(current));
    setShowKey(false);
    setTestState({ status: "idle" });
    setSavedNotice(null);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  async function handleTestKey() {
    const clean = draft.trim();
    if (clean.length < 10) {
      setTestState({
        status: "error",
        message: "Collez d'abord une clé complète (AQ.… ou AIza…).",
      });
      return;
    }

    setSavedNotice(null);
    setTestState({ status: "testing" });
    try {
      const res = await fetch("/api/ai/byok-test", {
        method: "POST",
        headers: {
          "x-ara-gemini-key": clean,
        },
        cache: "no-store",
      });
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        model?: string;
        endpoint?: string;
        error?: string;
      } | null;

      if (res.ok && data?.ok) {
        const epLabel =
          data.endpoint === "vertex" ? "Vertex Express" : "AI Studio";
        setTestState({
          status: "ok",
          message: `Clé valide · ${data.model || "Gemini"} (${epLabel})`,
        });
      } else {
        setTestState({
          status: "error",
          message:
            data?.error || "Impossible de valider cette clé pour le moment.",
        });
      }
    } catch {
      setTestState({
        status: "error",
        message: "Erreur réseau lors du test de la clé.",
      });
    }
  }

  function handleSave() {
    const clean = setStoredUserGeminiKey(draft);
    setHasStoredKey(Boolean(clean));
    if (clean) {
      setSavedNotice("Clé enregistrée dans ce navigateur.");
    } else {
      setSavedNotice("Clé retirée de ce navigateur.");
    }
  }

  function handleDelete() {
    clearStoredUserGeminiKey();
    setDraft("");
    setHasStoredKey(false);
    setTestState({ status: "idle" });
    setSavedNotice("Clé supprimée de ce navigateur.");
  }

  return (
    <div
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="byok-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-ink/60 p-4 backdrop-blur-[1px]"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="ara-animate-in flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden border border-ink bg-card"
        style={{ borderTop: "3px solid #3D6B99" }}
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-3 border-b border-border bg-paper px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <div className="flex h-7 w-7 items-center justify-center border border-[#3D6B99] bg-[#3D6B99]/10 text-[#3D6B99]">
              <KeyRound className="h-3.5 w-3.5" />
            </div>
            <div>
              <h2
                id="byok-modal-title"
                className="font-mono text-xs font-bold uppercase tracking-wider text-ink"
              >
                Votre clé Gemini gratuite (BYOK)
              </h2>
              <p className="font-mono text-[10px] uppercase tracking-wider text-stone">
                Configuration membre · 2 minutes
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Fermer"
            className="inline-flex h-7 w-7 items-center justify-center border border-border bg-card text-stone hover:border-ink hover:text-ink"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* Scrollable Content */}
        <div className="flex-1 space-y-4 overflow-y-auto p-5">
          {/* Reassurance strip */}
          <div
            className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border border-forest/40 bg-forest/10 px-3.5 py-2.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-forest"
            style={{ borderLeft: "3px solid #3B7A57" }}
          >
            <span className="inline-flex items-center gap-1.5">
              <ShieldCheck className="h-3.5 w-3.5" />
              100 % gratuit
            </span>
            <span>· Sans carte bancaire</span>
            <span>· Stockée uniquement sur votre appareil</span>
          </div>

          {/* Key Input Card */}
          <div className="border border-border bg-paper p-4">
            <div className="mb-2 flex items-center justify-between gap-2">
              <label
                htmlFor="byok-api-key-input"
                className="font-mono text-[10px] font-bold uppercase tracking-wider text-ink"
              >
                Clé API Gemini personnelle
              </label>
              <span
                className={`border px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase tracking-wider ${
                  hasStoredKey
                    ? "border-forest/60 bg-forest/10 text-forest"
                    : "border-border bg-card text-stone"
                }`}
              >
                {hasStoredKey ? "Configurée" : "Non configurée"}
              </span>
            </div>

            <div className="flex gap-2">
              <div className="relative flex-1">
                <input
                  id="byok-api-key-input"
                  type={showKey ? "text" : "password"}
                  value={draft}
                  onChange={(e) => {
                    setDraft(e.target.value);
                    setTestState({ status: "idle" });
                    setSavedNotice(null);
                  }}
                  placeholder="AQ.Ab8R... ou AIza..."
                  autoComplete="off"
                  spellCheck={false}
                  className="w-full border border-border bg-card py-2 pl-3 pr-9 font-mono text-xs text-ink placeholder:text-stone/70 focus:border-ink focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => setShowKey((prev) => !prev)}
                  aria-label={showKey ? "Masquer la clé" : "Afficher la clé"}
                  className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-stone hover:text-ink"
                >
                  {showKey ? (
                    <EyeOff className="h-3.5 w-3.5" />
                  ) : (
                    <Eye className="h-3.5 w-3.5" />
                  )}
                </button>
              </div>

              <button
                type="button"
                onClick={handleTestKey}
                disabled={testState.status === "testing" || !draft.trim()}
                className="inline-flex shrink-0 items-center gap-1.5 border border-[#3D6B99] bg-card px-3 py-2 font-mono text-[10px] font-semibold uppercase tracking-wider text-[#3D6B99] hover:bg-[#3D6B99] hover:text-card disabled:opacity-50"
              >
                {testState.status === "testing" ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    <span>Test…</span>
                  </>
                ) : (
                  <>
                    <Sparkles className="h-3.5 w-3.5" />
                    <span>Tester la clé</span>
                  </>
                )}
              </button>
            </div>

            {testState.status === "ok" && (
              <div className="mt-2.5 flex items-center gap-2 border border-forest/50 bg-forest/10 px-3 py-2 font-mono text-[10px] text-forest">
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                <span>{testState.message}</span>
              </div>
            )}

            {testState.status === "error" && (
              <div className="mt-2.5 flex items-start gap-2 border border-carmine/50 bg-carmine/10 px-3 py-2 font-mono text-[10px] text-carmine">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{testState.message}</span>
              </div>
            )}

            {savedNotice && (
              <div className="mt-2.5 flex items-center gap-2 border border-border bg-card px-3 py-1.5 font-mono text-[10px] text-ink">
                <CheckCircle2 className="h-3 w-3 shrink-0 text-forest" />
                <span>{savedNotice}</span>
              </div>
            )}
          </div>

          {/* 4-Step Tutorial */}
          <div className="space-y-2.5">
            <p className="font-mono text-[10px] font-bold uppercase tracking-wider text-stone">
              Tutoriel pas à pas
            </p>

            <ol className="space-y-2.5 text-xs text-ink">
              <li className="flex items-start gap-3 border border-border bg-paper p-3">
                <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center bg-ink font-mono text-[10px] font-bold text-card">
                  1
                </span>
                <div className="min-w-0 flex-1 space-y-1">
                  <p className="font-semibold text-ink">
                    Ouvrir Google AI Studio
                  </p>
                  <p className="leading-relaxed text-stone">
                    Connectez-vous avec un <strong>compte Gmail personnel</strong>{" "}
                    (les comptes école bloquent souvent AI Studio).
                  </p>
                  <a
                    href="https://aistudio.google.com/apikey"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="mt-1 inline-flex items-center gap-1.5 border border-[#3D6B99]/50 bg-card px-2.5 py-1 font-mono text-[10px] font-semibold uppercase tracking-wider text-[#3D6B99] hover:bg-[#3D6B99] hover:text-card"
                  >
                    <span>aistudio.google.com/apikey</span>
                    <ExternalLink className="h-3 w-3" />
                  </a>
                </div>
              </li>

              <li className="flex items-start gap-3 border border-border bg-paper p-3">
                <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center bg-ink font-mono text-[10px] font-bold text-card">
                  2
                </span>
                <div className="min-w-0 flex-1 space-y-1">
                  <p className="font-semibold text-ink">
                    Créer une clé gratuite
                  </p>
                  <p className="leading-relaxed text-stone">
                    Cliquez sur <strong>Create API key</strong> puis{" "}
                    <strong>Create API key in new project</strong>.{" "}
                    <strong>N&apos;activez jamais la facturation</strong> : le
                    palier gratuit suffit largement.
                  </p>
                </div>
              </li>

              <li className="flex items-start gap-3 border border-border bg-paper p-3">
                <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center bg-ink font-mono text-[10px] font-bold text-card">
                  3
                </span>
                <div className="min-w-0 flex-1 space-y-1">
                  <p className="font-semibold text-ink">
                    Coller, tester et enregistrer
                  </p>
                  <p className="leading-relaxed text-stone">
                    Copiez la clé générée (format <code>AQ.…</code> ou{" "}
                    <code>AIza…</code>), collez-la dans le champ ci-dessus,
                    cliquez sur <strong>Tester la clé</strong> puis{" "}
                    <strong>Enregistrer</strong>.
                  </p>
                </div>
              </li>

              <li className="flex items-start gap-3 border border-border bg-paper p-3">
                <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center bg-ink font-mono text-[10px] font-bold text-card">
                  4
                </span>
                <div className="min-w-0 flex-1 space-y-1">
                  <p className="font-semibold text-ink">
                    Utilisation automatique &amp; confidentialité
                  </p>
                  <p className="leading-relaxed text-stone">
                    Votre clé est utilisée en priorité pour{" "}
                    <strong>Spix</strong>, le <strong>Studio IA</strong> et les{" "}
                    <strong>schémas à légender</strong> (~500 req/j sur
                    Flash-Lite + bascule auto entre modèles). Elle reste{" "}
                    <strong>uniquement dans le localStorage</strong> de ce
                    navigateur et peut être révoquée à tout moment sur AI
                    Studio.
                  </p>
                </div>
              </li>
            </ol>
          </div>

          {/* Troubleshooting Accordion */}
          <details className="group border border-border bg-paper">
            <summary className="flex cursor-pointer list-none items-center justify-between px-3.5 py-2.5 font-mono text-[10px] font-bold uppercase tracking-wider text-ink hover:bg-card/60">
              <span>Dépannage rapide</span>
              <ChevronDown className="h-3.5 w-3.5 text-stone transition-transform group-open:rotate-180" />
            </summary>
            <div className="space-y-2.5 border-t border-border px-3.5 py-3 text-xs leading-relaxed text-stone">
              <div>
                <p className="font-semibold text-ink">
                  Compte Google école bloqué sur AI Studio
                </p>
                <p>
                  Utilisez un compte <code>@gmail.com</code> personnel dans un
                  onglet séparé ou une fenêtre de navigation normale dédiée.
                </p>
              </div>
              <div>
                <p className="font-semibold text-ink">
                  Message HTTP 429 / quota atteint
                </p>
                <p>
                  C&apos;est une limite temporaire par minute ou par jour. ARA
                  bascule automatiquement sur un autre modèle Gemini ; patientez
                  1 minute si tout est saturé.
                </p>
              </div>
              <div>
                <p className="font-semibold text-ink">Règle d&apos;or</p>
                <p>
                  Ne partagez jamais votre clé dans le chat Spix, sur un tableau
                  blanc ou par message. Elle se saisit uniquement ici.
                </p>
              </div>
            </div>
          </details>
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-paper px-5 py-3">
          {hasStoredKey ? (
            <button
              type="button"
              onClick={handleDelete}
              className="inline-flex items-center gap-1.5 border border-carmine/60 bg-carmine/10 px-3 py-1.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-carmine hover:bg-carmine hover:text-card"
            >
              <Trash2 className="h-3 w-3" />
              <span>Supprimer ma clé</span>
            </button>
          ) : (
            <span />
          )}
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="border border-border bg-card px-3 py-1.5 font-mono text-[10px] uppercase tracking-wider text-ink hover:border-ink"
            >
              Fermer
            </button>
            <button
              type="button"
              onClick={handleSave}
              className="border border-ink bg-ink px-4 py-1.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-card hover:bg-ink/90"
            >
              Enregistrer
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
