import { describe, it, expect, vi } from "vitest";
import { createBotHandlers } from "../src/bot.js";
import { createDb } from "../src/db.js";
import { HabrArticleError } from "../src/habr.js";

const mkOrchestrator = (books: any[]) => ({
  search: vi.fn().mockResolvedValue({ books, degraded: false }),
});
const mkAnalytics = () => ({
  logSearch: vi.fn(), logDownload: vi.fn(), report: vi.fn().mockReturnValue("REPORT"),
  countSince: vi.fn().mockReturnValue(0),
});
const mkDownloader = () => ({
  fetchThen: vi.fn().mockImplementation(async (url: string, filename: string, onf: any) => {
    // Create a fake file in a location that exists
    const fakeFile = "./tmp-fake-test-file.fb2";
    // Create the file if it doesn't exist
    const fs = await import("node:fs/promises");
    await fs.writeFile(fakeFile, "fake content");
    try {
      await onf(fakeFile);
      return { size: 1024 };
    } finally {
      // Clean up
      await fs.unlink(fakeFile).catch(() => {});
    }
  }),
});
const mkFlibusta = () => ({
  searchBooks: vi.fn(), downloadUrl: vi.fn().mockReturnValue("https://flibusta.is/b/1/fb2"),
});
const mkMessenger = () => ({
  send: vi.fn().mockResolvedValue({ chatId: 111, msgId: 500 }),
  edit: vi.fn().mockResolvedValue(undefined),
  delete: vi.fn().mockResolvedValue(undefined),
});

const mkHabr = () => ({
  fetchArticle: vi.fn().mockResolvedValue({
    sourceUrl: "https://habr.com/ru/articles/123456/",
    title: "Статья Habr",
    author: "alice",
    publishedAt: "2026-11-23T09:30:00.000Z",
    language: "ru",
    contentXhtml: "<p>Достаточно длинный текст статьи для электронной книги.</p>",
    images: [],
  }),
  withEpub: vi.fn().mockImplementation(async (_article: any, use: any) => {
    const fs = await import("node:fs/promises");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "habr-handler-test-"));
    const file = path.join(dir, "Статья Habr.epub");
    await fs.writeFile(file, "epub");
    try { return await use(file, "Статья Habr.epub", 4); }
    finally { await fs.rm(dir, { recursive: true, force: true }); }
  }),
});

const mkWeb = () => ({
  fetchArticle: vi.fn().mockResolvedValue({
    sourceUrl: "https://example.com/blog/story",
    title: "Обычная веб-статья",
    author: "author",
    language: "ru",
    contentXhtml: "<p>Достаточно длинный текст обычной веб-страницы для электронной книги.</p>",
    images: [],
  }),
  withEpub: vi.fn().mockImplementation(async (_article: any, use: any) => {
    const fs = await import("node:fs/promises");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "web-handler-test-"));
    const file = path.join(dir, "Обычная веб-статья.epub");
    await fs.writeFile(file, "epub");
    try { return await use(file, "Обычная веб-статья.epub", 4); }
    finally { await fs.rm(dir, { recursive: true, force: true }); }
  }),
});

function mkCtx(extra: any = {}) {
  return {
    from: { id: 111 },
    chat: { type: "private" },
    message: { text: "конан дойл шерлок", chat: { type: "private" } },
    reply: vi.fn().mockResolvedValue(undefined),
    replyWithPhoto: vi.fn().mockResolvedValue(undefined),
    replyWithDocument: vi.fn().mockResolvedValue(undefined),
    callbackQuery: { data: "" },
    answerCallbackQuery: vi.fn().mockResolvedValue(undefined),
    editMessageText: vi.fn().mockResolvedValue(undefined),
    ...extra,
  };
}

