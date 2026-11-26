import AdmZip from "adm-zip";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildHabrEpub,
  createHabrArticleService,
  createSafeHttpClient,
  extractHabrArticle,
  HabrArticleError,
  isPublicAddress,
  parseHabrArticleUrl,
  resolvePublicHost,
  type HabrArticle,
  type RawHttpResponse,
  type SafeHttpClient,
} from "../src/habr.js";

const ARTICLE_HTML = `<!doctype html><html lang="ru"><head>
<meta property="og:title" content="Резервный заголовок — Хабр"/>
<meta name="author" content="Fallback"/>
<script>window.tracker = true</script></head><body>
<nav>Меню и реклама</nav><article><h1 class="tm-title tm-title_h1"><span>Безопасный &amp; удобный EPUB</span></h1>
<a class="tm-user-info__username" rel="author">alice</a><time datetime="2026-11-23T12:30:00+03:00"></time>
<div id="post-content-body" class="article-formatted-body article-formatted-body_version-2">
<p>Это достаточно длинный вводный абзац статьи, который должен остаться внутри книги и хорошо читаться на электронной читалке.</p>
<h2 onclick="evil()">Раздел &lt;один&gt;</h2><p><strong>Полезный текст</strong> и <a href="javascript:alert(1)">опасная ссылка</a>.</p>
<script>alert('xss')</script><iframe src="https://evil.example"></iframe>
<img src="https://habrastorage.org/getpro/habr/upload_files/a/b/c/photo.jpg?tracking=1" alt="Схема &amp; фото" onerror="evil()"/>
<img src="https://tracker.example/pixel.gif" width="1" height="1"/>
<pre><code>const answer = 42;</code></pre><aside>Комментарии и похожие публикации</aside>
</div></article><section class="comments">Комментарии</section></body></html>`;

const articleUrl = new URL("https://habr.com/ru/articles/123456/");

function articleFixture(): HabrArticle {
  return extractHabrArticle(ARTICLE_HTML, articleUrl);
}

describe("Habr article URL matcher", () => {
  it.each([
    "https://habr.com/ru/articles/123456/",
    "https://habr.com/en/articles/123456",
    "https://habr.com/articles/123456/?utm_source=telegram#comments",
    "https://m.habr.com/ru/articles/123456/?mobile=yes",
    "https://www.habr.com/ru/companies/acme-labs/articles/123456/",
    "https://habr.com/post/123456/",
    "https://habr.com/p/988972/",
    "https://habr.com/ru/p/988972/?utm_source=telegram#comments",
  ])("accepts official article route %s", (input) => {
    const parsed = parseHabrArticleUrl(input);
    expect(parsed).not.toBeNull();
    expect(parsed?.protocol).toBe("https:");
    expect(parsed?.search).toBe("");
    expect(parsed?.hash).toBe("");
  });

  it.each([
    "http://habr.com/ru/articles/123456/",
    "https://habr.com.evil.example/ru/articles/123456/",
    "https://evil.example/https://habr.com/ru/articles/123456/",
    "https://user@habr.com/ru/articles/123456/",
    "https://habr.com:444/ru/articles/123456/",
    "https://habr.com/ru/news/123456/",
    "https://habr.com/ru/articles/not-a-number/",
    "https://qna.habr.com/q/123456",
    "look https://habr.com/ru/articles/123456/",
  ])("rejects unsafe/non-article URL %s", (input) => {
    expect(parseHabrArticleUrl(input)).toBeNull();
  });
});

