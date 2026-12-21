import { prisma } from "@/lib/prisma";

export type SiteAnnouncementType = "IMPORTANT" | "INFO" | "PREVENTION";

export type NightGenProvider = "LOCAL_OLLAMA" | "AZURE_FOUNDRY";
export type NightGenAzureMode = "STANDARD" | "BATCH";
export type GeminiFallbackMode =
  | "FALLBACK_ONLY"
  | "PARALLEL_BOOST"
  | "GEMINI_PRIMARY";

export interface SystemSettings {
  continuousGeneration24h: boolean;
  dailyQuizEnabled: boolean;
  userAiAndSpixEnabled: boolean;
  announcementEnabled: boolean;
  announcementType: SiteAnnouncementType;
  announcementMessage: string;
  inviteCodeEnabled: boolean;
  inviteCode: string;
  nightGenEnabled: boolean;
  nightGenProvider: NightGenProvider;
  nightGenAzureMode: NightGenAzureMode;
  geminiFallbackEnabled: boolean;
  geminiFallbackMode: GeminiFallbackMode;
  azureStandardInputPer1M: number;
  azureStandardCachedPer1M: number;
  azureStandardOutputPer1M: number;
  azureBatchInputPer1M: number;
  azureBatchCachedPer1M: number;
  azureBatchOutputPer1M: number;
}

export const DEFAULT_SYSTEM_SETTINGS: SystemSettings = {
  continuousGeneration24h: false,
  dailyQuizEnabled: true,
  userAiAndSpixEnabled: true,
  announcementEnabled: false,
  announcementType: "INFO",
  announcementMessage: "",
  inviteCodeEnabled: false,
  inviteCode: "",
  nightGenEnabled: false,
  nightGenProvider: "LOCAL_OLLAMA",
  nightGenAzureMode: "STANDARD",
  geminiFallbackEnabled: true,
  geminiFallbackMode: "FALLBACK_ONLY",
  azureStandardInputPer1M: 0.1,
  azureStandardCachedPer1M: 0.01,
  azureStandardOutputPer1M: 0.5,
  azureBatchInputPer1M: 0.05,
  azureBatchCachedPer1M: 0.01,
  azureBatchOutputPer1M: 0.25,
};

const SETTING_KEYS = {
  continuousGeneration24h: "continuousGeneration24h",
  dailyQuizEnabled: "dailyQuizEnabled",
  userAiAndSpixEnabled: "userAiAndSpixEnabled",
  announcementEnabled: "announcementEnabled",
  announcementType: "announcementType",
  announcementMessage: "announcementMessage",
  inviteCodeEnabled: "INVITE_CODE_ENABLED",
  inviteCode: "INVITE_CODE",
  nightGenEnabled: "NIGHT_GEN_ENABLED",
  nightGenProvider: "NIGHT_GEN_PROVIDER",
  nightGenAzureMode: "NIGHT_GEN_AZURE_MODE",
  geminiFallbackEnabled: "GEMINI_FALLBACK_ENABLED",
  geminiFallbackMode: "GEMINI_FALLBACK_MODE",
  azureStandardInputPer1M: "AZURE_STD_IN_1M",
  azureStandardCachedPer1M: "AZURE_STD_CACHED_1M",
  azureStandardOutputPer1M: "AZURE_STD_OUT_1M",
  azureBatchInputPer1M: "AZURE_BATCH_IN_1M",
  azureBatchCachedPer1M: "AZURE_BATCH_CACHED_1M",
  azureBatchOutputPer1M: "AZURE_BATCH_OUT_1M",
} as const;

export function normalizeInviteCode(raw: string | undefined): string {
  return typeof raw === "string" ? raw.trim().toUpperCase().slice(0, 64) : "";
}

function parseAnnouncementType(raw: string | undefined): SiteAnnouncementType {
  if (raw === "IMPORTANT" || raw === "INFO" || raw === "PREVENTION") {
    return raw;
  }
  return DEFAULT_SYSTEM_SETTINGS.announcementType;
}

