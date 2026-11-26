import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  buildHabrEpub,
  createSafeHttpClient,
  HABR_LIMITS,
  HabrArticleError,
  identifyImage,
  isSafePublicHttpsUrl,
  normalizePublicImageUrl,
  sanitizeArticleHtml,
  type EpubImage,
  type HabrArticle,
  type SafeHttpClient,
} from "./habr.js";

export const WEB_LIMITS = Object.freeze({
  ...HABR_LIMITS,
  redirects: 5,
  domElements: 50_000,
  minReadableChars: 120,
});

export function webErrorText(error: unknown): string {
  if (error instanceof HabrArticleError) {
    switch (error.code) {
      case "invalid-url": return "Поддерживаются только публичные HTTPS-ссылки без логина и нестандартного порта.";
      case "unsafe-address": return "Нельзя загружать локальные и служебные сетевые адреса.";
      case "too-large": return "Страница или её изображения слишком большие для электронной книги.";
      case "not-found": return "Страница не найдена или больше недоступна.";
      case "markup": return "На странице не удалось выделить читаемый основной текст.";
      default: return "Не удалось безопасно загрузить страницу. Попробуйте позже.";
    }
  }
  return "Не удалось подготовить веб-страницу.";
}

export function parsePublicWebUrl(input: string): URL | null {
  const trimmed = input.trim();
  if (!/^https:\/\//i.test(trimmed) || /\s/.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    if (!isSafePublicHttpsUrl(url)) return null;
    url.port = "";
    url.hash = "";
    return url;
  } catch {
    return null;
  }
}

function countElements(node: unknown): number {
  if (!node || typeof node !== "object") return 0;
  const value = node as { nodeType?: number; childNodes?: ArrayLike<unknown> };
  let total = value.nodeType === 1 ? 1 : 0;
  if (value.childNodes) {
    for (const child of Array.from(value.childNodes)) {
      total += countElements(child);
      if (total > WEB_LIMITS.domElements) return total;
    }
  }
  return total;
}

function cleanMetadata(value: string | null | undefined, max: number): string | undefined {
  const cleaned = (value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
  return cleaned || undefined;
}

function fallbackReadable(document: Document): { title: string; content: string; textContent: string; byline?: string; lang?: string } | null {
  const root = document.querySelector("article, main, [role='main']");
  if (!root) return null;
  const textContent = root.textContent ?? "";
  const title = cleanMetadata(document.querySelector("h1")?.textContent, 300)
    ?? cleanMetadata(document.title, 300)
    ?? "Веб-страница";
  return {
    title,
    content: root.innerHTML,
    textContent,
    byline: cleanMetadata(document.querySelector("[rel='author'], [itemprop='author']")?.textContent, 120),
    lang: document.documentElement.lang || undefined,
  };
}

export function extractWebArticle(html: string, sourceUrl: URL): HabrArticle {
  if (Buffer.byteLength(html, "utf8") > WEB_LIMITS.htmlBytes) {
    throw new HabrArticleError("too-large", "HTML exceeds its byte limit");
  }
  const { document } = parseHTML(html);
  Object.defineProperty(document, "documentURI", { value: sourceUrl.href, configurable: true });
  Object.defineProperty(document, "URL", { value: sourceUrl.href, configurable: true });
  if (countElements(document) > WEB_LIMITS.domElements) {
    throw new HabrArticleError("too-large", "HTML has too many elements");
  }
  const parsed = new Readability(document as unknown as Document, {
    charThreshold: WEB_LIMITS.minReadableChars,
    maxElemsToParse: WEB_LIMITS.domElements,
  }).parse() ?? fallbackReadable(document as unknown as Document);
  if (!parsed?.content) throw new HabrArticleError("markup", "Readable article was not found");

  const sanitized = sanitizeArticleHtml(parsed.content, sourceUrl, { imageHosts: null });
  const readableText = sanitized.text.replace(/\s+/g, " ").trim();
  if (readableText.length < WEB_LIMITS.minReadableChars) {
    throw new HabrArticleError("markup", "Readable article is implausibly short");
  }
  const title = cleanMetadata(parsed.title, 300);
  if (!title) throw new HabrArticleError("markup", "Page title was not found");
  const language: "ru" | "en" = parsed.lang?.toLowerCase().startsWith("en") ? "en" : "ru";
  return {
    sourceUrl: sourceUrl.href,
    title,
    author: cleanMetadata(parsed.byline, 120),
    language,
    contentXhtml: sanitized.xhtml,
    images: sanitized.images,
  };
}

export type WebArticleService = {
  fetchArticle(input: string): Promise<HabrArticle>;
  withEpub<T>(article: HabrArticle, use: (filePath: string, filename: string, size: number) => Promise<T>): Promise<T>;
};

function safeFilename(title: string): string {
  const value = title.normalize("NFKC").replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, "_").replace(/\s+/g, " ").trim();
  return `${(value || "web-article").slice(0, 80)}.epub`;
}

