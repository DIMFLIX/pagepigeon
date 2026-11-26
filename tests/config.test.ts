import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

describe("loadConfig", () => {
  const backup = { ...process.env };
  let tempDir = "";

  beforeEach(() => {
    process.env = {
      BOT_TOKEN: "123:abc",
      ALLOWED_IDS: "111,222",
      ADMIN_IDS: "111",
      SEARCH_MODE: "deterministic",
      FLIBUSTA_BASE: "https://flibusta.is",
      SMTP_USER: "sender@gmail.com",
      SMTP_PASS: "app-password",
    };
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "book-bot-config-"));
  });

  afterEach(() => {
    process.env = { ...backup };
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("parses deterministic config with secure defaults", () => {
    const cfg = loadConfig();
    expect(cfg.botToken).toBe("123:abc");
    expect(cfg.allowedIds).toEqual([111, 222]);
    expect(cfg.adminIds).toEqual([111]);
    expect(cfg.searchMode).toBe("deterministic");
    expect(cfg.llmApiKey).toBeUndefined();
    expect(cfg.smtpHost).toBe("smtp.gmail.com");
    expect(cfg.smtpPort).toBe(465);
    expect(cfg.smtpSecure).toBe(true);
    expect(cfg.usageLogEnabled).toBe(false);
    expect(cfg.searchDailyLimit).toBe(0);
    expect(cfg.downloadDailyLimit).toBe(0);
  });

  it("reads secrets from files", () => {
    const tokenFile = path.join(tempDir, "telegram-token");
    const smtpFile = path.join(tempDir, "smtp-password");
    fs.writeFileSync(tokenFile, "file-token\n");
    fs.writeFileSync(smtpFile, "file-password\n");
    delete process.env.BOT_TOKEN;
    delete process.env.SMTP_PASS;
    process.env.BOT_TOKEN_FILE = tokenFile;
    process.env.SMTP_PASS_FILE = smtpFile;

    const cfg = loadConfig();
    expect(cfg.botToken).toBe("file-token");
    expect(cfg.smtpPass).toBe("file-password");
  });

  it("requires a non-empty allowlist", () => {
    delete process.env.ALLOWED_IDS;
    expect(() => loadConfig()).toThrow(/ALLOWED_IDS/i);
  });

  it("rejects malformed IDs and admins outside the allowlist", () => {
    process.env.ALLOWED_IDS = "111,not-a-number";
    expect(() => loadConfig()).toThrow(/Telegram ID/i);

    process.env.ALLOWED_IDS = "111";
    process.env.ADMIN_IDS = "222";
    expect(() => loadConfig()).toThrow(/ALLOWED_IDS/i);
  });

  it("requires all LLM settings only in llm mode", () => {
    process.env.SEARCH_MODE = "llm";
    expect(() => loadConfig()).toThrow(/LLM/i);

    const keyFile = path.join(tempDir, "llm-key");
    fs.writeFileSync(keyFile, "example-key\n");
    process.env.LLM_BASE = "https://openrouter.ai/api/v1";
    process.env.LLM_MODEL = "openai/gpt-4o-mini";
    process.env.LLM_API_KEY_FILE = keyFile;
    const cfg = loadConfig();
    expect(cfg.searchMode).toBe("llm");
    expect(cfg.llmApiKey).toBe("example-key");
    expect(cfg.model).toBe("openai/gpt-4o-mini");
  });

  it("rejects direct and file values for the same secret", () => {
    const tokenFile = path.join(tempDir, "telegram-token");
    fs.writeFileSync(tokenFile, "other-token\n");
    process.env.BOT_TOKEN_FILE = tokenFile;
    expect(() => loadConfig()).toThrow(/either the value or the file/i);
  });

  it("accepts zero as unlimited daily quotas and rejects negative values", () => {
    process.env.SEARCH_DAILY_LIMIT = "0";
    process.env.DOWNLOAD_DAILY_LIMIT = "0";
    const cfg = loadConfig();
    expect(cfg.searchDailyLimit).toBe(0);
    expect(cfg.downloadDailyLimit).toBe(0);

    process.env.SEARCH_DAILY_LIMIT = "-1";
    expect(() => loadConfig()).toThrow(/SEARCH_DAILY_LIMIT/i);
  });

  it("validates numeric limits instead of accepting NaN", () => {
    process.env.RATE_LIMIT_PER_MIN = "many";
    expect(() => loadConfig()).toThrow(/RATE_LIMIT_PER_MIN/i);
  });
});