describe("safe Habr HTTP client", () => {
  it.each(["127.0.0.1", "10.1.2.3", "169.254.169.254", "192.168.1.5", "::1", "fc00::1", "fe80::1", "::ffff:127.0.0.1"])(
    "rejects private/special address %s",
    (address) => expect(isPublicAddress(address)).toBe(false),
  );
  it.each(["93.184.216.34", "2606:4700:4700::1111"])("accepts public address %s", (address) => {
    expect(isPublicAddress(address)).toBe(true);
  });

  it("replaces a Tachyon FakeIP-only answer with independently resolved public addresses", async () => {
    const records = await resolvePublicHost("example.com", {
      systemLookup: vi.fn().mockResolvedValue([{ address: "198.18.0.245", family: 4 }]),
      independentLookup: vi.fn().mockResolvedValue([{ address: "93.184.216.34", family: 4 }]),
    });
    expect(records).toEqual([{ address: "93.184.216.34", family: 4 }]);
  });

  it("does not replace a mixed DNS answer and lets the SSRF guard reject it", async () => {
    const independentLookup = vi.fn();
    const records = await resolvePublicHost("example.com", {
      systemLookup: vi.fn().mockResolvedValue([
        { address: "93.184.216.34", family: 4 },
        { address: "127.0.0.1", family: 4 },
      ]),
      independentLookup,
    });
    expect(independentLookup).not.toHaveBeenCalled();
    expect(records.some((record) => !isPublicAddress(record.address))).toBe(true);
  });

  it("pins the validated public address used by the request", async () => {
    const requestOnce = vi.fn(async (_url, address): Promise<RawHttpResponse> => ({
      status: 200, headers: {}, body: Buffer.from("ok"),
    }));
    const client = createSafeHttpClient({
      resolveHost: vi.fn().mockResolvedValue([{ address: "93.184.216.34", family: 4 }]),
      requestOnce,
    });
    await client.get(articleUrl, {
      accept: "text/html", maxBytes: 1024, maxRedirects: 1, timeoutMs: 1000,
      validateUrl: (url) => url.hostname === "habr.com",
    });
    expect(requestOnce).toHaveBeenCalledWith(
      expect.objectContaining({ hostname: "habr.com" }),
      { address: "93.184.216.34", family: 4 },
      expect.objectContaining({ maxBytes: 1024 }),
    );
  });

  it("rejects DNS rebinding/private resolution before making a request", async () => {
    const requestOnce = vi.fn();
    const client = createSafeHttpClient({
      resolveHost: vi.fn().mockResolvedValue([
        { address: "93.184.216.34", family: 4 },
        { address: "127.0.0.1", family: 4 },
      ]),
      requestOnce,
    });
    await expect(client.get(articleUrl, {
      accept: "text/html", maxBytes: 1024, maxRedirects: 1, timeoutMs: 1000,
      validateUrl: () => true,
    })).rejects.toMatchObject({ code: "unsafe-address" });
    expect(requestOnce).not.toHaveBeenCalled();
  });

  it("rejects a redirect from Habr to another host", async () => {
    const client = createSafeHttpClient({
      resolveHost: vi.fn().mockResolvedValue([{ address: "93.184.216.34", family: 4 }]),
      requestOnce: vi.fn().mockResolvedValue({ status: 302, headers: { location: "https://evil.example/steal" }, body: Buffer.alloc(0) }),
    });
    await expect(client.get(articleUrl, {
      accept: "text/html", maxBytes: 1024, maxRedirects: 2, timeoutMs: 1000,
      validateUrl: (url) => url.hostname === "habr.com",
    })).rejects.toMatchObject({ code: "redirect" });
  });

  it("follows only bounded same-allowlist redirects", async () => {
    const requestOnce = vi.fn()
      .mockResolvedValueOnce({ status: 302, headers: { location: "/ru/articles/2/" }, body: Buffer.alloc(0) })
      .mockResolvedValueOnce({ status: 302, headers: { location: "/ru/articles/3/" }, body: Buffer.alloc(0) });
    const client = createSafeHttpClient({
      resolveHost: vi.fn().mockResolvedValue([{ address: "93.184.216.34", family: 4 }]), requestOnce,
    });
    await expect(client.get(articleUrl, {
      accept: "text/html", maxBytes: 1024, maxRedirects: 1, timeoutMs: 1000,
      validateUrl: (url) => url.hostname === "habr.com",
    })).rejects.toMatchObject({ code: "redirect" });
    expect(requestOnce).toHaveBeenCalledTimes(2);
  });
});

