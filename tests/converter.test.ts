import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assertInputSignature, ConversionError, createConverter, type ConvertibleFormat } from "../src/converter.js";

describe("converter input validation", () => {
  const fixtures: Array<[ConvertibleFormat, Buffer]> = [
    ["pdf", Buffer.from("%PDF-1.7\n")],
    ["fb2", Buffer.from("<?xml version='1.0'?><FictionBook/>")],
    ["mobi", Buffer.from("000000000000BOOKMOBI")],
    ["azw3", Buffer.from("000000000000BOOKMOBI")],
    ["docx", Buffer.from([0x50, 0x4b, 3, 4])],
    ["rtf", Buffer.from("{\\rtf1 hello}")],
    ["html", Buffer.from("<!doctype html><html><body>x</body></html>")],
    ["txt", Buffer.from("plain text")],
  ];
  it.each(fixtures)("accepts %s signature", (format, header) => {
    expect(() => assertInputSignature(format, header)).not.toThrow();
  });
  it("rejects mismatched and binary TXT input", () => {
    expect(() => assertInputSignature("pdf", Buffer.from("not pdf"))).toThrowError(ConversionError);
    expect(() => assertInputSignature("txt", Buffer.from([1, 0, 2]))).toThrowError(ConversionError);
  });
});

describe("converter file queue", () => {
  let dir = "";
  afterEach(async () => {
    if (dir) await fs.rm(dir, { recursive: true, force: true });
    dir = "";
  });

  it("stages a UUID job, consumes a valid EPUB, and cleans the directory", async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "converter-test-"));
    const source = path.join(dir, "source.pdf");
    await fs.writeFile(source, "%PDF-1.7\ntext");
    const jobsDir = path.join(dir, "jobs");
    await fs.mkdir(jobsDir);
    const converter = createConverter({ jobsDir, timeoutMs: 3000, pollMs: 10 });
    const worker = setInterval(async () => {
      for (const entry of await fs.readdir(jobsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const job = path.join(jobsDir, entry.name);
        try {
          await fs.rename(path.join(job, "request.json"), path.join(job, "request.working"));
          const req = JSON.parse(await fs.readFile(path.join(job, "request.working"), "utf8"));
          expect(req).toMatchObject({ sourceFormat: "pdf", title: "Test" });
          await fs.writeFile(path.join(job, "output.epub"), Buffer.from("PKvalid-epub"));
          await fs.writeFile(path.join(job, "result.json"), JSON.stringify({ status: "ok", size: 12 }));
        } catch {
          // Request is not yet visible.
        }
      }
    }, 5);
    try {
      await converter.convert(111, source, { sourceFormat: "pdf", title: "Test" }, async (output, size) => {
        expect(size).toBeGreaterThan(0);
        expect((await fs.readFile(output)).subarray(0, 2).toString()).toBe("PK");
      });
    } finally {
      clearInterval(worker);
    }
    expect(await fs.readdir(jobsDir)).toEqual([]);
  });

  it("rejects same-user concurrency and queue overflow", async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "converter-test-"));
    const source = path.join(dir, "source.txt");
    await fs.writeFile(source, "text source");
    const jobsDir = path.join(dir, "jobs");
    await fs.mkdir(jobsDir);
    const converter = createConverter({ jobsDir, timeoutMs: 150, pollMs: 10, maxQueue: 1 });
    const first = converter.convert(111, source, { sourceFormat: "txt" }, vi.fn());
    await new Promise((resolve) => setTimeout(resolve, 20));
    await expect(converter.convert(111, source, { sourceFormat: "txt" }, vi.fn())).rejects.toMatchObject({ code: "busy" });
    await expect(converter.convert(222, source, { sourceFormat: "txt" }, vi.fn())).rejects.toMatchObject({ code: "queue" });
    await expect(first).rejects.toMatchObject({ code: "timeout" });
    expect(await fs.readdir(jobsDir)).toEqual([]);
  });

  it("propagates a safe worker error and removes all job artifacts", async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "converter-test-"));
    const source = path.join(dir, "source.fb2");
    await fs.writeFile(source, "<?xml version='1.0'?><FictionBook/>");
    const jobsDir = path.join(dir, "jobs");
    await fs.mkdir(jobsDir);
    const converter = createConverter({ jobsDir, timeoutMs: 2000, pollMs: 10 });
    const worker = setInterval(async () => {
      for (const entry of await fs.readdir(jobsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const job = path.join(jobsDir, entry.name);
        try {
          await fs.rename(path.join(job, "request.json"), path.join(job, "request.working"));
          await fs.writeFile(path.join(job, "result.json"), JSON.stringify({ status: "error", code: "conversion", message: "DRM or password-protected files cannot be converted" }));
        } catch {}
      }
    }, 5);
    try {
      await expect(converter.convert(111, source, { sourceFormat: "fb2" }, vi.fn()))
        .rejects.toMatchObject({ code: "conversion" });
    } finally {
      clearInterval(worker);
    }
    expect(await fs.readdir(jobsDir)).toEqual([]);
  });
});
