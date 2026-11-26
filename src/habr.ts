import AdmZip from "adm-zip";
import dns from "node:dns/promises";
import fs from "node:fs/promises";
import { BlockList, isIP } from "node:net";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import https from "node:https";
import { parse, type DefaultTreeAdapterTypes } from "parse5";

const ARTICLE_HOSTS = new Set(["habr.com", "www.habr.com", "m.habr.com"]);
const IMAGE_HOSTS = new Set(["habrastorage.org", "hsto.org"]);
const ARTICLE_PATH = /^\/(?:articles|post|p)\/\d+\/?$/;
const LOCALIZED_ARTICLE_PATH = /^\/(?:ru|en)\/(?:articles|post|p)\/\d+\/?$/;
const COMPANY_ARTICLE_PATH = /^\/companies\/[a-z0-9][a-z0-9-]{0,79}\/articles\/\d+\/?$/i;
const LOCALIZED_COMPANY_ARTICLE_PATH = /^\/(?:ru|en)\/companies\/[a-z0-9][a-z0-9-]{0,79}\/articles\/\d+\/?$/i;

export const HABR_LIMITS = Object.freeze({
  htmlBytes: 2 * 1024 * 1024,
  imageCount: 12,
  imageBytes: 2 * 1024 * 1024,
  totalImageBytes: 8 * 1024 * 1024,
  redirects: 3,
  articleTimeoutMs: 15_000,
  imageStageTimeoutMs: 25_000,
});

export type HabrErrorCode =
  | "invalid-url"
  | "unsafe-address"
  | "redirect"
  | "timeout"
  | "too-large"
  | "unavailable"
  | "not-found"
  | "markup";

export class HabrArticleError extends Error {
  constructor(readonly code: HabrErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "HabrArticleError";
  }
}

export function habrErrorText(error: unknown): string {
  if (error instanceof HabrArticleError) {
    switch (error.code) {
      case "invalid-url":
        return "Поддерживаются только HTTPS-ссылки на статьи Habr.";
      case "too-large":
        return "Статья или её иллюстрации слишком большие для отправки.";
      case "not-found":
        return "Статья Habr не найдена или больше недоступна.";
      case "markup":
        return "Не удалось разобрать статью: возможно, Habr изменил страницу.";
      case "unavailable":
        return "Habr не отдал статью. Попробуйте ещё раз позже.";
      default:
        return "Не удалось безопасно загрузить статью Habr.";
    }
  }
  return "Не удалось подготовить статью Habr.";
}

function isArticlePath(pathname: string): boolean {
  return ARTICLE_PATH.test(pathname)
    || LOCALIZED_ARTICLE_PATH.test(pathname)
    || COMPANY_ARTICLE_PATH.test(pathname)
    || LOCALIZED_COMPANY_ARTICLE_PATH.test(pathname);
}

/** Return a canonical, fetchable article URL only when the entire input is a Habr article URL. */
export function parseHabrArticleUrl(input: string): URL | null {
  const trimmed = input.trim();
  if (!/^https:\/\//i.test(trimmed) || /\s/.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    const hostname = url.hostname.toLowerCase();
    if (
      url.protocol !== "https:"
      || !ARTICLE_HOSTS.has(hostname)
      || (url.port && url.port !== "443")
      || url.username
      || url.password
      || !isArticlePath(url.pathname)
    ) return null;
    // Tracking/mobile query variants point at the same article. Dropping the query also
    // avoids accidentally calling a future proxy-like endpoint through user parameters.
    url.hostname = hostname;
    url.port = "";
    url.search = "";
    url.hash = "";
    return url;
  } catch {
    return null;
  }
}

export function isUrlLike(input: string): boolean {
  return /^https?:\/\/\S+$/i.test(input.trim());
}

