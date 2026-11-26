import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDownloader } from "../src/download.js";
import AdmZip from "adm-zip";

describe("downloader", () => {
  const tmp = path.join(os.tmpdir(), `fb-test-${Date.now()}`);
  const origFetch = global.fetch;
  beforeEach(async () => { await fs.mkdir(tmp, { recursive: true }); });
  afterEach(async () => {
    global.fetch = origFetch;
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it("downloads to tmp file, reports size, and deletes it after", async () => {
    global.fetch = vi.fn(async () =>
      new Response("hello-book-content", { status: 200 })
    ) as any;
    let reportedPath = "";
    const onFile = vi.fn(async (p: string) => { reportedPath = p; return { size: 100 }; });
    const d = createDownloader(tmp, 24 * 1024 * 1024, { allowedHosts: ["x", "flibusta.is"] });
    const meta = await d.fetchThen("https://flibusta.is/b/1/fb2", "book.fb2", onFile);
    expect(meta.size).toBe(100);
    // file deleted after onFile
    await expect(fs.access(reportedPath)).rejects.toThrow();
  });

  it("throws on non-200", async () => {
    global.fetch = vi.fn(async () => new Response("nope", { status: 404 })) as any;
    const d = createDownloader(tmp, 24 * 1024 * 1024, { allowedHosts: ["x", "flibusta.is"] });
    await expect(d.fetchThen("https://x/b/1/fb2", "b.fb2", async () => ({ size: 0 })))
      .rejects.toThrow(/404|скачивание/i);
  });

  it("распаковывает fb2.zip и пишет внутренний файл", async () => {
    const zip = new AdmZip();
    zip.addFile("book.fb2", Buffer.from('<?xml version="1.0"?><FictionBook/>'));
    global.fetch = vi.fn(async () => new Response(zip.toBuffer(), { status: 200 })) as any;
    let got = "";
    const onFile = async (p: string) => { got = (await fs.readFile(p)).toString(); return { size: got.length }; };
    const d = createDownloader(tmp, 24 * 1024 * 1024, { allowedHosts: ["x", "flibusta.is"] });
    await d.fetchThen("https://flibusta.is/b/1/fb2", "Книга.fb2", onFile, "fb2");
    expect(got).toContain("<FictionBook");
  });

  it("развёртывает pdf из zip-обёртки (/b/ID/download с type pdf+zip)", async () => {
    const zip = new AdmZip();
    zip.addFile("book.pdf", Buffer.from("%PDF-1.4 fake"));
    global.fetch = vi.fn(async () => new Response(zip.toBuffer(), { status: 200 })) as any;
    let got = "";
    const onFile = async (p: string) => { got = (await fs.readFile(p)).toString(); return { size: got.length }; };
    const d = createDownloader(tmp, 24 * 1024 * 1024, { allowedHosts: ["x", "flibusta.is"] });
    await d.fetchThen("https://flibusta.is/b/1/download", "Книга.pdf", onFile, "pdf");
    expect(got).toContain("%PDF-");
  });

  it("не трогает сырой pdf без zip-обёртки", async () => {
    global.fetch = vi.fn(async () =>
      new Response(Buffer.from("%PDF-1.4 raw"), { status: 200 })
    ) as any;
    let got = "";
    const onFile = async (p: string) => { got = (await fs.readFile(p)).toString(); return { size: got.length }; };
    const d = createDownloader(tmp, 24 * 1024 * 1024, { allowedHosts: ["x", "flibusta.is"] });
    await d.fetchThen("https://flibusta.is/b/1/pdf", "Книга.pdf", onFile, "pdf");
    expect(got).toContain("%PDF-1.4 raw");
  });

  it("не трогает epub (zip — это и есть формат)", async () => {
    const zip = new AdmZip();
    zip.addFile("mimetype", Buffer.from("application/epub+zip"));
    zip.addFile("OEBPS/content.xhtml", Buffer.from("<html/>"));
    global.fetch = vi.fn(async () => new Response(zip.toBuffer(), { status: 200 })) as any;
    let got = Buffer.alloc(0);
    const onFile = async (p: string) => { got = await fs.readFile(p); return { size: got.length }; };
    const d = createDownloader(tmp, 24 * 1024 * 1024, { allowedHosts: ["x", "flibusta.is"] });
    await d.fetchThen("https://flibusta.is/b/1/epub", "Книга.epub", onFile, "epub");
    expect(got[0]).toBe(0x50); // PK — zip kept as is
  });

  it("rejects a declared or streamed body over the download limit", async () => {
    global.fetch = vi.fn(async () =>
      new Response("123456", { status: 200, headers: { "content-length": "6" } })
    ) as any;
    const d = createDownloader(tmp, 5, { allowedHosts: ["x"] });
    await expect(d.fetchThen("https://x/book", "book.epub", async () => ({ size: 0 })))
      .rejects.toThrow(/лимит/i);

    global.fetch = vi.fn(async () =>
      new Response("123456", { status: 200 })
    ) as any;
    await expect(d.fetchThen("https://x/book", "book.epub", async () => ({ size: 0 })))
      .rejects.toThrow(/лимит/i);
  });

  it("rejects a zip whose declared uncompressed output exceeds the limit", async () => {
    const zip = new AdmZip();
    zip.addFile("book.fb2", Buffer.alloc(4096, 1));
    global.fetch = vi.fn(async () => new Response(zip.toBuffer(), { status: 200 })) as any;
    const d = createDownloader(tmp, 512, { allowedHosts: ["x"] });
    await expect(d.fetchThen("https://x/b/1/fb2", "book.fb2", async () => ({ size: 0 }), "fb2"))
      .rejects.toThrow(/распакованный.*лимит/i);
  });

  it("rejects a zip without exactly one expected-format member", async () => {
    const zip = new AdmZip();
    zip.addFile("wrong.txt", Buffer.from("not a pdf"));
    global.fetch = vi.fn(async () => new Response(zip.toBuffer(), { status: 200 })) as any;
    const d = createDownloader(tmp, 1024 * 1024, { allowedHosts: ["x"] });
    await expect(d.fetchThen("https://x/b/1/pdf", "book.pdf", async () => ({ size: 0 }), "pdf"))
      .rejects.toThrow(/ровно один файл \.pdf/i);
  });

  it("rejects content whose signature does not match its advertised format", async () => {
    global.fetch = vi.fn(async () => new Response("not a pdf", { status: 200 })) as any;
    const d = createDownloader(tmp, 1024 * 1024, { allowedHosts: ["x"] });
    await expect(d.fetchThen("https://x/b/1/pdf", "book.pdf", async () => ({ size: 0 }), "pdf"))
      .rejects.toThrow(/не похож на PDF/i);
  });

  it("allows a slow response while chunks keep making progress", async () => {
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(Buffer.from("slow-"));
        await new Promise((resolve) => setTimeout(resolve, 20));
        controller.enqueue(Buffer.from("progress"));
        controller.close();
      },
    });
    global.fetch = vi.fn(async () => new Response(stream, { status: 200 })) as any;
    const d = createDownloader(tmp, 1024, { allowedHosts: ["x"], connectTimeoutMs: 30, idleTimeoutMs: 30, totalTimeoutMs: 100 });
    let content = "";
    await d.fetchThen("https://x/file", "book.txt", async (file) => {
      content = await fs.readFile(file, "utf8");
      return { size: content.length };
    }, "txt");
    expect(content).toBe("slow-progress");
  });

  it("aborts a stalled body by idle timeout and removes the temp file", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(Buffer.from("partial")); },
    });
    global.fetch = vi.fn(async () => new Response(stream, { status: 200 })) as any;
    const d = createDownloader(tmp, 1024, { allowedHosts: ["x"], connectTimeoutMs: 30, idleTimeoutMs: 20, totalTimeoutMs: 100 });
    await expect(d.fetchThen("https://x/file", "book.txt", async () => ({ size: 0 }), "txt"))
      .rejects.toThrow(/источник давно не передаёт данные/i);
    expect(await fs.readdir(tmp)).toEqual([]);
  });

  it("enforces a total deadline despite continued progress", async () => {
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        for (let index = 0; index < 20; index++) {
          controller.enqueue(Buffer.from("x"));
          await new Promise((resolve) => setTimeout(resolve, 8));
        }
        controller.close();
      },
    });
    global.fetch = vi.fn(async () => new Response(stream, { status: 200 })) as any;
    const d = createDownloader(tmp, 1024, { allowedHosts: ["x"], connectTimeoutMs: 30, idleTimeoutMs: 30, totalTimeoutMs: 45 });
    await expect(d.fetchThen("https://x/file", "book.txt", async () => ({ size: 0 }), "txt"))
      .rejects.toThrow(/общий срок/i);
    expect(await fs.readdir(tmp)).toEqual([]);
  });

  it("retries a timed-out initial request once", async () => {
    global.fetch = vi.fn()
      .mockImplementationOnce(async (_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
      }))
      .mockResolvedValueOnce(new Response("retry-ok", { status: 200 }));
    const d = createDownloader(tmp, 1024, { allowedHosts: ["x"], connectTimeoutMs: 10, idleTimeoutMs: 30, totalTimeoutMs: 100, headerRetries: 1 });
    let content = "";
    await d.fetchThen("https://x/file", "book.txt", async (file) => {
      content = await fs.readFile(file, "utf8");
      return { size: content.length };
    }, "txt");
    expect(content).toBe("retry-ok");
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it("allows the exact Flibusta static download redirect", async () => {
    global.fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "https://static.flibusta.is/book.pdf" } }))
      .mockResolvedValueOnce(new Response("%PDF-1.7\ncontent", { status: 200 }));
    const d = createDownloader(tmp, 1024, { allowedHosts: ["flibusta.is", "static.flibusta.is"] });
    let content = "";
    await d.fetchThen("https://flibusta.is/b/625833/download", "book.pdf", async (file) => {
      content = await fs.readFile(file, "utf8");
      return { size: content.length };
    }, "pdf");
    expect(content).toContain("%PDF-1.7");
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it("rejects redirects to any other host", async () => {
    global.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 302, headers: { location: "https://evil.example/book.pdf" } }));
    const d = createDownloader(tmp, 1024, { allowedHosts: ["flibusta.is", "static.flibusta.is"] });
    await expect(d.fetchThen("https://flibusta.is/b/625833/download", "book.pdf", async () => ({ size: 0 }), "pdf"))
      .rejects.toThrow(/источник скачивания не разрешён/i);
  });

  it("does not let header retries exceed the absolute total deadline", async () => {
    global.fetch = vi.fn(async (_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    }));
    const d = createDownloader(tmp, 1024, { allowedHosts: ["x"], connectTimeoutMs: 40, idleTimeoutMs: 40, totalTimeoutMs: 25, headerRetries: 3 });
    const started = Date.now();
    await expect(d.fetchThen("https://x/file", "book.txt", async () => ({ size: 0 }), "txt"))
      .rejects.toThrow(/общий срок|источник не ответил/i);
    expect(Date.now() - started).toBeLessThan(70);
    expect(await fs.readdir(tmp)).toEqual([]);
  });

  it("does not label a downstream callback failure as a download failure", async () => {
    global.fetch = vi.fn(async () => new Response("valid text", { status: 200 })) as any;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const d = createDownloader(tmp, 1024, { allowedHosts: ["x"] });
    await expect(d.fetchThen("https://x/file", "book.txt", async () => {
      throw new Error("SMTP downstream failure");
    }, "txt")).rejects.toThrow("SMTP downstream failure");
    expect(warn).not.toHaveBeenCalledWith("download failed", expect.anything());
    warn.mockRestore();
    expect(await fs.readdir(tmp)).toEqual([]);
  });

  it("сообщает прогресс скачивания (total null без content-length)", async () => {
    // new Response(body) sets no content-length → total must be null.
    global.fetch = vi.fn(async () =>
      new Response(Buffer.from([1, 2, 3, 4, 5]), { status: 200 })
    ) as any;
    const seen: { downloaded: number; total: number | null }[] = [];
    const d = createDownloader(tmp, 24 * 1024 * 1024, { allowedHosts: ["x", "flibusta.is"] });
    await d.fetchThen(
      "https://x/b/1/fb2", "b.fb2", async () => ({ size: 5 }),
      undefined, (p) => seen.push(p),
    );
    expect(seen.length).toBeGreaterThanOrEqual(1);
    // Final report: all 5 bytes, total null.
    expect(seen.at(-1)).toEqual({ downloaded: 5, total: null });
  });
});