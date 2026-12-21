import fsp from "node:fs/promises";
import path from "node:path";
import type { SystemSettings } from "@/lib/system-settings";

export interface AzureFoundryConfig {
  envGuardEnabled: boolean;
  endpoint: string;
  apiKey: string;
  deploymentStandard: string;
  deploymentBatch: string;
  apiVersion: string;
}

export interface AzureFoundryPublicStatus {
  envGuardEnabled: boolean;
  configured: boolean;
  endpointHost: string | null;
  deploymentStandard: string;
  deploymentBatch: string;
  apiVersion: string;
}

export type AzureContentPart =
  | { type: "text"; text: string }
  | {
      type: "image_url";
      image_url: { url: string; detail?: "low" | "high" | "auto" };
    };

export interface AzureUsageStats {
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  costUsd: number;
}

export interface AzureBatchRequestSpec {
  customId: string;
  systemPrompt: string;
  userContent: string | AzureContentPart[];
  schemaName: string;
  schema: Record<string, unknown>;
  maxCompletionTokens?: number;
  temperature?: number;
}

export interface AzureSubmittedBatchChunk {
  chunkIndex: number;
  phase: "PASS1_VISION" | "PASS2_TEXT";
  fileName: string;
  requestCount: number;
  byteSize: number;
  inputFileId: string;
  batchId: string;
  status: string;
  outputFileId?: string | null;
  errorFileId?: string | null;
  processedRequests?: number;
  failedRequests?: number;
}

export interface AzureBatchResultLine {
  customId: string;
  statusCode: number;
  contentRaw?: string;
  usage?: {
    promptTokens: number;
    cachedTokens: number;
    completionTokens: number;
  };
  errorMessage?: string;
}

const MAX_BATCH_FILE_BYTES = 75 * 1024 * 1024; // Safety margin under 80 MB
const MAX_BATCH_REQUESTS_PER_FILE = 500;

export function getAzureFoundryConfig(): AzureFoundryConfig {
  const endpoint = (process.env.AZURE_OPENAI_ENDPOINT || "")
    .trim()
    .replace(/\/+$/, "");
  const apiKey = (process.env.AZURE_OPENAI_API_KEY || "").trim();
  const deploymentStandard =
    (process.env.AZURE_OPENAI_DEPLOYMENT_STANDARD || "gpt-6-luna").trim() ||
    "gpt-6-luna";
  const deploymentBatch =
    (
      process.env.AZURE_OPENAI_DEPLOYMENT_BATCH ||
      deploymentStandard ||
      "gpt-6-luna-batch"
    ).trim() || deploymentStandard;
  const apiVersion =
    (process.env.AZURE_OPENAI_API_VERSION || "2025-01-01-preview").trim() ||
    "2025-01-01-preview";

  return {
    envGuardEnabled:
      (process.env.ENABLE_NIGHT_GENERATION || "").trim().toLowerCase() ===
      "true",
    endpoint,
    apiKey,
    deploymentStandard,
    deploymentBatch,
    apiVersion,
  };
}

export function getAzureFoundryPublicStatus(): AzureFoundryPublicStatus {
  const cfg = getAzureFoundryConfig();
  let endpointHost: string | null = null;
  if (cfg.endpoint) {
    try {
      endpointHost = new URL(cfg.endpoint).host;
    } catch {
      endpointHost = cfg.endpoint.slice(0, 48);
    }
  }
  return {
    envGuardEnabled: cfg.envGuardEnabled,
    configured: Boolean(cfg.endpoint && cfg.apiKey && cfg.deploymentStandard),
    endpointHost,
    deploymentStandard: cfg.deploymentStandard,
    deploymentBatch: cfg.deploymentBatch,
    apiVersion: cfg.apiVersion,
  };
}

export function calculateAzureCostUsd(params: {
  mode: "STANDARD" | "BATCH";
  promptTokens: number;
  cachedTokens?: number;
  completionTokens: number;
  settings: Pick<
    SystemSettings,
    | "azureStandardInputPer1M"
    | "azureStandardCachedPer1M"
    | "azureStandardOutputPer1M"
    | "azureBatchInputPer1M"
    | "azureBatchCachedPer1M"
    | "azureBatchOutputPer1M"
  >;
}): number {
  const { mode, promptTokens, completionTokens, settings } = params;
  const cached = Math.min(promptTokens, Math.max(0, params.cachedTokens || 0));
  const uncachedPrompt = Math.max(0, promptTokens - cached);

  const inRate =
    mode === "BATCH"
      ? settings.azureBatchInputPer1M
      : settings.azureStandardInputPer1M;
  const cachedRate =
    mode === "BATCH"
      ? settings.azureBatchCachedPer1M
      : settings.azureStandardCachedPer1M;
  const outRate =
    mode === "BATCH"
      ? settings.azureBatchOutputPer1M
      : settings.azureStandardOutputPer1M;

  const usd =
    (uncachedPrompt / 1_000_000) * inRate +
    (cached / 1_000_000) * cachedRate +
    (completionTokens / 1_000_000) * outRate;

  return Number(usd.toFixed(6));
}