const blocked = new BlockList();
const fakeIpRange = new BlockList();
fakeIpRange.addSubnet("198.18.0.0", 15, "ipv4");
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [
  ["::", 128], ["::1", 128], ["100::", 64], ["2001:db8::", 32],
  ["fc00::", 7], ["fe80::", 10], ["ff00::", 8],
] as const) blocked.addSubnet(network, prefix, "ipv6");

export function isSafePublicHttpsUrl(url: URL): boolean {
  return url.protocol === "https:"
    && (!url.port || url.port === "443")
    && !url.username
    && !url.password;
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, "ipv4");
  if (family !== 6) return false;
  const mapped = address.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i)?.[1];
  if (mapped) return isPublicAddress(mapped);
  return !blocked.check(address, "ipv6");
}

export type ResolvedAddress = { address: string; family: 4 | 6 };
export type RawHttpResponse = {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
};
export type ResolveHost = (hostname: string) => Promise<ResolvedAddress[]>;
export type RequestOnce = (
  url: URL,
  address: ResolvedAddress,
  options: { maxBytes: number; timeoutMs: number; accept: string },
) => Promise<RawHttpResponse>;

export type SafeHttpClient = {
  get(
    url: URL,
    options: {
      accept: string;
      maxBytes: number;
      maxRedirects: number;
      timeoutMs: number;
      validateUrl: (url: URL) => boolean;
    },
  ): Promise<{ url: URL; status: number; headers: RawHttpResponse["headers"]; body: Buffer }>;
};

export async function resolvePublicHost(hostname: string, deps: {
  systemLookup?: (hostname: string) => Promise<ResolvedAddress[]>;
  independentLookup?: (hostname: string) => Promise<ResolvedAddress[]>;
} = {}): Promise<ResolvedAddress[]> {
  const systemLookup = deps.systemLookup ?? (async (value) => {
    const records = await dns.lookup(value, { all: true, verbatim: true });
    return records.filter((record): record is ResolvedAddress => record.family === 4 || record.family === 6);
  });
  const independentLookup = deps.independentLookup ?? (async (value) => {
    const resolver = new dns.Resolver();
    resolver.setServers(["1.1.1.1", "8.8.8.8"]);
    const [v4, v6] = await Promise.all([
      resolver.resolve4(value).catch(() => []),
      resolver.resolve6(value).catch(() => []),
    ]);
    return [
      ...v4.map((address) => ({ address, family: 4 as const })),
      ...v6.map((address) => ({ address, family: 6 as const })),
    ];
  });
  const normalized = await systemLookup(hostname);
  const fakeOnly = normalized.length > 0 && normalized.every((record) => record.family === 4 && fakeIpRange.check(record.address, "ipv4"));
  if (!fakeOnly) return normalized;

  // Tachyon may return RFC 2544 FakeIP addresses (198.18/15) for public domains.
  // Resolve independently and pin only verified public A/AAAA records instead of
  // connecting to the synthetic address or weakening the SSRF blocklist.
  return independentLookup(hostname);
}

