import AdmZip from "adm-zip";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HabrArticleError, type RawHttpResponse, type SafeHttpClient } from "../src/habr.js";
import { createWebArticleService, extractWebArticle, parsePublicWebUrl } from "../src/web-import.js";

const sourceUrl = new URL("https://example.com/blog/readable-story?utm_source=test#comments");
const HTML = `<!doctype html><html lang="ru"><head><title>Полезная статья</title></head><body>
<nav>Меню реклама</nav><main><article><h1>Полезная статья</h1><p>Это длинный основной текст публичной страницы, который должен быть извлечён в удобную электронную книгу без меню, скриптов и рекламных блоков.</p><p>Второй абзац содержит ещё больше полезного текста, ссылку <a href="/docs">на документацию</a> и пример <code>const x = 1;</code>.</p><script>alert(1)</script><img src="https://cdn.example.com/image.jpg" alt="Схема"/></article></main><aside>Похожие материалы</aside></body></html>`;

describe("public webpage URL", () => {
  it.each([
    "https://example.com/story",
    "https://example.com:443/story?x=1#part",
    "https://xn--e1afmkfd.xn--p1ai/article",
  ])("accepts public HTTPS syntax %s", (input) => {
    expect(parsePublicWebUrl(input)?.protocol).toBe("https:");
  });

  it.each([
    "http://example.com/story",
    "https://user:pass@example.com/story",
    "https://example.com:8443/story",
    "look https://example.com/story",
    "javascript:alert(1)",
  ])("rejects disallowed URL syntax %s", (input) => {
    expect(parsePublicWebUrl(input)).toBeNull();
  });
});

describe("webpage extraction", () => {
  it("extracts readable content and sanitizes active markup", () => {
    const article = extractWebArticle(HTML, sourceUrl);
    expect(article.title).toContain("Полезная статья");
    expect(article.contentXhtml).toContain("длинный основной текст");
    expect(article.contentXhtml).toContain('href="https://example.com/docs"');
    expect(article.contentXhtml).not.toMatch(/script|onclick|Меню реклама|Похожие материалы/i);
    expect(article.images).toEqual([{ id: "img-1", url: "https://cdn.example.com/image.jpg" }]);
  });

  it("falls back to main/article for simple pages", () => {
    const html = `<html><head><title>Документация</title></head><body><main><h1>Документация</h1><p>${"Полезный текст ".repeat(30)}</p></main></body></html>`;
    const article = extractWebArticle(html, new URL("https://docs.example.com/page"));
    expect(article.title).toContain("Документация");
    expect(article.contentXhtml).toContain("Полезный текст");
  });

  it("rejects a JS-only shell without readable server HTML", () => {
    expect(() => extractWebArticle("<html><head><title>App</title></head><body><div id='app'></div><script src='/app.js'></script></body></html>", sourceUrl))
      .toThrowError(HabrArticleError);
  });

  it("rejects a DOM over the element cap", () => {
    const huge = `<html><body><main>${"<span>x</span>".repeat(50_100)}</main></body></html>`;
    expect(() => extractWebArticle(huge, sourceUrl)).toThrowError(/too many elements/i);
  });
});

describe("webpage service", () => {
  let tmp = "";
  afterEach(async () => {
    if (tmp) await fs.rm(tmp, { recursive: true, force: true });
    tmp = "";
  });

  it("fetches only HTML and produces a cleaned EPUB with localized images", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "web-service-test-"));
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]);
    const http: SafeHttpClient = {
      get: vi.fn(async (url, options) => {
        if (options.accept.startsWith("text/html")) {
          return { url, status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: Buffer.from(HTML) };
        }
        return { url, status: 200, headers: { "content-type": "image/jpeg" }, body: jpeg };
      }),
    };
    const service = createWebArticleService({ http, tempRoot: tmp, maxEpubBytes: 1024 * 1024 });
    const article = await service.fetchArticle(sourceUrl.href);
    await service.withEpub(article, async (filePath) => {
      const zip = new AdmZip(await fs.readFile(filePath));
      expect(zip.readAsText("mimetype")).toBe("application/epub+zip");
      expect(zip.readAsText("OEBPS/article.xhtml")).toContain("https://example.com/blog/readable-story?utm_source=test");
      expect(zip.getEntries().some((entry) => entry.entryName.startsWith("OEBPS/images/"))).toBe(true);
    });
    expect(await fs.readdir(tmp)).toEqual([]);
  });

  it("rejects a private redirect through the shared safe client contract", async () => {
    const requestOnce = vi.fn()
      .mockResolvedValueOnce({ status: 302, headers: { location: "https://router.local/admin" }, body: Buffer.alloc(0) } satisfies RawHttpResponse);
    const { createSafeHttpClient } = await import("../src/habr.js");
    const http = createSafeHttpClient({
      resolveHost: vi.fn(async (hostname) => hostname === "router.local"
        ? [{ address: "192.168.1.1", family: 4 as const }]
        : [{ address: "93.184.216.34", family: 4 as const }]),
      requestOnce,
    });
    const service = createWebArticleService({ http });
    await expect(service.fetchArticle("https://example.com/story")).rejects.toMatchObject({ code: "unsafe-address" });
  });

  it("rejects a non-HTML response", async () => {
    const http: SafeHttpClient = {
      get: vi.fn(async (url) => ({ url, status: 200, headers: { "content-type": "application/pdf" }, body: Buffer.from("%PDF") })),
    };
    const service = createWebArticleService({ http });
    await expect(service.fetchArticle("https://example.com/file.pdf")).rejects.toMatchObject({ code: "markup" });
  });
});