function normalizeEndpointBase(rawEndpoint: string): string {
  // Strip any /openai/... suffix if user pasted a full chat/completions URL
  return rawEndpoint
    .replace(/\/openai\/deployments\/.*$/i, "")
    .replace(/\/models\/chat\/completions.*$/i, "")
    .replace(/\/+$/, "");
}

function extractUsageFromResponse(rawJson: {
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  };
}) {
  const promptTokens = Number(rawJson.usage?.prompt_tokens || 0);
  const cachedTokens = Number(
    rawJson.usage?.prompt_tokens_details?.cached_tokens || 0
  );
  const completionTokens = Number(rawJson.usage?.completion_tokens || 0);
  return { promptTokens, cachedTokens, completionTokens };
}

function extractMessageText(rawJson: {
  choices?: Array<{
    message?: { content?: string | Array<{ text?: string }> | null };
  }>;
}): string {
  const content = rawJson.choices?.[0]?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part?.text === "string" ? part.text : ""))
      .join("");
  }
  return "";
}

async function fetchAzureWithRetry(
  url: string,
  init: RequestInit,
  maxRetries = 4,
  timeoutMs = 180_000
): Promise<Response> {
  let lastErr: unknown = null;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { ...init, signal: controller.signal });
      clearTimeout(timer);
      if (
        (res.status === 429 || res.status >= 500) &&
        attempt < maxRetries
      ) {
        const retryAfterRaw = res.headers.get("retry-after");
        const retryAfterSec = retryAfterRaw
          ? Number.parseInt(retryAfterRaw, 10)
          : NaN;
        const waitMs = Number.isFinite(retryAfterSec)
          ? Math.min(60_000, Math.max(1000, retryAfterSec * 1000))
          : Math.min(45_000, 1500 * Math.pow(2, attempt));
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      return res;
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      if (attempt < maxRetries) {
        const waitMs = Math.min(30_000, 1500 * Math.pow(2, attempt));
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
    }
  }
  throw lastErr instanceof Error
    ? lastErr
    : new Error("Échec de connexion Azure AI Foundry.");
}

export async function callAzureLunaStructured<T>(params: {
  systemPrompt: string;
  userContent: string | AzureContentPart[];
  schemaName: string;
  schema: Record<string, unknown>;
  settings: SystemSettings;
  maxCompletionTokens?: number;
  temperature?: number;
  timeoutMs?: number;
}): Promise<{ data: T; usage: AzureUsageStats }> {
  const cfg = getAzureFoundryConfig();
  if (!cfg.endpoint || !cfg.apiKey) {
    throw new Error(
      "Clés Azure AI Foundry manquantes (AZURE_OPENAI_ENDPOINT / AZURE_OPENAI_API_KEY)."
    );
  }

  const base = normalizeEndpointBase(cfg.endpoint);
  const url = `${base}/openai/deployments/${encodeURIComponent(
    cfg.deploymentStandard
  )}/chat/completions?api-version=${encodeURIComponent(cfg.apiVersion)}`;

  const payload = {
    messages: [
      { role: "system", content: params.systemPrompt },
      { role: "user", content: params.userContent },
    ],
    temperature: params.temperature ?? 0.15,
    max_completion_tokens: params.maxCompletionTokens ?? 6000,
    response_format: {
      type: "json_schema",
      json_schema: {
        name: params.schemaName,
        strict: true,
        schema: params.schema,
      },
    },
  };

  const res = await fetchAzureWithRetry(
    url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "api-key": cfg.apiKey,
      },
      body: JSON.stringify(payload),
    },
    4,
    params.timeoutMs ?? 210_000
  );

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(
      `Azure AI Foundry HTTP ${res.status}: ${errText.slice(0, 320)}`
    );
  }

  const rawJson = (await res.json()) as {
    choices?: Array<{
      message?: { content?: string | Array<{ text?: string }> | null };
    }>;
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      prompt_tokens_details?: { cached_tokens?: number };
    };
  };

  const text = extractMessageText(rawJson).trim();
  if (!text) {
    throw new Error("Réponse JSON vide reçue d'Azure AI Foundry.");
  }

  let parsed: T;
  try {
    parsed = JSON.parse(text) as T;
  } catch {
    const firstBrace = text.indexOf("{");
    const lastBrace = text.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      parsed = JSON.parse(text.slice(firstBrace, lastBrace + 1)) as T;
    } else {
      throw new Error("Sortie non-JSON reçue d'Azure AI Foundry.");
    }
  }

  const u = extractUsageFromResponse(rawJson);
  const costUsd = calculateAzureCostUsd({
    mode: "STANDARD",
    promptTokens: u.promptTokens,
    cachedTokens: u.cachedTokens,
    completionTokens: u.completionTokens,
    settings: params.settings,
  });

  return {
    data: parsed,
    usage: {
      promptTokens: u.promptTokens,
      cachedTokens: u.cachedTokens,
      completionTokens: u.completionTokens,
      costUsd,
    },
  };
}