function defaultRequestOnce(
  url: URL,
  address: ResolvedAddress,
  options: { maxBytes: number; timeoutMs: number; accept: string },
): Promise<RawHttpResponse> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const req = https.request({
      protocol: "https:",
      hostname: url.hostname,
      port: 443,
      method: "GET",
      path: `${url.pathname}${url.search}`,
      servername: url.hostname,
      headers: {
        "user-agent": "book-delivery-bot/0.1 (+private ereader exporter)",
        accept: options.accept,
        "accept-encoding": "identity",
      },
      // Pin the connection to the address we validated. This closes the DNS-rebinding
      // gap between a preliminary lookup and the actual TCP connection.
      lookup: ((_hostname: string, lookupOptions: unknown, callback: (...args: unknown[]) => void) => {
        const all = typeof lookupOptions === "object" && lookupOptions !== null
          && "all" in lookupOptions && (lookupOptions as { all?: boolean }).all === true;
        if (all) callback(null, [address]);
        else callback(null, address.address, address.family);
      }) as never,
    }, (response) => {
      const declared = Number(response.headers["content-length"]);
      if (Number.isFinite(declared) && declared > options.maxBytes) {
        response.resume();
        req.destroy();
        fail(new HabrArticleError("too-large", "Response exceeds its byte limit"));
        return;
      }
      const encoding = String(response.headers["content-encoding"] ?? "identity").toLowerCase();
      if (encoding !== "identity") {
        response.resume();
        req.destroy();
        fail(new HabrArticleError("unavailable", "Unexpected compressed response"));
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      response.on("data", (chunk: Buffer | Uint8Array) => {
        total += chunk.length;
        if (total > options.maxBytes) {
          response.destroy(new HabrArticleError("too-large", "Response exceeds its byte limit"));
          return;
        }
        chunks.push(Buffer.from(chunk));
      });
      response.on("end", () => {
        if (settled) return;
        settled = true;
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers as RawHttpResponse["headers"],
          body: Buffer.concat(chunks, total),
        });
      });
      response.on("error", fail);
      response.on("aborted", () => fail(new HabrArticleError("unavailable", "Response was aborted")));
    });
    const timer = setTimeout(() => {
      req.destroy(new HabrArticleError("timeout", "Habr request timed out"));
    }, options.timeoutMs);
    timer.unref();
    req.once("close", () => clearTimeout(timer));
    req.once("error", fail);
    req.end();
  });
}

export function createSafeHttpClient(deps: {
  resolveHost?: ResolveHost;
  requestOnce?: RequestOnce;
} = {}): SafeHttpClient {
  const resolveHost = deps.resolveHost ?? resolvePublicHost;
  const requestOnce = deps.requestOnce ?? defaultRequestOnce;
  return {
    async get(initialUrl, options) {
      const deadline = Date.now() + options.timeoutMs;
      let current = new URL(initialUrl.href);
      for (let redirect = 0; redirect <= options.maxRedirects; redirect++) {
        if (!options.validateUrl(current)) {
          throw new HabrArticleError(redirect ? "redirect" : "invalid-url", "URL is outside the allowlist");
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new HabrArticleError("timeout", "Habr request timed out");
        let addresses: ResolvedAddress[];
        try {
          addresses = await resolveHost(current.hostname);
        } catch (error) {
          throw new HabrArticleError("unavailable", "DNS lookup failed", { cause: error });
        }
        if (!addresses.length || addresses.some((record) => !isPublicAddress(record.address))) {
          throw new HabrArticleError("unsafe-address", "Host resolved to a non-public address");
        }
        // Prefer IPv4 on small homelab installations where an AAAA record can exist but
        // outbound IPv6 is not configured. The chosen address remains DNS-pinned.
        const address = addresses.find((record) => record.family === 4) ?? addresses[0];
        let response: RawHttpResponse;
        try {
          response = await requestOnce(current, address, {
            accept: options.accept,
            maxBytes: options.maxBytes,
            timeoutMs: remaining,
          });
        } catch (error) {
          if (error instanceof HabrArticleError) throw error;
          throw new HabrArticleError("unavailable", "HTTPS request failed", { cause: error });
        }
        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.location;
          const value = Array.isArray(location) ? location[0] : location;
          if (!value) throw new HabrArticleError("redirect", "Redirect has no location");
          if (redirect === options.maxRedirects) {
            throw new HabrArticleError("redirect", "Too many redirects");
          }
          try {
            current = new URL(value, current);
          } catch (error) {
            throw new HabrArticleError("redirect", "Invalid redirect URL", { cause: error });
          }
          continue;
        }
        return { url: current, ...response };
      }
      throw new HabrArticleError("redirect", "Too many redirects");
    },
  };
}

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

function isElement(node: Node): node is Element {
  return "tagName" in node;
}

function attr(element: Element, name: string): string | undefined {
  return element.attrs.find((item) => item.name.toLowerCase() === name)?.value;
}