const globalForSettings = globalThis as typeof globalThis & {
  __araSystemSettingsSchemaEnsured?: boolean;
  __araSystemSettingsCache?: SystemSettings;
};

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined) return fallback;
  const norm = raw.trim().toLowerCase();
  if (norm === "true" || norm === "1" || norm === "yes" || norm === "on") {
    return true;
  }
  if (norm === "false" || norm === "0" || norm === "no" || norm === "off") {
    return false;
  }
  return fallback;
}

export async function ensureSystemSettingsSchema(): Promise<void> {
  if (globalForSettings.__araSystemSettingsSchemaEnsured) return;
  try {
    const check = await prisma.$queryRaw<Array<{ reg: string | null }>>`
      SELECT to_regclass('"SystemSetting"')::text AS reg
    `;
    if (check[0]?.reg) {
      globalForSettings.__araSystemSettingsSchemaEnsured = true;
      return;
    }

    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "SystemSetting" (
        "key" TEXT NOT NULL,
        "value" TEXT NOT NULL,
        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "SystemSetting_pkey" PRIMARY KEY ("key")
      );
    `);
    globalForSettings.__araSystemSettingsSchemaEnsured = true;
  } catch (err) {
    console.warn("[SystemSettings] Schema check warning:", err);
  }
}

export function getCachedSystemSettings(): SystemSettings {
  return globalForSettings.__araSystemSettingsCache || DEFAULT_SYSTEM_SETTINGS;
}

export function isContinuous24hModeCached(): boolean {
  return getCachedSystemSettings().continuousGeneration24h;
}

function parsePositiveFloat(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseFloat(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export async function getSystemSettings(): Promise<SystemSettings> {
  await ensureSystemSettingsSchema();
  try {
    const rows = await prisma.$queryRaw<Array<{ key: string; value: string }>>`
      SELECT "key", "value" FROM "SystemSetting"
      WHERE "key" IN (
        ${SETTING_KEYS.continuousGeneration24h},
        ${SETTING_KEYS.dailyQuizEnabled},
        ${SETTING_KEYS.userAiAndSpixEnabled},
        ${SETTING_KEYS.announcementEnabled},
        ${SETTING_KEYS.announcementType},
        ${SETTING_KEYS.announcementMessage},
        ${SETTING_KEYS.inviteCodeEnabled},
        ${SETTING_KEYS.inviteCode},
        ${SETTING_KEYS.nightGenEnabled},
        ${SETTING_KEYS.nightGenProvider},
        ${SETTING_KEYS.nightGenAzureMode},
        ${SETTING_KEYS.geminiFallbackEnabled},
        ${SETTING_KEYS.geminiFallbackMode},
        ${SETTING_KEYS.azureStandardInputPer1M},
        ${SETTING_KEYS.azureStandardCachedPer1M},
        ${SETTING_KEYS.azureStandardOutputPer1M},
        ${SETTING_KEYS.azureBatchInputPer1M},
        ${SETTING_KEYS.azureBatchCachedPer1M},
        ${SETTING_KEYS.azureBatchOutputPer1M}
      )
    `;
    const map = new Map<string, string>();
    for (const row of rows) {
      map.set(row.key, row.value);
    }
    const providerRaw = map.get(SETTING_KEYS.nightGenProvider);
    const azureModeRaw = map.get(SETTING_KEYS.nightGenAzureMode);
    const geminiModeRaw = map.get(SETTING_KEYS.geminiFallbackMode);
    const parsedGeminiMode: GeminiFallbackMode =
      geminiModeRaw === "PARALLEL_BOOST" || geminiModeRaw === "GEMINI_PRIMARY"
        ? geminiModeRaw
        : "FALLBACK_ONLY";
    const settings: SystemSettings = {
      continuousGeneration24h: parseBool(
        map.get(SETTING_KEYS.continuousGeneration24h),
        DEFAULT_SYSTEM_SETTINGS.continuousGeneration24h
      ),
      dailyQuizEnabled: parseBool(
        map.get(SETTING_KEYS.dailyQuizEnabled),
        DEFAULT_SYSTEM_SETTINGS.dailyQuizEnabled
      ),
      userAiAndSpixEnabled: parseBool(
        map.get(SETTING_KEYS.userAiAndSpixEnabled),
        DEFAULT_SYSTEM_SETTINGS.userAiAndSpixEnabled
      ),
      announcementEnabled: parseBool(
        map.get(SETTING_KEYS.announcementEnabled),
        DEFAULT_SYSTEM_SETTINGS.announcementEnabled
      ),
      announcementType: parseAnnouncementType(
        map.get(SETTING_KEYS.announcementType)
      ),
      announcementMessage:
        map.get(SETTING_KEYS.announcementMessage) ??
        DEFAULT_SYSTEM_SETTINGS.announcementMessage,
      inviteCodeEnabled: parseBool(
        map.get(SETTING_KEYS.inviteCodeEnabled),
        DEFAULT_SYSTEM_SETTINGS.inviteCodeEnabled
      ),
      inviteCode: normalizeInviteCode(map.get(SETTING_KEYS.inviteCode)),
      nightGenEnabled: parseBool(
        map.get(SETTING_KEYS.nightGenEnabled),
        DEFAULT_SYSTEM_SETTINGS.nightGenEnabled
      ),
      nightGenProvider:
        providerRaw === "AZURE_FOUNDRY" ? "AZURE_FOUNDRY" : "LOCAL_OLLAMA",
      nightGenAzureMode: azureModeRaw === "BATCH" ? "BATCH" : "STANDARD",
      geminiFallbackEnabled: parseBool(
        map.get(SETTING_KEYS.geminiFallbackEnabled),
        DEFAULT_SYSTEM_SETTINGS.geminiFallbackEnabled
      ),
      geminiFallbackMode: parsedGeminiMode,
      azureStandardInputPer1M: parsePositiveFloat(
        map.get(SETTING_KEYS.azureStandardInputPer1M),
        DEFAULT_SYSTEM_SETTINGS.azureStandardInputPer1M
      ),
      azureStandardCachedPer1M: parsePositiveFloat(
        map.get(SETTING_KEYS.azureStandardCachedPer1M),
        DEFAULT_SYSTEM_SETTINGS.azureStandardCachedPer1M
      ),
      azureStandardOutputPer1M: parsePositiveFloat(
        map.get(SETTING_KEYS.azureStandardOutputPer1M),
        DEFAULT_SYSTEM_SETTINGS.azureStandardOutputPer1M
      ),
      azureBatchInputPer1M: parsePositiveFloat(
        map.get(SETTING_KEYS.azureBatchInputPer1M),
        DEFAULT_SYSTEM_SETTINGS.azureBatchInputPer1M
      ),
      azureBatchCachedPer1M: parsePositiveFloat(
        map.get(SETTING_KEYS.azureBatchCachedPer1M),
        DEFAULT_SYSTEM_SETTINGS.azureBatchCachedPer1M
      ),
      azureBatchOutputPer1M: parsePositiveFloat(
        map.get(SETTING_KEYS.azureBatchOutputPer1M),
        DEFAULT_SYSTEM_SETTINGS.azureBatchOutputPer1M
      ),
    };
    globalForSettings.__araSystemSettingsCache = settings;
    return settings;
  } catch (err) {
    console.warn("[SystemSettings] Read warning:", err);
    return getCachedSystemSettings();
  }
}

export async function updateSystemSettings(
  patch: Partial<SystemSettings>
): Promise<SystemSettings> {
  await ensureSystemSettingsSchema();

  const entries: Array<[string, string]> = [];
  if (typeof patch.continuousGeneration24h === "boolean") {
    entries.push([
      SETTING_KEYS.continuousGeneration24h,
      patch.continuousGeneration24h ? "true" : "false",
    ]);
  }
  if (typeof patch.dailyQuizEnabled === "boolean") {
    entries.push([
      SETTING_KEYS.dailyQuizEnabled,
      patch.dailyQuizEnabled ? "true" : "false",
    ]);
  }
  if (typeof patch.userAiAndSpixEnabled === "boolean") {
    entries.push([
      SETTING_KEYS.userAiAndSpixEnabled,
      patch.userAiAndSpixEnabled ? "true" : "false",
    ]);
  }
  if (typeof patch.announcementEnabled === "boolean") {
    entries.push([
      SETTING_KEYS.announcementEnabled,
      patch.announcementEnabled ? "true" : "false",
    ]);
  }
  if (
    patch.announcementType === "IMPORTANT" ||
    patch.announcementType === "INFO" ||
    patch.announcementType === "PREVENTION"
  ) {
    entries.push([SETTING_KEYS.announcementType, patch.announcementType]);
  }
  if (typeof patch.announcementMessage === "string") {
    entries.push([SETTING_KEYS.announcementMessage, patch.announcementMessage]);
  }
  if (typeof patch.inviteCodeEnabled === "boolean") {
    entries.push([
      SETTING_KEYS.inviteCodeEnabled,
      patch.inviteCodeEnabled ? "true" : "false",
    ]);
  }
  if (typeof patch.inviteCode === "string") {
    entries.push([
      SETTING_KEYS.inviteCode,
      normalizeInviteCode(patch.inviteCode),
    ]);
  }
  if (typeof patch.nightGenEnabled === "boolean") {
    entries.push([
      SETTING_KEYS.nightGenEnabled,
      patch.nightGenEnabled ? "true" : "false",
    ]);
  }
  if (
    patch.nightGenProvider === "LOCAL_OLLAMA" ||
    patch.nightGenProvider === "AZURE_FOUNDRY"
  ) {
    entries.push([SETTING_KEYS.nightGenProvider, patch.nightGenProvider]);
  }
  if (patch.nightGenAzureMode === "STANDARD" || patch.nightGenAzureMode === "BATCH") {
    entries.push([SETTING_KEYS.nightGenAzureMode, patch.nightGenAzureMode]);
  }
  if (typeof patch.geminiFallbackEnabled === "boolean") {
    entries.push([
      SETTING_KEYS.geminiFallbackEnabled,
      patch.geminiFallbackEnabled ? "true" : "false",
    ]);
  }
  if (
    patch.geminiFallbackMode === "FALLBACK_ONLY" ||
    patch.geminiFallbackMode === "PARALLEL_BOOST" ||
    patch.geminiFallbackMode === "GEMINI_PRIMARY"
  ) {
    entries.push([SETTING_KEYS.geminiFallbackMode, patch.geminiFallbackMode]);
  }
  const rateFields: Array<
    [
      keyof Pick<
        SystemSettings,
        | "azureStandardInputPer1M"
        | "azureStandardCachedPer1M"
        | "azureStandardOutputPer1M"
        | "azureBatchInputPer1M"
        | "azureBatchCachedPer1M"
        | "azureBatchOutputPer1M"
      >,
      string
    ]
  > = [
    ["azureStandardInputPer1M", SETTING_KEYS.azureStandardInputPer1M],
    ["azureStandardCachedPer1M", SETTING_KEYS.azureStandardCachedPer1M],
    ["azureStandardOutputPer1M", SETTING_KEYS.azureStandardOutputPer1M],
    ["azureBatchInputPer1M", SETTING_KEYS.azureBatchInputPer1M],
    ["azureBatchCachedPer1M", SETTING_KEYS.azureBatchCachedPer1M],
    ["azureBatchOutputPer1M", SETTING_KEYS.azureBatchOutputPer1M],
  ];
  for (const [prop, settingKey] of rateFields) {
    const val = patch[prop];
    if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
      entries.push([settingKey, String(val)]);
    }
  }

  for (const [key, value] of entries) {
    await prisma.$executeRaw`
      INSERT INTO "SystemSetting" ("key", "value", "updatedAt")
      VALUES (${key}, ${value}, NOW())
      ON CONFLICT ("key") DO UPDATE SET
        "value" = EXCLUDED."value",
        "updatedAt" = NOW()
    `;
  }

  return getSystemSettings();
}
