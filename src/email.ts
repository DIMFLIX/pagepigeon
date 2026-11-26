import dns from "node:dns/promises";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import nodemailer from "nodemailer";
import type { Config } from "./config.js";
import type { ReaderDevice } from "./db.js";
import { assertDeliverableDevice } from "./devices.js";

export type MailTransport = Pick<ReturnType<typeof nodemailer.createTransport>, "sendMail" | "verify"> & {
  close?: () => void;
};

type TransportFactory = (options: Record<string, unknown>) => MailTransport;

export type BookAttachment = {
  filePath: string;
  filename: string;
  size?: number;
  /** Override the saved book preference for a trusted generated or original delivery. */
  deliveryKind?: "article" | "epub-override" | "original-pdf";
};

export type BookMailer = {
  verify(): Promise<void>;
  sendBook(device: ReaderDevice, attachment: BookAttachment): Promise<void>;
};

function contentType(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".epub")) return "application/epub+zip";
  if (lower.endsWith(".fb2")) return "application/x-fictionbook+xml";
  if (lower.endsWith(".pdf")) return "application/pdf";
  throw new Error("Поддерживаются только EPUB, FB2 и PDF");
}

function retryableConnectError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const details = error as Error & { code?: string; command?: string };
  if (details.command === "CONN") return true;
  if (details.command) return false;
  return new Set([
    "EAI_AGAIN", "ENOTFOUND", "ETIMEOUT", "ETIMEDOUT",
    "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH",
  ]).has(details.code ?? "");
}

export function createBookMailer(
  cfg: Config,
  transport?: MailTransport,
  resolve4: (host: string) => Promise<string[]> = dns.resolve4,
  createTransport: TransportFactory = (options) => nodemailer.createTransport(options),
  retryDelaysMs: readonly number[] = [500, 1_500],
): BookMailer {
  const withTransport = async <T>(operation: (smtp: MailTransport) => Promise<T>): Promise<T> => {
    if (transport) return operation(transport);
    let lastError: unknown;
    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
      let smtp: MailTransport | undefined;
      try {
        const addresses = await resolve4(cfg.smtpHost);
        const address = addresses[attempt % Math.max(addresses.length, 1)];
        if (!address) throw Object.assign(new Error("SMTP не имеет доступного IPv4-адреса"), { code: "ENOTFOUND" });
        smtp = createTransport({
          host: address,
          port: cfg.smtpPort,
          secure: cfg.smtpSecure,
          requireTLS: !cfg.smtpSecure,
          tls: { servername: cfg.smtpHost },
          connectionTimeout: 15_000,
          greetingTimeout: 15_000,
          socketTimeout: 30_000,
          disableFileAccess: true,
          disableUrlAccess: true,
          auth: { user: cfg.smtpUser, pass: cfg.smtpPass },
        });
        return await operation(smtp);
      } catch (error) {
        lastError = error;
        if (!retryableConnectError(error) || attempt === retryDelaysMs.length) throw error;
        console.warn("SMTP connection retry", {
          attempt: attempt + 1,
          code: (error as { code?: string }).code ?? "unknown",
        });
        await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt]));
      } finally {
        smtp?.close?.();
      }
    }
    throw lastError;
  };

  return {
    async verify() {
      await withTransport((smtp) => smtp.verify());
    },

    async sendBook(device, attachment) {
      assertDeliverableDevice(device);
      const extension = attachment.filename.split(".").pop()?.toLowerCase();
      const expectedFormat = attachment.deliveryKind === "article" || attachment.deliveryKind === "epub-override"
        ? "epub"
        : attachment.deliveryKind === "original-pdf" ? "pdf" : device.format;
      if (extension !== expectedFormat) {
        throw new Error(`Для этой доставки нужен ${expectedFormat.toUpperCase()}, получен другой формат`);
      }
      const size = attachment.size ?? (await fs.stat(attachment.filePath)).size;
      if (size <= 0) throw new Error("Файл книги пуст");
      if (size > cfg.maxAttachmentBytes) {
        const limitMb = Math.floor(cfg.maxAttachmentBytes / 1024 / 1024);
        throw new Error(`Файл больше лимита доставки ${limitMb} МБ`);
      }

      await withTransport((smtp) => smtp.sendMail({
        from: cfg.smtpFrom,
        to: device.email,
        subject: "",
        text: "Книга отправлена приватным Telegram-ботом.",
        disableFileAccess: true,
        disableUrlAccess: true,
        attachments: [{
          filename: attachment.filename,
          content: createReadStream(attachment.filePath),
          contentType: contentType(attachment.filename),
        }],
      }));
    },
  };
}