function walk(node: Node, visit: (element: Element) => boolean | void): Element | undefined {
  if (isElement(node) && visit(node)) return node;
  if ("childNodes" in node) {
    for (const child of node.childNodes) {
      const found = walk(child, visit);
      if (found) return found;
    }
  }
  return undefined;
}

function textContent(node: Node): string {
  if (node.nodeName === "#text" && "value" in node) return node.value;
  if (!("childNodes" in node)) return "";
  return node.childNodes.map(textContent).join("");
}

function cleanText(value: string, max: number): string {
  return value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function classes(element: Element): string[] {
  return (attr(element, "class") ?? "").split(/\s+/).filter(Boolean);
}

function hasClassPart(element: Element, part: string): boolean {
  return classes(element).some((name) => name === part || name.includes(part));
}

function metaContent(root: Node, key: string): string | undefined {
  const element = walk(root, (candidate) => candidate.tagName === "meta" && (
    attr(candidate, "name")?.toLowerCase() === key.toLowerCase()
    || attr(candidate, "property")?.toLowerCase() === key.toLowerCase()
  ));
  return element ? attr(element, "content") : undefined;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function isAllowedArticleUrl(url: URL): boolean {
  return parseHabrArticleUrl(url.href) !== null;
}

function normalizeImageUrl(value: string, articleUrl: URL, allowedHosts: Set<string> | null = IMAGE_HOSTS): URL | null {
  try {
    const url = new URL(value, articleUrl);
    if (
      url.protocol !== "https:"
      || (allowedHosts !== null && !allowedHosts.has(url.hostname.toLowerCase()))
      || (url.port && url.port !== "443")
      || url.username
      || url.password
    ) return null;
    url.hostname = url.hostname.toLowerCase();
    url.port = "";
    url.search = "";
    url.hash = "";
    return url;
  } catch {
    return null;
  }
}

export function normalizePublicImageUrl(value: string, articleUrl: URL): URL | null {
  return normalizeImageUrl(value, articleUrl, null);
}

function isAllowedImageUrl(url: URL): boolean {
  return normalizeImageUrl(url.href, url)?.href === url.href;
}

export type HabrArticleImage = { id: string; url: string };
export type HabrArticle = {
  sourceUrl: string;
  title: string;
  author?: string;
  publishedAt?: string;
  language: "ru" | "en";
  contentXhtml: string;
  images: HabrArticleImage[];
};

const DROP_SUBTREE = new Set([
  "script", "style", "noscript", "nav", "form", "button", "input", "textarea", "select",
  "iframe", "frame", "object", "embed", "applet", "svg", "math", "video", "audio", "canvas",
  "template", "footer", "aside",
]);
const ALLOWED_TAGS = new Set([
  "p", "div", "section", "h2", "h3", "h4", "h5", "h6", "blockquote", "pre", "code",
  "ul", "ol", "li", "dl", "dt", "dd", "table", "thead", "tbody", "tfoot", "tr", "th", "td",
  "figure", "figcaption", "strong", "em", "b", "i", "u", "s", "sub", "sup", "kbd", "samp",
  "a", "br", "hr", "img",
]);
const VOID_TAGS = new Set(["br", "hr"]);

function imageSource(element: Element): string | undefined {
  const direct = [attr(element, "src"), attr(element, "data-src"), attr(element, "data-original")]
    .find((value) => value && !value.startsWith("data:"));
  if (direct) return direct;
  const srcset = attr(element, "srcset") ?? attr(element, "data-srcset");
  if (!srcset) return undefined;
  return srcset.split(",").map((candidate) => candidate.trim().split(/\s+/)[0]).filter(Boolean).at(-1);
}

export type ArticleSanitizeOptions = {
  imageHosts?: Set<string> | null;
};

export function sanitizeArticleContent(root: Element, articleUrl: URL, options: ArticleSanitizeOptions = {}): { xhtml: string; images: HabrArticleImage[] } {
  const imageHosts = options.imageHosts === undefined ? IMAGE_HOSTS : options.imageHosts;
  const images: HabrArticleImage[] = [];
  const byUrl = new Map<string, string>();

  const render = (node: Node): string => {
    if (node.nodeName === "#text" && "value" in node) {
      const value = node.value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
      return escapeXml(value);
    }
    if (!isElement(node)) return "";
    let tag = node.tagName.toLowerCase();
    if (DROP_SUBTREE.has(tag)) return "";
    if (tag === "h1") tag = "h2";
    const children = node.childNodes.map(render).join("");
    if (!ALLOWED_TAGS.has(tag)) return children;
    if (tag === "img") {
      const width = Number(attr(node, "width"));
      const height = Number(attr(node, "height"));
      if ((width > 0 && width <= 4) || (height > 0 && height <= 4)) return "";
      const source = imageSource(node);
      const imageUrl = source ? normalizeImageUrl(source, articleUrl, imageHosts) : null;
      if (!imageUrl || images.length >= HABR_LIMITS.imageCount) return "";
      let id = byUrl.get(imageUrl.href);
      if (!id) {
        id = `img-${images.length + 1}`;
        byUrl.set(imageUrl.href, id);
        images.push({ id, url: imageUrl.href });
      }
      const alt = cleanText(attr(node, "alt") ?? "", 300);
      return `<img data-habr-image="${id}" alt="${escapeXml(alt)}"/>`;
    }
    const attributes: string[] = [];
    if (tag === "a") {
      const href = attr(node, "href");
      if (href) {
        try {
          const link = new URL(href, articleUrl);
          if (link.protocol === "https:" || link.protocol === "http:") {
            attributes.push(`href="${escapeXml(link.href)}"`);
          }
        } catch {
          // Keep the label but omit a malformed link.
        }
      }
    }
    if ((tag === "td" || tag === "th")) {
      for (const name of ["colspan", "rowspan"] as const) {
        const value = Number(attr(node, name));
        if (Number.isInteger(value) && value >= 1 && value <= 50) attributes.push(`${name}="${value}"`);
      }
    }
    const suffix = attributes.length ? ` ${attributes.join(" ")}` : "";
    if (VOID_TAGS.has(tag)) return `<${tag}${suffix}/>`;
    return `<${tag}${suffix}>${children}</${tag}>`;
  };

  return { xhtml: root.childNodes.map(render).join(""), images };
}

export function sanitizeArticleHtml(html: string, articleUrl: URL, options: ArticleSanitizeOptions = {}): { xhtml: string; images: HabrArticleImage[]; text: string } {
  const document = parse(`<!doctype html><html><body><main id="import-root">${html}</main></body></html>`);
  const root = walk(document, (element) => attr(element, "id") === "import-root");
  if (!root) throw new HabrArticleError("markup", "Article content root was not found");
  const sanitized = sanitizeArticleContent(root, articleUrl, options);
  return { ...sanitized, text: cleanText(textContent(root), Number.MAX_SAFE_INTEGER) };
}

export function extractHabrArticle(html: string, sourceUrl: URL): HabrArticle {
  if (Buffer.byteLength(html, "utf8") > HABR_LIMITS.htmlBytes) {
    throw new HabrArticleError("too-large", "HTML exceeds its byte limit");
  }
  const document = parse(html);
  const content = walk(document, (element) =>
    attr(element, "id") === "post-content-body"
    || attr(element, "itemprop") === "articleBody"
    || hasClassPart(element, "article-formatted-body")
    || hasClassPart(element, "tm-article-body"));
  if (!content) throw new HabrArticleError("markup", "Article body was not found");

  const titleElement = walk(document, (element) => element.tagName === "h1" && (
    hasClassPart(element, "tm-title")
    || hasClassPart(element, "article")
  )) ?? walk(document, (element) => element.tagName === "h1");
  const title = cleanText(titleElement ? textContent(titleElement) : (metaContent(document, "og:title") ?? ""), 300)
    .replace(/\s*[—|-]\s*Хабр\s*$/i, "");
  if (!title) throw new HabrArticleError("markup", "Article title was not found");

  const authorElement = walk(document, (element) =>
    hasClassPart(element, "tm-user-info__username")
    || hasClassPart(element, "user-info__nickname")
    || (attr(element, "rel") ?? "").split(/\s+/).includes("author"));
  const author = cleanText(authorElement ? textContent(authorElement) : (metaContent(document, "author") ?? ""), 120) || undefined;
  const timeElement = walk(document, (element) => element.tagName === "time" && Boolean(attr(element, "datetime")));
  const rawDate = timeElement ? attr(timeElement, "datetime") : metaContent(document, "article:published_time");
  const date = rawDate && !Number.isNaN(Date.parse(rawDate)) ? new Date(rawDate).toISOString() : undefined;
  const rootHtml = walk(document, (element) => element.tagName === "html");
  const lang = (rootHtml && attr(rootHtml, "lang"))?.toLowerCase();
  const language: "ru" | "en" = lang?.startsWith("en") || sourceUrl.pathname.startsWith("/en/") ? "en" : "ru";
  const sanitized = sanitizeArticleContent(content, sourceUrl);
  const readable = cleanText(textContent(content), Number.MAX_SAFE_INTEGER);
  if (readable.length < 80 || Buffer.byteLength(sanitized.xhtml, "utf8") > HABR_LIMITS.htmlBytes) {
    throw new HabrArticleError("markup", "Article body is missing or implausibly short");
  }
  return {
    sourceUrl: sourceUrl.href,
    title,
    author,
    publishedAt: date,
    language,
    contentXhtml: sanitized.xhtml,
    images: sanitized.images,
  };
}

export type EpubImage = {
  id: string;
  data: Buffer;
  mediaType: "image/jpeg" | "image/png" | "image/gif" | "image/webp";
  extension: "jpg" | "png" | "gif" | "webp";
};

export function identifyImage(data: Buffer): Pick<EpubImage, "mediaType" | "extension"> | null {
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return { mediaType: "image/jpeg", extension: "jpg" };
  }
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { mediaType: "image/png", extension: "png" };
  }
  if (data.length >= 6 && (data.subarray(0, 6).toString("ascii") === "GIF87a" || data.subarray(0, 6).toString("ascii") === "GIF89a")) {
    return { mediaType: "image/gif", extension: "gif" };
  }
  if (data.length >= 12 && data.subarray(0, 4).toString("ascii") === "RIFF" && data.subarray(8, 12).toString("ascii") === "WEBP") {
    return { mediaType: "image/webp", extension: "webp" };
  }
  return null;
}