export async function buildAndSubmitAzureBatchChunks(params: {
  runId: string;
  phase: "PASS1_VISION" | "PASS2_TEXT";
  requests: AzureBatchRequestSpec[];
  batchWorkDir: string;
}): Promise<AzureSubmittedBatchChunk[]> {
  const cfg = getAzureFoundryConfig();
  if (!cfg.endpoint || !cfg.apiKey) {
    throw new Error("Configuration Azure AI Foundry manquante.");
  }
  if (params.requests.length === 0) return [];

  await fsp.mkdir(params.batchWorkDir, { recursive: true });
  const base = normalizeEndpointBase(cfg.endpoint);

  // Split requests into .jsonl files strictly <= 75 MB and <= 500 requests
  const chunkFiles: Array<{
    chunkIndex: number;
    fileName: string;
    filePath: string;
    requestCount: number;
    byteSize: number;
  }> = [];

  let currentLines: string[] = [];
  let currentBytes = 0;

  const flushChunk = async () => {
    if (currentLines.length === 0) return;
    const chunkIndex = chunkFiles.length + 1;
    const fileName = `${params.phase.toLowerCase()}-part-${String(chunkIndex).padStart(3, "0")}.jsonl`;
    const filePath = path.join(params.batchWorkDir, fileName);
    const content = currentLines.join("\n") + "\n";
    await fsp.writeFile(filePath, content, "utf8");
    const stat = await fsp.stat(filePath);
    chunkFiles.push({
      chunkIndex,
      fileName,
      filePath,
      requestCount: currentLines.length,
      byteSize: stat.size,
    });
    currentLines = [];
    currentBytes = 0;
  };

  for (const reqSpec of params.requests) {
    const lineObj = {
      custom_id: reqSpec.customId,
      method: "POST",
      url: "/chat/completions",
      body: {
        model: cfg.deploymentBatch,
        messages: [
          { role: "system", content: reqSpec.systemPrompt },
          { role: "user", content: reqSpec.userContent },
        ],
        temperature: reqSpec.temperature ?? 0.15,
        max_completion_tokens: reqSpec.maxCompletionTokens ?? 6000,
        response_format: {
          type: "json_schema",
          json_schema: {
            name: reqSpec.schemaName,
            strict: true,
            schema: reqSpec.schema,
          },
        },
      },
    };
    const serialized = JSON.stringify(lineObj);
    const lineBytes = Buffer.byteLength(serialized, "utf8") + 1;

    if (
      currentLines.length > 0 &&
      (currentLines.length >= MAX_BATCH_REQUESTS_PER_FILE ||
        currentBytes + lineBytes > MAX_BATCH_FILE_BYTES)
    ) {
      await flushChunk();
    }
    currentLines.push(serialized);
    currentBytes += lineBytes;
  }
  await flushChunk();

  const submitted: AzureSubmittedBatchChunk[] = [];
  for (const cf of chunkFiles) {
    const buf = await fsp.readFile(cf.filePath);
    const fd = new FormData();
    fd.append("purpose", "batch");
    fd.append(
      "file",
      new Blob([buf], { type: "application/jsonl" }),
      cf.fileName
    );

    const uploadRes = await fetchAzureWithRetry(
      `${base}/openai/files?api-version=${encodeURIComponent(cfg.apiVersion)}`,
      {
        method: "POST",
        headers: { "api-key": cfg.apiKey },
        body: fd,
      },
      3,
      180_000
    );
    if (!uploadRes.ok) {
      const errTxt = await uploadRes.text().catch(() => "");
      throw new Error(
        `Azure Batch upload fichier HTTP ${uploadRes.status}: ${errTxt.slice(0, 260)}`
      );
    }
    const uploadJson = (await uploadRes.json()) as { id?: string };
    if (!uploadJson.id) {
      throw new Error("Azure File ID manquant après upload Batch.");
    }

    const batchRes = await fetchAzureWithRetry(
      `${base}/openai/batches?api-version=${encodeURIComponent(cfg.apiVersion)}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "api-key": cfg.apiKey,
        },
        body: JSON.stringify({
          input_file_id: uploadJson.id,
          endpoint: "/chat/completions",
          completion_window: "24h",
          metadata: {
            ara_run_id: params.runId,
            phase: params.phase,
          },
        }),
      },
      3,
      60_000
    );

    if (!batchRes.ok) {
      const errTxt = await batchRes.text().catch(() => "");
      throw new Error(
        `Azure Batch création HTTP ${batchRes.status}: ${errTxt.slice(0, 260)}`
      );
    }

    const batchJson = (await batchRes.json()) as {
      id?: string;
      status?: string;
    };
    if (!batchJson.id) {
      throw new Error("Azure Batch ID manquant après soumission.");
    }

    submitted.push({
      chunkIndex: cf.chunkIndex,
      phase: params.phase,
      fileName: cf.fileName,
      requestCount: cf.requestCount,
      byteSize: cf.byteSize,
      inputFileId: uploadJson.id,
      batchId: batchJson.id,
      status: batchJson.status || "validating",
    });
  }

  return submitted;
}

export async function pollAzureBatchStatus(batchId: string): Promise<{
  status: string;
  outputFileId: string | null;
  errorFileId: string | null;
  total: number;
  completed: number;
  failed: number;
}> {
  const cfg = getAzureFoundryConfig();
  const base = normalizeEndpointBase(cfg.endpoint);
  const res = await fetchAzureWithRetry(
    `${base}/openai/batches/${encodeURIComponent(batchId)}?api-version=${encodeURIComponent(
      cfg.apiVersion
    )}`,
    {
      method: "GET",
      headers: { "api-key": cfg.apiKey },
    },
    3,
    45_000
  );
  if (!res.ok) {
    const errTxt = await res.text().catch(() => "");
    throw new Error(`Azure Batch poll HTTP ${res.status}: ${errTxt.slice(0, 200)}`);
  }
  const data = (await res.json()) as {
    status?: string;
    output_file_id?: string | null;
    error_file_id?: string | null;
    request_counts?: { total?: number; completed?: number; failed?: number };
  };
  return {
    status: data.status || "in_progress",
    outputFileId: data.output_file_id || null,
    errorFileId: data.error_file_id || null,
    total: Number(data.request_counts?.total || 0),
    completed: Number(data.request_counts?.completed || 0),
    failed: Number(data.request_counts?.failed || 0),
  };
}

export async function downloadAzureBatchFileLines(
  fileId: string
): Promise<AzureBatchResultLine[]> {
  const cfg = getAzureFoundryConfig();
  const base = normalizeEndpointBase(cfg.endpoint);
  const res = await fetchAzureWithRetry(
    `${base}/openai/files/${encodeURIComponent(fileId)}/content?api-version=${encodeURIComponent(
      cfg.apiVersion
    )}`,
    {
      method: "GET",
      headers: { "api-key": cfg.apiKey },
    },
    3,
    180_000
  );
  if (!res.ok) {
    throw new Error(`Azure File download HTTP ${res.status}`);
  }
  const text = await res.text();
  const results: AzureBatchResultLine[] = [];

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const obj = JSON.parse(line) as {
        custom_id?: string;
        response?: {
          status_code?: number;
          body?: {
            choices?: Array<{
              message?: { content?: string | Array<{ text?: string }> | null };
            }>;
            usage?: {
              prompt_tokens?: number;
              completion_tokens?: number;
              prompt_tokens_details?: { cached_tokens?: number };
            };
            error?: { message?: string };
          };
        };
        error?: { message?: string };
      };
      const customId = obj.custom_id || "";
      const statusCode = Number(obj.response?.status_code || 0);
      if (statusCode >= 200 && statusCode < 300 && obj.response?.body) {
        results.push({
          customId,
          statusCode,
          contentRaw: extractMessageText(obj.response.body),
          usage: extractUsageFromResponse(obj.response.body),
        });
      } else {
        results.push({
          customId,
          statusCode: statusCode || 500,
          errorMessage:
            obj.error?.message ||
            obj.response?.body?.error?.message ||
            `HTTP ${statusCode || 500}`,
        });
      }
    } catch {
      // Skip malformed line
    }
  }
  return results;
}