describe("Habr extraction and EPUB", () => {
  it("extracts metadata/content and strips active or off-article markup", () => {
    const article = articleFixture();
    expect(article).toMatchObject({
      title: "Безопасный & удобный EPUB",
      author: "alice",
      publishedAt: "2026-11-23T09:30:00.000Z",
      language: "ru",
    });
    expect(article.contentXhtml).toContain("Полезный текст");
    expect(article.contentXhtml).toContain("const answer = 42;");
    expect(article.contentXhtml).toContain('data-habr-image="img-1"');
    expect(article.images).toEqual([{ id: "img-1", url: "https://habrastorage.org/getpro/habr/upload_files/a/b/c/photo.jpg" }]);
    expect(article.contentXhtml).not.toMatch(/script|iframe|onclick|onerror|javascript:|tracker\.example|Комментарии/i);
  });

  it("fails gracefully when Habr markup no longer contains an article body", () => {
    expect(() => extractHabrArticle("<html><h1>Denied</h1><p>captcha</p></html>", articleUrl))
      .toThrowError(HabrArticleError);
    try {
      extractHabrArticle("<html><h1>Denied</h1><p>captcha</p></html>", articleUrl);
    } catch (error) {
      expect(error).toMatchObject({ code: "markup" });
    }
  });

  it("builds a valid reflowable EPUB with mimetype first and stored", () => {
    const article = articleFixture();
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    const buffer = buildHabrEpub(article, [{ id: "img-1", data: jpeg, mediaType: "image/jpeg", extension: "jpg" }], 1024 * 1024);
    // First local-file record: filename begins at byte 30; method is little-endian at byte 8.
    expect(buffer.subarray(0, 4).toString("hex")).toBe("504b0304");
    expect(buffer.readUInt16LE(8)).toBe(0);
    expect(buffer.subarray(30, 38).toString("ascii")).toBe("mimetype");

    const zip = new AdmZip(buffer);
    expect(zip.getEntries().map((entry) => entry.entryName)).toEqual([
      "mimetype", "META-INF/container.xml", "OEBPS/content.opf", "OEBPS/nav.xhtml",
      "OEBPS/article.xhtml", "OEBPS/styles/article.css", "OEBPS/images/image-01.jpg",
    ]);
    expect(zip.readAsText("mimetype")).toBe("application/epub+zip");
    expect(zip.readAsText("META-INF/container.xml")).toContain("OEBPS/content.opf");
    expect(zip.readAsText("OEBPS/content.opf")).toContain('properties="nav"');
    expect(zip.readAsText("OEBPS/content.opf")).toContain('media-type="image/jpeg"');
    expect(zip.readAsText("OEBPS/nav.xhtml")).toContain("article.xhtml");
    expect(zip.readAsText("OEBPS/article.xhtml")).toContain('src="images/image-01.jpg"');
    expect(zip.test()).toBe(true);
  });

  it("enforces the final EPUB byte limit", () => {
    expect(() => buildHabrEpub(articleFixture(), [], 100)).toThrowError(/EPUB exceeds/i);
  });
});

describe("Habr service resource handling", () => {
  let tmp = "";
  afterEach(async () => {
    if (tmp) await fs.rm(tmp, { recursive: true, force: true });
    tmp = "";
  });

  it("downloads only recognized images and always removes temporary files", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "habr-service-test-"));
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
    const http: SafeHttpClient = {
      get: vi.fn(async (url) => ({ url, status: 200, headers: { "content-type": "image/png" }, body: png })),
    };
    const service = createHabrArticleService({ http, tempRoot: tmp, maxEpubBytes: 1024 * 1024 });
    const seen: string[] = [];
    await expect(service.withEpub(articleFixture(), async (filePath, filename, size) => {
      seen.push(filePath);
      expect(filename).toBe("Безопасный & удобный EPUB.epub");
      expect(size).toBeGreaterThan(0);
      await expect(fs.access(filePath)).resolves.toBeUndefined();
      throw new Error("simulated mail failure");
    })).rejects.toThrow("simulated mail failure");
    await expect(fs.access(seen[0])).rejects.toThrow();
    expect(await fs.readdir(tmp)).toEqual([]);
  });

  it("does not fetch more than the configured image count", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "habr-service-test-"));
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
    const http: SafeHttpClient = {
      get: vi.fn(async (url) => ({ url, status: 200, headers: {}, body: png })),
    };
    const service = createHabrArticleService({ http, tempRoot: tmp, maxEpubBytes: 1024 * 1024 });
    const article = articleFixture();
    article.images = Array.from({ length: 13 }, (_, index) => ({
      id: `img-${index + 1}`,
      url: `https://habrastorage.org/getpro/habr/upload_files/image-${index + 1}.png`,
    }));
    await expect(service.withEpub(article, async () => undefined)).rejects.toMatchObject({ code: "too-large" });
    expect(http.get).not.toHaveBeenCalled();
  });

  it("survives unavailable optional images and emits a text-only EPUB", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "habr-service-test-"));
    const http: SafeHttpClient = { get: vi.fn().mockRejectedValue(new HabrArticleError("timeout", "slow image")) };
    const service = createHabrArticleService({ http, tempRoot: tmp, maxEpubBytes: 1024 * 1024 });
    await service.withEpub(articleFixture(), async (filePath) => {
      const zip = new AdmZip(await fs.readFile(filePath));
      expect(zip.getEntries().some((entry) => entry.entryName.startsWith("OEBPS/images/"))).toBe(false);
      expect(zip.readAsText("OEBPS/article.xhtml")).not.toContain("data-habr-image");
    });
  });
});