function articleDate(value?: string): string {
  return value ? `<dc:date>${escapeXml(value)}</dc:date>` : "";
}

export type EpubBuildOptions = {
  validateSource?: (url: URL) => boolean;
  sourceLabel?: string;
};

export function buildHabrEpub(article: HabrArticle, images: EpubImage[], maxBytes: number, options: EpubBuildOptions = {}): Buffer {
  if (images.length > HABR_LIMITS.imageCount || images.some((image) => image.data.length > HABR_LIMITS.imageBytes)) {
    throw new HabrArticleError("too-large", "EPUB image payload exceeds its limits");
  }
  const uncompressedBytes = Buffer.byteLength(article.contentXhtml, "utf8")
    + images.reduce((total, image) => total + image.data.length, 0);
  if (uncompressedBytes > Math.max(maxBytes, HABR_LIMITS.htmlBytes) + HABR_LIMITS.totalImageBytes) {
    throw new HabrArticleError("too-large", "EPUB input exceeds its uncompressed limit");
  }
  const identifier = `urn:uuid:${randomUUID()}`;
  const modified = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const byId = new Map(images.map((image, index) => [image.id, {
    ...image,
    href: `images/image-${String(index + 1).padStart(2, "0")}.${image.extension}`,
    manifestId: `image-${index + 1}`,
  }]));
  const body = article.contentXhtml.replace(
    /<img data-habr-image="(img-\d+)" alt="([^"]*)"\/>/g,
    (_match, id: string, alt: string) => {
      const image = byId.get(id);
      return image ? `<img src="${image.href}" alt="${alt}"/>` : "";
    },
  );
  const byline = [article.author, article.publishedAt?.slice(0, 10)].filter((value): value is string => Boolean(value)).map(escapeXml).join(" · ");
  const sourceUrl = new URL(article.sourceUrl);
  const validateSource = options.validateSource ?? isAllowedArticleUrl;
  if (!validateSource(sourceUrl)) throw new HabrArticleError("invalid-url", "EPUB source URL is not permitted");
  const sourceLabel = options.sourceLabel ?? "Habr";
  const articleXhtml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="${article.language}" lang="${article.language}">