describe("bot handlers", () => {
  const cfg = {
    botToken: "t", allowedIds: [111, 222], adminIds: [111],
    rateLimitPerMin: 20, flibustaBase: "https://flibusta.is", maxQueryLen: 200,
    unlimitedIds: [], downloadDailyLimit: 5, searchDailyLimit: 20,
  } as any;

  it("silently ignores users outside the allowlist", async () => {
    const o = mkOrchestrator([]);
    const a = mkAnalytics();
    const h = createBotHandlers(cfg as any, o as any, a as any, mkDownloader() as any, mkFlibusta() as any);
    const ctx = mkCtx({ from: { id: 999 } });
    await h.onText(ctx);
    await h.idle();
    expect(ctx.reply).not.toHaveBeenCalled();
    expect(o.search).not.toHaveBeenCalled();
    expect(a.logSearch).not.toHaveBeenCalled();
  });

  it("silently ignores non-private chats", async () => {
    const o = mkOrchestrator([]);
    const h = createBotHandlers(cfg as any, o as any, mkAnalytics() as any, mkDownloader() as any, mkFlibusta() as any);
    const ctx = mkCtx({ chat: { type: "group" }, message: { text: "книга", chat: { type: "group" } } });
    await h.onText(ctx);
    expect(ctx.reply).not.toHaveBeenCalled();
    expect(o.search).not.toHaveBeenCalled();
  });

  it("zero daily quotas disable search limiting", async () => {
    const books = [{ title: "Шерлок", author: "Конан Дойль", formats: ["epub"], downloads: [] }];
    const o = mkOrchestrator(books);
    const a = mkAnalytics(); a.countSince.mockReturnValue(1_000_000);
    const h = createBotHandlers({ ...cfg, searchDailyLimit: 0, downloadDailyLimit: 0 } as any, o as any, a as any, mkDownloader() as any, mkFlibusta() as any);
    const ctx = mkCtx();
    await h.onText(ctx);
    await h.idle();
    expect(o.search).toHaveBeenCalled();
  });

  it("onText: блокирует поиск при дневном лимите", async () => {
    const o = mkOrchestrator([]);
    const a = mkAnalytics(); a.countSince.mockReturnValue(20);
    const h = createBotHandlers(cfg as any, o as any, a as any, mkDownloader() as any, mkFlibusta() as any);
    const ctx = mkCtx({ from: { id: 222 } });
    await h.onText(ctx);
    await h.idle();
    expect(o.search).not.toHaveBeenCalled();
    expect(ctx.reply).toHaveBeenCalled();
  });

  it("onText: безлимитный юзер обходит лимит поиска", async () => {
    const books = [{ title: "Шерлок", author: "Конан Дойль", formats: ["fb2"], downloads: [{ link: "/b/1/fb2", format: "fb2" }] }];
    const o = mkOrchestrator(books);
    const a = mkAnalytics(); a.countSince.mockReturnValue(20);
    const cfgU = { ...cfg, unlimitedIds: [222] };
    const h = createBotHandlers(cfgU as any, o as any, a as any, mkDownloader() as any, mkFlibusta() as any);
    const ctx = mkCtx({ from: { id: 222 } });
    await h.onText(ctx);
    await h.idle();
    expect(o.search).toHaveBeenCalledWith("конан дойл шерлок", expect.any(Number), expect.any(Function));
  });

  it("onFmtCallback: блокирует скачивание при дневном лимите", async () => {
    const books = [{ title: "Шерлок", author: "Конан Дойль", book_id: 1, formats: ["fb2"], downloads: [{ link: "/b/1/fb2", format: "fb2" }] }];
    const a = mkAnalytics(); a.countSince.mockReturnValue(5);
    const d = mkDownloader();
    const h = createBotHandlers(cfg as any, mkOrchestrator(books) as any, a as any, d as any, mkFlibusta() as any);
    (h as any).lastResults.set(222, books);
    const ctx = mkCtx({ from: { id: 222 }, callbackQuery: { data: "fmt:0:fb2" } });
    await h.onCallback(ctx);
    await h.idle();
    expect(d.fetchThen).not.toHaveBeenCalled();
    expect(ctx.reply).toHaveBeenCalled();
  });

  it("recognizes a Habr URL before search/logging and asks for an owned device", async () => {
    const db = createDb(":memory:");
    try {
      db.addDevice({ userId: 111, name: "Kindle", type: "kindle", email: "reader@kindle.com", format: "epub" });
      const o = mkOrchestrator([]);
      const a = mkAnalytics();
      const m = mkMessenger();
      const habr = mkHabr();
      const h = createBotHandlers(cfg as any, o as any, a as any, mkDownloader() as any, mkFlibusta() as any, m as any, undefined, db, undefined, habr as any);
      const ctx = mkCtx({ message: { text: "https://m.habr.com/ru/articles/123456/?utm_source=tg#comments", chat: { type: "private" } } });

      await h.onText(ctx);
      await h.idle();

      expect(habr.fetchArticle).toHaveBeenCalledWith("https://m.habr.com/ru/articles/123456/");
      expect(o.search).not.toHaveBeenCalled();
      expect(a.logSearch).not.toHaveBeenCalled();
      expect(m.edit).toHaveBeenCalledWith(
        { chatId: 111, msgId: 500 },
        expect.stringContaining("Куда отправить EPUB"),
        expect.objectContaining({ reply_markup: expect.anything() }),
      );
      expect(h.pendingArticles.get(111)?.article.title).toBe("Статья Habr");
    } finally {
      db.close();
    }
  });

  it("recognizes a general HTTPS article before book search and uses the shared article flow", async () => {
    const db = createDb(":memory:");
    try {
      db.addDevice({ userId: 111, name: "Kindle", type: "kindle", email: "reader@kindle.com", format: "epub" });
      const o = mkOrchestrator([]);
      const a = mkAnalytics();
      const m = mkMessenger();
      const web = mkWeb();
      const h = createBotHandlers(cfg as any, o as any, a as any, mkDownloader() as any, mkFlibusta() as any, m as any, undefined, db, undefined, mkHabr() as any, web as any);
      await h.onText(mkCtx({ message: { text: "https://example.com/blog/story", chat: { type: "private" } } }));
      await h.idle();
      expect(web.fetchArticle).toHaveBeenCalledWith("https://example.com/blog/story");
      expect(o.search).not.toHaveBeenCalled();
      expect(a.logSearch).not.toHaveBeenCalled();
      expect(h.pendingArticles.get(111)?.article.title).toBe("Обычная веб-статья");
    } finally {
      db.close();
    }
  });

  it("directs a Habr user without devices to /settings without fetching or searching", async () => {
    const db = createDb(":memory:");
    try {
      const o = mkOrchestrator([]);
      const habr = mkHabr();
      const h = createBotHandlers(cfg as any, o as any, mkAnalytics() as any, mkDownloader() as any, mkFlibusta() as any, undefined, undefined, db, undefined, habr as any);
      const ctx = mkCtx({ message: { text: "https://habr.com/ru/articles/123456/", chat: { type: "private" } } });
      await h.onText(ctx);
      await h.idle();
      expect(ctx.reply).toHaveBeenCalledWith(expect.stringContaining("/settings"));
      expect(habr.fetchArticle).not.toHaveBeenCalled();
      expect(o.search).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  it("reports a changed/denied Habr page and does not offer delivery", async () => {
    const db = createDb(":memory:");
    try {
      db.addDevice({ userId: 111, name: "Kindle", type: "kindle", email: "reader@kindle.com", format: "epub" });
      const m = mkMessenger();
      const habr = mkHabr();
      habr.fetchArticle.mockRejectedValue(new HabrArticleError("markup", "markup"));
      const h = createBotHandlers(cfg as any, mkOrchestrator([]) as any, mkAnalytics() as any, mkDownloader() as any, mkFlibusta() as any, m as any, undefined, db, undefined, habr as any);
      await h.onText(mkCtx({ message: { text: "https://habr.com/ru/articles/123456/", chat: { type: "private" } } }));
      await h.idle();
      expect(m.edit).toHaveBeenCalledWith({ chatId: 111, msgId: 500 }, expect.stringContaining("Не удалось разобрать"));
      expect(h.pendingArticles.has(111)).toBe(false);
    } finally {
      db.close();
    }
  });

  it.each([
    { type: "kindle", email: "reader@kindle.com", format: "epub" },
    { type: "pocketbook", email: "reader@pbsync.com", format: "fb2" },
  ] as const)("delivers an article as EPUB to selected $type", async (target) => {
    const db = createDb(":memory:");
    try {
      const device = db.addDevice({ userId: 111, name: target.type, ...target });
      const mailer = { verify: vi.fn(), sendBook: vi.fn().mockResolvedValue(undefined) };
      const m = mkMessenger();
      const habr = mkHabr();
      const h = createBotHandlers(cfg as any, mkOrchestrator([]) as any, mkAnalytics() as any, mkDownloader() as any, mkFlibusta() as any, m as any, undefined, db, mailer as any, habr as any);
      const articleCtx = mkCtx({ message: { text: "https://habr.com/ru/articles/123456/", chat: { type: "private" } } });
      await h.onText(articleCtx);
      await h.idle();
      const requestId = h.pendingArticles.get(111)!.id;
      const callbackCtx = mkCtx({ callbackQuery: { data: `sendarticle:${requestId}:${device.id}` } });

      await h.onCallback(callbackCtx);
      await h.idle();

      expect(mailer.sendBook).toHaveBeenCalledWith(
        expect.objectContaining({ id: device.id, userId: 111, format: target.format }),
        expect.objectContaining({ filename: "Статья Habr.epub", deliveryKind: "article" }),
      );
      expect(habr.withEpub).toHaveBeenCalledOnce();
      expect(h.pendingArticles.has(111)).toBe(false);
      expect(m.edit).toHaveBeenCalledWith({ chatId: 111, msgId: 500 }, expect.stringContaining("в EPUB"));
    } finally {
      db.close();
    }
  });

  it("does not deliver an article through a forged callback selecting another owner's device", async () => {
    const db = createDb(":memory:");
    try {
      db.addDevice({ userId: 111, name: "Own Kindle", type: "kindle", email: "own@kindle.com", format: "epub" });
      const foreign = db.addDevice({ userId: 222, name: "Foreign Kindle", type: "kindle", email: "foreign@kindle.com", format: "epub" });
      const mailer = { verify: vi.fn(), sendBook: vi.fn().mockResolvedValue(undefined) };
      const habr = mkHabr();
      const h = createBotHandlers(cfg as any, mkOrchestrator([]) as any, mkAnalytics() as any, mkDownloader() as any, mkFlibusta() as any, undefined, undefined, db, mailer as any, habr as any);
      await h.onText(mkCtx({ message: { text: "https://habr.com/ru/articles/123456/", chat: { type: "private" } } }));
      await h.idle();
      const requestId = h.pendingArticles.get(111)!.id;
      await h.onCallback(mkCtx({ callbackQuery: { data: `sendarticle:${requestId}:${foreign.id}` } }));
      await h.idle();
      expect(mailer.sendBook).not.toHaveBeenCalled();
      expect(habr.withEpub).not.toHaveBeenCalled();
      expect(h.pendingArticles.has(111)).toBe(true);
    } finally {
      db.close();
    }
  });

  it("rejects another allowed user's article request id and stale callbacks", async () => {
    const db = createDb(":memory:");
    try {
      const own = db.addDevice({ userId: 111, name: "Kindle", type: "kindle", email: "own@kindle.com", format: "epub" });
      db.addDevice({ userId: 222, name: "Other", type: "kindle", email: "other@kindle.com", format: "epub" });
      const mailer = { verify: vi.fn(), sendBook: vi.fn() };
      const h = createBotHandlers(cfg as any, mkOrchestrator([]) as any, mkAnalytics() as any, mkDownloader() as any, mkFlibusta() as any, undefined, undefined, db, mailer as any, mkHabr() as any);
      (h.pendingArticles as Map<number, any>).set(222, { id: "foreign", article: (mkHabr().fetchArticle as any)(), createdAt: Date.now() });
      const ctx = mkCtx({ callbackQuery: { data: `sendarticle:foreign:${own.id}` } });
      await h.onCallback(ctx);
      expect(ctx.reply).toHaveBeenCalledWith(expect.stringContaining("устарела"));
      expect(mailer.sendBook).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  it("onText: searches and replies with book list", async () => {
    const books = [{ title: "Шерлок", author: "Конан Дойль", formats: ["fb2"], downloads: [{ link: "/b/1/fb2", format: "fb2" }] }];
    const o = mkOrchestrator(books);
    const a = mkAnalytics();
    const h = createBotHandlers(cfg as any, o as any, a as any, mkDownloader() as any, mkFlibusta() as any);
    const ctx = mkCtx();
    await h.onText(ctx);
    await h.idle();
    expect(o.search).toHaveBeenCalledWith("конан дойл шерлок", expect.any(Number), expect.any(Function));
    expect(a.logSearch).toHaveBeenCalledWith(111, "конан дойл шерлок");
    expect(ctx.reply).toHaveBeenCalled();
  });

  it("onBookCallback: shows formats", async () => {
    const books = [{ title: "Шерлок", formats: ["fb2", "epub"], downloads: [{ link: "/b/1/fb2", format: "fb2" }, { link: "/b/1/epub", format: "epub" }] }];
    const o = mkOrchestrator(books);
    const h = createBotHandlers(cfg as any, o as any, mkAnalytics() as any, mkDownloader() as any, mkFlibusta() as any);
    const ctx = mkCtx({ callbackQuery: { data: "book:0" } });
    // simulate a saved search result
    (h as any).lastResults.set(111, books);
    await h.onCallback(ctx);
    expect(ctx.editMessageText).toHaveBeenCalled();
  });

  it("onFmtCallback: downloads and logs", async () => {
    const books = [{ title: "Шерлок", author: "Конан Дойль", book_id: 1, formats: ["fb2"], downloads: [{ link: "/b/1/fb2", format: "fb2" }] }];
    const o = mkOrchestrator(books);
    const a = mkAnalytics();
    const d = mkDownloader();
    const fl = mkFlibusta();
    const h = createBotHandlers(cfg as any, o as any, a as any, d as any, fl as any);
    (h as any).lastResults.set(111, books);
    const ctx = mkCtx({ callbackQuery: { data: "fmt:0:fb2" } });
    await h.onCallback(ctx);
    await h.idle();
    expect(fl.downloadUrl).toHaveBeenCalled();
    expect(d.fetchThen).toHaveBeenCalled();
    expect(ctx.replyWithDocument).toHaveBeenCalled();
    expect(a.logDownload).toHaveBeenCalled();
  });

  it("onFmtCallback: отбрасывает повторный клик, пока файл качается", async () => {
    const books = [{ title: "Шерлок", author: "Конан Дойль", book_id: 1, formats: ["fb2"], downloads: [{ link: "/b/1/fb2", format: "fb2" }] }];
    const fl = mkFlibusta();
    let resolveFirst: () => void = () => {};
    const pending = new Promise<void>((r) => { resolveFirst = r; });
    let calls = 0;
    const d = {
      fetchThen: vi.fn().mockImplementation(async (_url: string, _filename: string, onf: any) => {
        calls++;
        if (calls === 1) await pending; // first click hangs until we resolve
        const fs = await import("node:fs/promises");
        const f = "./tmp-fake-test-file.fb2";
        await fs.writeFile(f, "x");
        try { await onf(f); } finally { await fs.unlink(f).catch(() => {}); }
        return { size: 1024 };
      }),
    };
    const h = createBotHandlers(cfg as any, mkOrchestrator(books) as any, mkAnalytics() as any, d as any, fl as any);
    (h as any).lastResults.set(111, books);

    h.onCallback(mkCtx({ callbackQuery: { data: "fmt:0:fb2" } }));
    await new Promise((r) => setImmediate(r)); // let the first click reach the hanging await

    const ctx2 = mkCtx({ callbackQuery: { data: "fmt:0:fb2" } });
    await h.onCallback(ctx2);
    expect(d.fetchThen).toHaveBeenCalledTimes(1);
    expect(ctx2.reply).toHaveBeenCalled();
    expect(ctx2.replyWithDocument).not.toHaveBeenCalled();

    resolveFirst();
    await h.idle();
  });

  it("onFmtCallback: блокирует повторное скачивание сразу после успешного (кулдаун)", async () => {
    const books = [{ title: "Шерлок", author: "Конан Дойль", book_id: 1, formats: ["fb2"], downloads: [{ link: "/b/1/fb2", format: "fb2" }] }];
    const fl = mkFlibusta();
    const d = mkDownloader();
    const a = mkAnalytics();
    const h = createBotHandlers(cfg as any, mkOrchestrator(books) as any, a as any, d as any, fl as any);
    (h as any).lastResults.set(111, books);

    await h.onCallback(mkCtx({ callbackQuery: { data: "fmt:0:fb2" } })); // start the background download
    await h.idle(); // download finished, cooldown armed, inflight cleared
    const ctx2 = mkCtx({ callbackQuery: { data: "fmt:0:fb2" } });
    await h.onCallback(ctx2); // within the cooldown -> rejected
    expect(d.fetchThen).toHaveBeenCalledTimes(1);
    expect(ctx2.reply).toHaveBeenCalled();
    expect(ctx2.replyWithDocument).not.toHaveBeenCalled();
  });

  it("onText: отвергает слишком длинный запрос без поиска", async () => {
    const o = mkOrchestrator([]);
    const a = mkAnalytics();
    const h = createBotHandlers(cfg as any, o as any, a as any, mkDownloader() as any, mkFlibusta() as any);
    const ctx = mkCtx({ message: { text: "а".repeat(300) } });
    await h.onText(ctx);
    expect(o.search).not.toHaveBeenCalled();
    expect(a.logSearch).not.toHaveBeenCalled();
    expect(ctx.reply).toHaveBeenCalled();
  });

  it("runDownload: send → edit(прогресс) → edit(Отправляю) → delete на успехе", async () => {
    const books = [{ title: "Шерлок", author: "Конан Дойль", book_id: 1, formats: ["fb2"], downloads: [{ link: "/b/1/fb2", format: "fb2" }] }];
    const m = mkMessenger();
    // a downloader that actually drives onProgress with a growing downloaded.
    const d = {
      fetchThen: vi.fn().mockImplementation(async (_url: string, _filename: string, onf: any, _fmt: string, onProgress: any) => {
        onProgress?.({ downloaded: 3, total: 5 });
        onProgress?.({ downloaded: 5, total: 5 });
        const fs = await import("node:fs/promises");
        const f = "./tmp-fake-test-file.fb2";
        await fs.writeFile(f, "x");
        try { await onf(f); } finally { await fs.unlink(f).catch(() => {}); }
        return { size: 5 };
      }),
    };
    const h = createBotHandlers(cfg as any, mkOrchestrator(books) as any, mkAnalytics() as any, d as any, mkFlibusta() as any, m as any);
    (h as any).lastResults.set(111, books);
    const ctx = mkCtx({ callbackQuery: { data: "fmt:0:fb2" } });
    await h.onCallback(ctx);
    await h.idle();
    expect(m.send).toHaveBeenCalledWith(111, expect.stringContaining("Шерлок"));
    // progress edits the status to "Downloaded …%"
    expect(m.edit).toHaveBeenCalledWith({ chatId: 111, msgId: 500 }, expect.stringMatching(/^Скачано \d+% /));
    // before sending the document — "Sending…"
    expect(m.edit).toHaveBeenCalledWith({ chatId: 111, msgId: 500 }, "Отправляю…");
    expect(ctx.replyWithDocument).toHaveBeenCalled();
    // success — status deleted
    expect(m.delete).toHaveBeenCalledWith({ chatId: 111, msgId: 500 });
  });

  it("runDownload: на ошибке правит статус на текст ошибки (без delete)", async () => {
    const books = [{ title: "Шерлок", book_id: 1, formats: ["fb2"], downloads: [{ link: "/b/1/fb2", format: "fb2" }] }];
    const m = mkMessenger();
    const d = { fetchThen: vi.fn().mockRejectedValue(new Error("upstream 500")) };
    const h = createBotHandlers(cfg as any, mkOrchestrator(books) as any, mkAnalytics() as any, d as any, mkFlibusta() as any, m as any);
    (h as any).lastResults.set(111, books);
    const ctx = mkCtx({ callbackQuery: { data: "fmt:0:fb2" } });
    await h.onCallback(ctx);
    await h.idle();
    expect(m.send).toHaveBeenCalled();
    expect(m.edit).toHaveBeenCalledWith({ chatId: 111, msgId: 500 }, "Не удалось скачать. Попробуй другой формат.");
    expect(m.delete).not.toHaveBeenCalled();
    expect(ctx.replyWithDocument).not.toHaveBeenCalled();
  });

  it("runSearch: быстрый путь (кэш/быстрый промах) — без статус-сообщения, только reply", async () => {
    const books = [{ title: "Шерлок", author: "Конан Дойль", formats: ["fb2"], downloads: [] }];
    const m = mkMessenger();
    const o = mkOrchestrator(books); // resolves instantly — the lazy timer has no time to fire
    const h = createBotHandlers(cfg as any, o as any, mkAnalytics() as any, mkDownloader() as any, mkFlibusta() as any, m as any);
    const ctx = mkCtx();
    await h.onText(ctx);
    await h.idle();
    expect(m.send).not.toHaveBeenCalled();
    expect(ctx.reply).toHaveBeenCalled();
  });

  it("runSearch: медленный путь — send статуса, edit на смену фазы, финальный edit списком", async () => {
    const books = [{ title: "Шерлок", author: "Конан Дойль", formats: ["fb2"], downloads: [] }];
    const m = mkMessenger();
    const o = {
      search: vi.fn().mockImplementation(async (_q: string, _n: number, onProgress: any) => {
        onProgress?.({ kind: "parsing" });
        await new Promise((r) => setTimeout(r, 750)); // > 700 ms → the lazy status gets created
        onProgress?.({ kind: "searching" });
        return { books, degraded: false };
      }),
    };
    const h = createBotHandlers(cfg as any, o as any, mkAnalytics() as any, mkDownloader() as any, mkFlibusta() as any, m as any);
    const ctx = mkCtx();
    await h.onText(ctx);
    await h.idle();
    // status created with the first phase
    expect(m.send).toHaveBeenCalledWith(111, "Разбираю запрос…");
    // a phase change edits the status
    expect(m.edit).toHaveBeenCalledWith({ chatId: 111, msgId: 500 }, "Ищу у себя в библиотеке…");
    // the final edit replaces the status with the book list (with keyboard)
    expect(m.edit).toHaveBeenCalledWith({ chatId: 111, msgId: 500 }, expect.any(String), expect.objectContaining({ parse_mode: "HTML" }));
    // no separate reply — the list went into the same message
    expect(ctx.reply).not.toHaveBeenCalled();
  });

  it("runSearch: lowRelevance → пометка «по приближению» в выдаче", async () => {
    const books = [{ title: "Чужая Книга", author: "Неизвестный", formats: ["fb2"], downloads: [] }];
    const m = mkMessenger();
    const o = {
      search: vi.fn().mockImplementation(async (_q: string, _n: number, onProgress: any) => {
        onProgress?.({ kind: "parsing" });
        await new Promise((r) => setTimeout(r, 750));
        onProgress?.({ kind: "searching" });
        return { books, degraded: false, lowRelevance: true };
      }),
    };
    const h = createBotHandlers(cfg as any, o as any, mkAnalytics() as any, mkDownloader() as any, mkFlibusta() as any, m as any);
    const ctx = mkCtx();
    await h.onText(ctx);
    await h.idle();
    expect(m.edit).toHaveBeenCalledWith({ chatId: 111, msgId: 500 }, expect.stringContaining("похожие"), expect.objectContaining({ parse_mode: "HTML" }));
  });

  it("/settings adds a Kindle through the private wizard", async () => {
    const db = createDb(":memory:");
    try {
      const h = createBotHandlers(cfg as any, mkOrchestrator([]) as any, mkAnalytics() as any, mkDownloader() as any, mkFlibusta() as any, undefined, undefined, db);
      const settings = mkCtx({ message: { text: "/settings", chat: { type: "private" } } });
      await h.onSettings(settings);
      expect(settings.reply).toHaveBeenCalledWith(expect.stringContaining("не добавлены"), expect.any(Object));

      await h.onCallback(mkCtx({ callbackQuery: { data: "device:add-type:kindle" } }));
      await h.onText(mkCtx({ message: { text: "Мой Kindle", chat: { type: "private" } } }));
      await h.onText(mkCtx({ message: { text: "Reader@Kindle.com", chat: { type: "private" } } }));

      expect(db.listDevices(111)).toEqual([
        expect.objectContaining({ name: "Мой Kindle", email: "reader@kindle.com", format: "epub", isDefault: true }),
      ]);
    } finally {
      db.close();
    }
  });

  it("silently ignores forged callbacks from users outside the allowlist", async () => {
    const db = createDb(":memory:");
    try {
      const device = db.addDevice({
        userId: 111, name: "Kindle", type: "kindle", email: "reader@kindle.com", format: "epub",
      });
      const h = createBotHandlers(cfg as any, mkOrchestrator([]) as any, mkAnalytics() as any, mkDownloader() as any, mkFlibusta() as any, undefined, undefined, db);
      const ctx = mkCtx({ from: { id: 999 }, callbackQuery: { data: `device:view:${device.id}` } });
      await h.onCallback(ctx);
      expect(ctx.answerCallbackQuery).not.toHaveBeenCalled();
      expect(ctx.reply).not.toHaveBeenCalled();
      expect(ctx.editMessageText).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  it("does not expose another allowed user's device through a forged callback", async () => {
    const db = createDb(":memory:");
    try {
      const device = db.addDevice({
        userId: 222, name: "Чужой Kindle", type: "kindle", email: "other@kindle.com", format: "epub",
      });
      const h = createBotHandlers(cfg as any, mkOrchestrator([]) as any, mkAnalytics() as any, mkDownloader() as any, mkFlibusta() as any, undefined, undefined, db);
      const ctx = mkCtx({ callbackQuery: { data: `device:view:${device.id}` } });
      await h.onCallback(ctx);
      expect(ctx.reply).not.toHaveBeenCalled();
      expect(ctx.editMessageText).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  it("offers original and converted strategies for a PDF-only book", async () => {
    const db = createDb(":memory:");
    try {
      const device = db.addDevice({ userId: 111, name: "Kindle", type: "kindle", email: "reader@kindle.com", format: "epub" });
      const books = [{ title: "PDF Book", formats: ["pdf"], downloads: [{ link: "/b/1/pdf", format: "pdf" }] }];
      const ctx = mkCtx({ callbackQuery: { data: `sendto:0:${device.id}` } });
      const h = createBotHandlers(cfg as any, mkOrchestrator(books) as any, mkAnalytics() as any, mkDownloader() as any, mkFlibusta() as any, undefined, undefined, db, { verify: vi.fn(), sendBook: vi.fn() } as any);
      h.lastResults.set(111, books as any);
      await h.onCallback(ctx);
      const markup = ctx.reply.mock.calls[0][1].reply_markup;
      const callbacks = markup.inline_keyboard.flat().map((button: any) => button.callback_data).filter(Boolean);
      expect(callbacks).toEqual([`deliver:0:${device.id}:0`, `deliver:0:${device.id}:1`, "mailbook:0"]);
    } finally {
      db.close();
    }
  });

  it("shows delivery strategies and sends an available EPUB after explicit choice", async () => {
    const db = createDb(":memory:");
    try {
      const device = db.addDevice({
        userId: 111, name: "Kindle", type: "kindle", email: "reader@kindle.com", format: "epub",
      });
      const books = [{
        id: 1, title: "Шерлок", author: "Конан Дойль", formats: ["epub"],
        downloads: [{ link: "/b/1/epub", format: "epub" }],
      }];
      const mailer = { verify: vi.fn(), sendBook: vi.fn().mockResolvedValue(undefined) };
      const m = mkMessenger();
      const h = createBotHandlers(cfg as any, mkOrchestrator(books) as any, mkAnalytics() as any, mkDownloader() as any, mkFlibusta() as any, m as any, undefined, db, mailer as any);
      h.lastResults.set(111, books as any);

      const chooseCtx = mkCtx({ callbackQuery: { data: `sendto:0:${device.id}` } });
      await h.onCallback(chooseCtx);
      expect(chooseCtx.reply).toHaveBeenCalledWith(expect.stringContaining("Как подготовить"), expect.objectContaining({ reply_markup: expect.anything() }));
      expect(mailer.sendBook).not.toHaveBeenCalled();

      await h.onCallback(mkCtx({ callbackQuery: { data: `deliver:0:${device.id}:0` } }));
      await h.idle();
      expect(mailer.sendBook).toHaveBeenCalledWith(
        expect.objectContaining({ id: device.id, userId: 111 }),
        expect.objectContaining({ filename: "Шерлок.epub" }),
      );
      expect(m.edit).toHaveBeenCalledWith({ chatId: 111, msgId: 500 }, expect.stringContaining("отправлена"));
    } finally {
      db.close();
    }
  });

  it("runSearch: новый запрос обгоняет висящий старый — lastResults за новым, статус старого удалён", async () => {
    const booksA = [{ title: "Книга А", author: "Автор А", formats: ["fb2"], downloads: [] }];
    const booksB = [{ title: "Книга Б", author: "Автор Б", formats: ["fb2"], downloads: [] }];
    const m = mkMessenger();
    const o = {
      search: vi.fn().mockImplementation(async (q: string, _n: number, onProgress: any) => {
        onProgress?.({ kind: "parsing" });
        // A hangs longer than the lazy window (700 ms) — it manages to create a status message;
        // B finishes fast and overtakes it. Reproduces the "books replaced
        // with previous" bug: without the race guard A would clobber lastResults with its list.
        if (q.includes("медленный")) await new Promise((r) => setTimeout(r, 900));
        else await new Promise((r) => setTimeout(r, 50));
        onProgress?.({ kind: "searching" });
        return { books: q.includes("медленный") ? booksA : booksB, degraded: false };
      }),
    };
    const h = createBotHandlers(cfg as any, o as any, mkAnalytics() as any, mkDownloader() as any, mkFlibusta() as any, m as any);
    const ctxA = mkCtx({ message: { text: "медленный запрос" } });
    const ctxB = mkCtx({ message: { text: "быстрый запрос" } });
    h.onText(ctxA); // A in background
    await new Promise((r) => setTimeout(r, 120)); // B starts when A is already hanging
    h.onText(ctxB); // B will overtake
    await h.idle(); // wait for both
    // the last result belongs to the new query B; the old A was discarded by the race guard
    expect(h.lastResults.get(111)).toBe(booksB);
    // the hung old request's status message was deleted, not "revived" with the old list
    expect(m.delete).toHaveBeenCalledWith({ chatId: 111, msgId: 500 });
  });
});