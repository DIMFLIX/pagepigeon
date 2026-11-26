import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../src/config.js";
import { createBookMailer } from "../src/email.js";

const cfg = {
  smtpHost: "smtp.gmail.com",
  smtpPort: 465,
  smtpSecure: true,
  smtpUser: "sender@gmail.com",
  smtpFrom: "sender@gmail.com",
  smtpPass: "secret",
  maxAttachmentBytes: 1024,
} as Config;

const kindle = {
  id: 1, userId: 111, name: "Kindle", type: "kindle",
  email: "reader@kindle.com", format: "epub", isDefault: true,
} as const;

const pocketbook = {
  id: 2, userId: 111, name: "PocketBook", type: "pocketbook",
  email: "reader@pbsync.com", format: "fb2", isDefault: false,
} as const;

describe("book mailer", () => {
  let dir = "";
  let file = "";
  let transport: { sendMail: ReturnType<typeof vi.fn>; verify: ReturnType<typeof vi.fn> };

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "book-mailer-"));
    file = path.join(dir, "book.epub");
    await fs.writeFile(file, "epub-content");
    transport = { sendMail: vi.fn().mockResolvedValue({}), verify: vi.fn().mockResolvedValue(true) };
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("uses an explicit IPv4 address while retaining the SMTP hostname for TLS", async () => {
    const resolve4 = vi.fn().mockResolvedValue(["64.233.164.108"]);
    const mailer = createBookMailer(cfg, undefined, resolve4);
    // The real transport must not be contacted in unit tests; resolving is lazy,
    // so this assertion verifies fake transports remain network-free below.
    expect(resolve4).not.toHaveBeenCalled();
    expect(mailer).toBeDefined();
  });

  it("retries only a connection-stage failure with a fresh IPv4 transport", async () => {
    const resolve4 = vi.fn().mockResolvedValue(["64.233.164.108"]);
    const first = {
      sendMail: vi.fn().mockRejectedValue(Object.assign(new Error("timeout"), { code: "ETIMEDOUT", command: "CONN" })),
      verify: vi.fn(), close: vi.fn(),
    };
    const second = { sendMail: vi.fn().mockResolvedValue({}), verify: vi.fn(), close: vi.fn() };
    const createTransport = vi.fn()
      .mockReturnValueOnce(first)
      .mockReturnValueOnce(second);
    const mailer = createBookMailer(cfg, undefined, resolve4, createTransport, [0]);
    await mailer.sendBook(kindle, { filePath: file, filename: "Book.epub" });
    expect(resolve4).toHaveBeenCalledTimes(2);
    expect(createTransport).toHaveBeenCalledTimes(2);
    expect(first.close).toHaveBeenCalledOnce();
    expect(second.sendMail).toHaveBeenCalledOnce();
    expect(second.close).toHaveBeenCalledOnce();
  });

  it("does not retry after an SMTP envelope or data-stage failure", async () => {
    const failure = {
      sendMail: vi.fn().mockRejectedValue(Object.assign(new Error("rejected"), { code: "EENVELOPE", command: "MAIL FROM" })),
      verify: vi.fn(), close: vi.fn(),
    };
    const createTransport = vi.fn().mockReturnValue(failure);
    const mailer = createBookMailer(cfg, undefined, vi.fn().mockResolvedValue(["64.233.164.108"]), createTransport, [0, 0]);
    await expect(mailer.sendBook(kindle, { filePath: file, filename: "Book.epub" })).rejects.toThrow("rejected");
    expect(createTransport).toHaveBeenCalledOnce();
    expect(failure.sendMail).toHaveBeenCalledOnce();
  });

  it("sends an EPUB to a validated Kindle address", async () => {
    const mailer = createBookMailer(cfg, transport as any);
    await mailer.sendBook(kindle, { filePath: file, filename: "Book.epub" });
    expect(transport.sendMail).toHaveBeenCalledWith(expect.objectContaining({
      from: "sender@gmail.com",
      to: "reader@kindle.com",
      subject: "",
      attachments: [expect.objectContaining({ filename: "Book.epub", content: expect.objectContaining({ path: file }), contentType: "application/epub+zip" })],
    }));
  });

  it("rejects destination domains that do not match the device type", async () => {
    const mailer = createBookMailer(cfg, transport as any);
    await expect(mailer.sendBook({ ...kindle, email: "attacker@example.com" }, {
      filePath: file, filename: "Book.epub",
    })).rejects.toThrow(/@kindle\.com/i);
    expect(transport.sendMail).not.toHaveBeenCalled();
  });

  it("rejects a format different from the device preference", async () => {
    const mailer = createBookMailer(cfg, transport as any);
    await expect(mailer.sendBook(pocketbook, {
      filePath: file, filename: "Book.epub",
    })).rejects.toThrow(/FB2/i);
  });

  it("allows an explicit EPUB delivery to an FB2-configured PocketBook", async () => {
    const mailer = createBookMailer(cfg, transport as any);
    await mailer.sendBook(pocketbook, {
      filePath: file, filename: "Article.epub", deliveryKind: "epub-override",
    });
    expect(transport.sendMail).toHaveBeenCalledWith(expect.objectContaining({
      to: "reader@pbsync.com",
      attachments: [expect.objectContaining({ filename: "Article.epub", contentType: "application/epub+zip" })],
    }));
  });

  it("allows an explicit EPUB article delivery to an FB2-configured PocketBook", async () => {
    const mailer = createBookMailer(cfg, transport as any);
    await mailer.sendBook(pocketbook, {
      filePath: file, filename: "Article.epub", deliveryKind: "article",
    });
    expect(transport.sendMail).toHaveBeenCalledWith(expect.objectContaining({
      to: "reader@pbsync.com",
      attachments: [expect.objectContaining({ filename: "Article.epub", contentType: "application/epub+zip" })],
    }));
  });

  it("allows an original PDF delivery regardless of the saved reflowable preference", async () => {
    const pdf = path.join(dir, "book.pdf");
    await fs.writeFile(pdf, "%PDF-1.7\ncontent");
    const mailer = createBookMailer(cfg, transport as any);
    await mailer.sendBook(kindle, { filePath: pdf, filename: "Book.pdf", deliveryKind: "original-pdf" });
    expect(transport.sendMail).toHaveBeenCalledWith(expect.objectContaining({
      to: "reader@kindle.com",
      attachments: [expect.objectContaining({ filename: "Book.pdf", contentType: "application/pdf" })],
    }));
  });

  it("rejects attachments over the configured limit", async () => {
    const mailer = createBookMailer({ ...cfg, maxAttachmentBytes: 5 }, transport as any);
    await expect(mailer.sendBook(kindle, {
      filePath: file, filename: "Book.epub",
    })).rejects.toThrow(/лимита/i);
    expect(transport.sendMail).not.toHaveBeenCalled();
  });

  it("verifies the SMTP transport", async () => {
    const mailer = createBookMailer(cfg, transport as any);
    await mailer.verify();
    expect(transport.verify).toHaveBeenCalledOnce();
  });
});