<head><meta charset="UTF-8"/><title>${escapeXml(article.title)}</title><link rel="stylesheet" type="text/css" href="styles/article.css"/></head>
<body><article><header><h1>${escapeXml(article.title)}</h1>${byline ? `<p class="byline">${byline}</p>` : ""}</header>${body}<footer><p>Источник: <a href="${escapeXml(sourceUrl.href)}">${escapeXml(sourceLabel)}</a></p></footer></article></body>
</html>`;
  const navXhtml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${article.language}">
<head><meta charset="UTF-8"/><title>Содержание</title></head><body><nav epub:type="toc" id="toc"><h1>Содержание</h1><ol><li><a href="article.xhtml">${escapeXml(article.title)}</a></li></ol></nav></body></html>`;
  const css = `body{font-family:serif;line-height:1.5;margin:5%;}h1,h2,h3,h4{line-height:1.2;}img{display:block;max-width:100%;height:auto;margin:1em auto;}pre,code{font-family:monospace;}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f4f4f4;padding:.75em;}blockquote{border-left:.2em solid #888;margin-left:0;padding-left:1em;}table{border-collapse:collapse;max-width:100%;}th,td{border:1px solid #aaa;padding:.3em;}.byline,footer{color:#666;font-size:.9em;}a{overflow-wrap:anywhere;}`;
  const manifestImages = [...byId.values()].map((image) =>
    `<item id="${image.manifestId}" href="${image.href}" media-type="${image.mediaType}"/>`).join("\n    ");
  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book-id" xml:lang="${article.language}">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="book-id">${identifier}</dc:identifier><dc:title>${escapeXml(article.title)}</dc:title>
    <dc:language>${article.language}</dc:language>${article.author ? `<dc:creator>${escapeXml(article.author)}</dc:creator>` : ""}${articleDate(article.publishedAt)}
    <dc:source>${escapeXml(sourceUrl.href)}</dc:source><meta property="dcterms:modified">${modified}</meta>
  </metadata>
  <manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="article" href="article.xhtml" media-type="application/xhtml+xml"/><item id="css" href="styles/article.css" media-type="text/css"/>
    ${manifestImages}
  </manifest><spine><itemref idref="article"/></spine>