export function createWebArticleService(options: {
  http?: SafeHttpClient;
  tempRoot?: string;
  maxEpubBytes?: number;
} = {}): WebArticleService {
  const http = options.http ?? createSafeHttpClient();
  const tempRoot = options.tempRoot ?? path.join(os.tmpdir(), "book-search-web");
  const maxEpubBytes = options.maxEpubBytes ?? 17 * 1024 * 1024;
  return {
    async fetchArticle(input) {
      const url = parsePublicWebUrl(input);
      if (!url) throw new HabrArticleError("invalid-url", "Not a permitted public HTTPS URL");
      const response = await http.get(url, {
        accept: "text/html,application/xhtml+xml;q=0.9",
        maxBytes: WEB_LIMITS.htmlBytes,
        maxRedirects: WEB_LIMITS.redirects,
        timeoutMs: WEB_LIMITS.articleTimeoutMs,
        validateUrl: isSafePublicHttpsUrl,
      });
      if (response.status === 404 || response.status === 410) throw new HabrArticleError("not-found", "Page was not found");
      if (response.status !== 200) throw new HabrArticleError("unavailable", `Page returned ${response.status}`);
      const contentType = String(response.headers["content-type"] ?? "").toLowerCase();
      if (contentType && !contentType.includes("text/html") && !contentType.includes("application/xhtml+xml")) {
        throw new HabrArticleError("markup", "Page is not HTML");
      }
      return extractWebArticle(response.body.toString("utf8"), response.url);
    },

    async withEpub(article, use) {
      const sourceUrl = parsePublicWebUrl(article.sourceUrl);
      if (!sourceUrl) throw new HabrArticleError("invalid-url", "Article source URL is not permitted");
      const deadline = Date.now() + WEB_LIMITS.imageStageTimeoutMs;
      const images: EpubImage[] = [];
      let totalImageBytes = 0;
      for (const candidate of article.images.slice(0, WEB_LIMITS.imageCount)) {
        const remaining = deadline - Date.now();
        if (remaining <= 0 || totalImageBytes >= WEB_LIMITS.totalImageBytes) break;
        const url = normalizePublicImageUrl(candidate.url, sourceUrl);
        if (!url) continue;
        try {
          const response = await http.get(url, {
            accept: "image/jpeg,image/png,image/gif,image/webp;q=0.9",
            maxBytes: Math.min(WEB_LIMITS.imageBytes, WEB_LIMITS.totalImageBytes - totalImageBytes),
            maxRedirects: WEB_LIMITS.redirects,
            timeoutMs: Math.min(8_000, remaining),
            validateUrl: isSafePublicHttpsUrl,
          });
          if (response.status !== 200 || !response.body.length) continue;
          const kind = identifyImage(response.body);
          if (!kind) continue;
          totalImageBytes += response.body.length;
          images.push({ id: candidate.id, data: response.body, ...kind });
        } catch {
          // Images are optional; preserve the extracted text when one fails.
        }
      }
      const epub = buildHabrEpub(article, images, maxEpubBytes, {
        validateSource: isSafePublicHttpsUrl,
        sourceLabel: sourceUrl.hostname,
      });
      await fs.mkdir(tempRoot, { recursive: true, mode: 0o700 });
      const tempDir = await fs.mkdtemp(path.join(tempRoot, "article-"));
      const filename = safeFilename(article.title);
      const filePath = path.join(tempDir, filename);
      try {
        await fs.writeFile(filePath, epub, { mode: 0o600 });
        return await use(filePath, filename, epub.length);
      } finally {
        await fs.rm(tempDir, { recursive: true, force: true });
      }
    },
  };
}
