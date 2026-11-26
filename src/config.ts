import fs from "node:fs";
import { z } from "zod";

const emptyToUndefined = (value: unknown): unknown => value === "" ? undefined : value;

const Env = z.object({
  BOT_TOKEN: z.preprocess(emptyToUndefined, z.string().optional()),
  BOT_TOKEN_FILE: z.preprocess(emptyToUndefined, z.string().optional()),
  ALLOWED_IDS: z.string().min(1),
  ADMIN_IDS: z.preprocess(emptyToUndefined, z.string().optional()),
  UNLIMITED_IDS: z.preprocess(emptyToUndefined, z.string().optional()),
  SEARCH_MODE: z.enum(["deterministic", "llm"]).default("deterministic"),
  LLM_API_KEY: z.preprocess(emptyToUndefined, z.string().optional()),
  LLM_API_KEY_FILE: z.preprocess(emptyToUndefined, z.string().optional()),
  LLM_BASE: z.preprocess(emptyToUndefined, z.string().url().optional()),
  LLM_MODEL: z.preprocess(emptyToUndefined, z.string().optional()),
  MODEL: z.preprocess(emptyToUndefined, z.string().optional()),
  FLIBUSTA_BASE: z.string().url(),
  FLIBUSTA_FALLBACK_BASE: z.preprocess(emptyToUndefined, z.string().url().optional()),
  FLIBUSTA_PROXY: z.preprocess(emptyToUndefined, z.string().optional()),
  ROYALLIB_BASE: z.preprocess(emptyToUndefined, z.string().url().optional()),
  SMTP_HOST: z.string().min(1).default("smtp.gmail.com"),
  SMTP_PORT: z.string().optional(),
  SMTP_SECURE: z.enum(["true", "false"]).optional(),
  SMTP_USER: z.string().email(),
  SMTP_FROM: z.preprocess(emptyToUndefined, z.string().email().optional()),
  SMTP_PASS: z.preprocess(emptyToUndefined, z.string().optional()),
  SMTP_PASS_FILE: z.preprocess(emptyToUndefined, z.string().optional()),
  MAX_ATTACHMENT_BYTES: z.string().optional(),
  MAX_SOURCE_BYTES: z.string().optional(),
  CONVERTER_TIMEOUT_SECONDS: z.string().optional(),
  CONVERTER_QUEUE_SIZE: z.string().optional(),
  RATE_LIMIT_PER_MIN: z.string().optional(),
  LOG_TTL_DAYS: z.string().optional(),
  SEARCH_CACHE_TTL_SEC: z.string().optional(),
  SEARCH_CACHE_MAX: z.string().optional(),
  MAX_QUERY_LEN: z.string().optional(),
  DOWNLOAD_DAILY_LIMIT: z.string().optional(),
  SEARCH_DAILY_LIMIT: z.string().optional(),
  USAGE_LOG_ENABLED: z.enum(["true", "false"]).default("false"),
});

export type SearchMode = "deterministic" | "llm";

export type Config = {
  botToken: string;
  allowedIds: number[];
  adminIds: number[];
  searchMode: SearchMode;
  llmApiKey?: string;
  llmBase?: string;
  model?: string;
  flibustaBase: string;
  flibustaFallbackBase?: string;
  flibustaProxy?: string;
  royallibBase?: string;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  smtpUser: string;
  smtpFrom: string;
  smtpPass: string;
  maxAttachmentBytes: number;
  maxSourceBytes: number;
  converterTimeoutSeconds: number;
  converterQueueSize: number;
  rateLimitPerMin: number;
  logTtlDays?: number;
  searchCacheTtlSec: number;
  searchCacheMax: number;
  maxQueryLen: number;
  unlimitedIds: number[];
  downloadDailyLimit: number;
  searchDailyLimit: number;
  usageLogEnabled: boolean;
};

function readSecret(label: string, direct?: string, file?: string, required = true): string | undefined {
  if (direct && file) throw new Error(`${label}: set either the value or the file, not both`);
  let value = direct?.trim();
  if (file) {
    try {
      value = fs.readFileSync(file, "utf8").trim();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`${label}: cannot read secret file: ${message}`);
    }
  }
  if (!value && required) throw new Error(`${label}: value is required`);
  return value || undefined;
}

function parseIds(label: string, value: string | undefined, required = false): number[] {
  if (!value?.trim()) {
    if (required) throw new Error(`${label}: at least one Telegram ID is required`);
    return [];
  }
  const ids = value.split(",").map((part) => {
    const item = part.trim();
    if (!/^\d+$/.test(item)) throw new Error(`${label}: invalid Telegram ID "${item}"`);
    const id = Number(item);
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`${label}: invalid Telegram ID "${item}"`);
    return id;
  });
  return [...new Set(ids)];
}