</package>`;
  const container = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`;

  // adm-zip sorts entries by default, which would violate the EPUB rule that
  // `mimetype` is first. noSort plus STORED method makes the first local entry exact.
  const zip = new AdmZip(undefined, { noSort: true });
  const mimetype = zip.addFile("mimetype", Buffer.from("application/epub+zip", "ascii"));
  mimetype.header.method = 0;
  zip.addFile("META-INF/container.xml", Buffer.from(container));
  zip.addFile("OEBPS/content.opf", Buffer.from(opf));
  zip.addFile("OEBPS/nav.xhtml", Buffer.from(navXhtml));
  zip.addFile("OEBPS/article.xhtml", Buffer.from(articleXhtml));
  zip.addFile("OEBPS/styles/article.css", Buffer.from(css));
  for (const image of byId.values()) zip.addFile(`OEBPS/${image.href}`, image.data);
  const result = zip.toBuffer();
  if (result.length > maxBytes) throw new HabrArticleError("too-large", "EPUB exceeds its byte limit");
  return result;
}

export type HabrArticleService = {
  fetchArticle(input: string): Promise<HabrArticle>;
  withEpub<T>(article: HabrArticle, use: (filePath: string, filename: string, size: number) => Promise<T>): Promise<T>;
};

function safeFilename(title: string): string {
  const value = title.normalize("NFKC").replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, "_").replace(/\s+/g, " ").trim();
  return `${(value || "habr-article").slice(0, 80)}.epub`;
}

export function createHabrArticleService(options: {
  http?: SafeHttpClient;
  tempRoot?: string;
  maxEpubBytes?: number;
} = {}): HabrArticleService {
  const http = options.http ?? createSafeHttpClient();
  const tempRoot = options.tempRoot ?? path.join(os.tmpdir(), "book-search-habr");
  const maxEpubBytes = options.maxEpubBytes ?? 17 * 1024 * 1024;

  return {
    async fetchArticle(input) {
      const url = parseHabrArticleUrl(input);
      if (!url) throw new HabrArticleError("invalid-url", "Not a permitted Habr article URL");
      const response = await http.get(url, {
        accept: "text/html,application/xhtml+xml;q=0.9",
        maxBytes: HABR_LIMITS.htmlBytes,
        maxRedirects: HABR_LIMITS.redirects,
        timeoutMs: HABR_LIMITS.articleTimeoutMs,
        validateUrl: isAllowedArticleUrl,
      });
      if (response.status === 404 || response.status === 410) throw new HabrArticleError("not-found", "Article was not found");
      if (response.status !== 200) throw new HabrArticleError("unavailable", `Habr returned ${response.status}`);
      const contentType = String(response.headers["content-type"] ?? "").toLowerCase();
      if (contentType && !contentType.includes("text/html") && !contentType.includes("application/xhtml+xml")) {
        throw new HabrArticleError("markup", "Habr returned non-HTML content");
      }
      return extractHabrArticle(response.body.toString("utf8"), response.url);
    },

    async withEpub(article, use) {
      const sourceUrl = parseHabrArticleUrl(article.sourceUrl);
      if (!sourceUrl) throw new HabrArticleError("invalid-url", "Article source URL is not permitted");
      if (article.contentXhtml.length > HABR_LIMITS.htmlBytes || article.images.length > HABR_LIMITS.imageCount) {
        throw new HabrArticleError("too-large", "Article payload exceeds its limits");
      }
      const deadline = Date.now() + HABR_LIMITS.imageStageTimeoutMs;
      const images: EpubImage[] = [];
      let totalImageBytes = 0;
      for (const candidate of article.images.slice(0, HABR_LIMITS.imageCount)) {
        const remaining = deadline - Date.now();
        if (remaining <= 0 || totalImageBytes >= HABR_LIMITS.totalImageBytes) break;
        const url = normalizeImageUrl(candidate.url, sourceUrl);
        if (!url) continue;
        try {
          const response = await http.get(url, {
            accept: "image/jpeg,image/png,image/gif,image/webp;q=0.9",
            maxBytes: Math.min(HABR_LIMITS.imageBytes, HABR_LIMITS.totalImageBytes - totalImageBytes),
            maxRedirects: HABR_LIMITS.redirects,
            timeoutMs: Math.min(8_000, remaining),
            validateUrl: isAllowedImageUrl,
          });
          if (response.status !== 200 || response.body.length === 0) continue;
          const kind = identifyImage(response.body);
          if (!kind) continue;
          totalImageBytes += response.body.length;
          images.push({ id: candidate.id, data: response.body, ...kind });
        } catch {
          // Images are optional. A denied, oversized, or changed image must not make
          // an otherwise readable article undeliverable.
        }
      }

      const epub = buildHabrEpub(article, images, maxEpubBytes);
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