function positiveInt(label: string, value: string | undefined, fallback: number, max: number): number {
  const parsed = value === undefined || value === "" ? fallback : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > max) {
    throw new Error(`${label}: expected an integer between 1 and ${max}`);
  }
  return parsed;
}

function nonnegativeInt(label: string, value: string | undefined, fallback: number, max: number): number {
  const parsed = value === undefined || value === "" ? fallback : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > max) {
    throw new Error(`${label}: expected an integer between 0 and ${max}`);
  }
  return parsed;
}

function optionalPositiveInt(label: string, value: string | undefined, max: number): number | undefined {
  if (value === undefined || value === "") return undefined;
  return positiveInt(label, value, 1, max);
}

function assertSubset(label: string, ids: number[], allowedIds: number[]): void {
  const unknown = ids.filter((id) => !allowedIds.includes(id));
  if (unknown.length) throw new Error(`${label}: IDs must also be present in ALLOWED_IDS`);
}

export function loadConfig(): Config {
  const e = Env.parse(process.env);
  const allowedIds = parseIds("ALLOWED_IDS", e.ALLOWED_IDS, true);
  const adminIds = parseIds("ADMIN_IDS", e.ADMIN_IDS);
  const unlimitedIds = parseIds("UNLIMITED_IDS", e.UNLIMITED_IDS);
  assertSubset("ADMIN_IDS", adminIds, allowedIds);
  assertSubset("UNLIMITED_IDS", unlimitedIds, allowedIds);

  const botToken = readSecret("BOT_TOKEN", e.BOT_TOKEN, e.BOT_TOKEN_FILE, true)!;
  const smtpPass = readSecret("SMTP_PASS", e.SMTP_PASS, e.SMTP_PASS_FILE, true)!;
  const llmApiKey = readSecret("LLM_API_KEY", e.LLM_API_KEY, e.LLM_API_KEY_FILE, e.SEARCH_MODE === "llm");
  const model = e.LLM_MODEL ?? e.MODEL;
  if (e.SEARCH_MODE === "llm" && (!e.LLM_BASE || !model)) {
    throw new Error("SEARCH_MODE=llm requires LLM_BASE, LLM_MODEL and an LLM API key");
  }

  const smtpPort = positiveInt("SMTP_PORT", e.SMTP_PORT, 465, 65535);
  const smtpSecure = e.SMTP_SECURE ? e.SMTP_SECURE === "true" : smtpPort === 465;

  return {
    botToken,
    allowedIds,
    adminIds,
    unlimitedIds,
    searchMode: e.SEARCH_MODE,
    llmApiKey,
    llmBase: e.LLM_BASE,
    model,
    flibustaBase: e.FLIBUSTA_BASE,
    flibustaFallbackBase: e.FLIBUSTA_FALLBACK_BASE,
    flibustaProxy: e.FLIBUSTA_PROXY,
    royallibBase: e.ROYALLIB_BASE,
    smtpHost: e.SMTP_HOST,
    smtpPort,
    smtpSecure,
    smtpUser: e.SMTP_USER,
    smtpFrom: e.SMTP_FROM ?? e.SMTP_USER,
    smtpPass,
    maxAttachmentBytes: positiveInt("MAX_ATTACHMENT_BYTES", e.MAX_ATTACHMENT_BYTES, 17 * 1024 * 1024, 24 * 1024 * 1024),
    maxSourceBytes: positiveInt("MAX_SOURCE_BYTES", e.MAX_SOURCE_BYTES, 32 * 1024 * 1024, 64 * 1024 * 1024),
    converterTimeoutSeconds: positiveInt("CONVERTER_TIMEOUT_SECONDS", e.CONVERTER_TIMEOUT_SECONDS, 120, 600),
    converterQueueSize: positiveInt("CONVERTER_QUEUE_SIZE", e.CONVERTER_QUEUE_SIZE, 8, 32),
    rateLimitPerMin: positiveInt("RATE_LIMIT_PER_MIN", e.RATE_LIMIT_PER_MIN, 20, 1000),
    logTtlDays: optionalPositiveInt("LOG_TTL_DAYS", e.LOG_TTL_DAYS, 3650),
    searchCacheTtlSec: positiveInt("SEARCH_CACHE_TTL_SEC", e.SEARCH_CACHE_TTL_SEC, 21600, 604800),
    searchCacheMax: positiveInt("SEARCH_CACHE_MAX", e.SEARCH_CACHE_MAX, 2000, 100000),
    maxQueryLen: positiveInt("MAX_QUERY_LEN", e.MAX_QUERY_LEN, 100, 1000),
    downloadDailyLimit: nonnegativeInt("DOWNLOAD_DAILY_LIMIT", e.DOWNLOAD_DAILY_LIMIT, 0, 10000),
    searchDailyLimit: nonnegativeInt("SEARCH_DAILY_LIMIT", e.SEARCH_DAILY_LIMIT, 0, 10000),
    usageLogEnabled: e.USAGE_LOG_ENABLED === "true",
  };
}
