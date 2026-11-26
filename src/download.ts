import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import AdmZip from "adm-zip";

export type DownloadMeta = { size: number };
type OnFile = (filePath: string) => Promise<DownloadMeta>;

const WRAP_FORMATS = new Set(["fb2", "txt", "rtf", "html", "doc", "pdf", "djvu"]);

function unwrapZip(buf: Buffer, maxOutputBytes: number, expectedFormat: string): Buffer {
  if (!(buf[0] === 0x50 && buf[1] === 0x4b)) return buf;
  const entries = new AdmZip(buf)
    .getEntries()
    .filter((entry) => !entry.entryName.endsWith("/"));
  if (!entries.length) throw new Error("zip-архив не содержит книги");

  let declaredTotal = 0;
  for (const entry of entries) {
    const declaredSize = Number(entry.header.size);
    if (!Number.isSafeInteger(declaredSize) || declaredSize < 0) {
      throw new Error("некорректный размер файла в zip-архиве");
    }
    declaredTotal += declaredSize;
    if (declaredTotal > maxOutputBytes) {
      throw new Error(`распакованный файл превышает лимит ${Math.floor(maxOutputBytes / 1024 / 1024)} МБ`);
    }
  }

  const expected = entries.filter((entry) => entry.entryName.toLowerCase().endsWith(`.${expectedFormat.toLowerCase()}`));
  if (expected.length !== 1) throw new Error(`zip-архив должен содержать ровно один файл .${expectedFormat}`);
  const data = expected[0].getData();
  if (data.length > maxOutputBytes) {
    throw new Error(`распакованный файл превышает лимит ${Math.floor(maxOutputBytes / 1024 / 1024)} МБ`);
  }
  return data;
}

function assertDownloadedFormat(format: string, data: Buffer): void {
  const ascii = data.subarray(0, 4096).toString("latin1");
  const utf8 = data.subarray(0, 4096).toString("utf8").trimStart().toLowerCase();
  const zip = data[0] === 0x50 && data[1] === 0x4b;
  const valid = format === "pdf" ? ascii.startsWith("%PDF-")
    : format === "fb2" ? /<\?xml|<fictionbook/i.test(utf8)
      : format === "mobi" || format === "azw3" ? ascii.includes("BOOKMOBI")
        : format === "epub" || format === "docx" ? zip
          : format === "rtf" ? ascii.startsWith("{\\rtf")
            : format === "html" ? /<!doctype html|<html|<body|<article/i.test(utf8)
              : format === "txt" ? !data.subarray(0, 4096).includes(0)
                : true;
  if (!valid) throw new Error(`загруженный файл не похож на ${format.toUpperCase()}`);
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

async function fetchHeaders(url: URL, connectTimeoutMs: number, retries: number, deadlineAt: number): Promise<{ response: Response; abort: () => void }> {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) throw new Error("превышен общий срок загрузки");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(connectTimeoutMs, remaining));
    timer.unref();
    try {
      const response = await fetch(url, { redirect: "manual", signal: controller.signal });
      clearTimeout(timer);
      return { response, abort: () => controller.abort() };
    } catch (error) {
      clearTimeout(timer);
      controller.abort();
      if (!isTimeout(error) || attempt === retries) {
        if (isTimeout(error)) throw new Error(`источник не ответил за ${Math.ceil(Math.min(connectTimeoutMs, Math.max(0, remaining)) / 1000)} секунд`);
        throw error;
      }
    }
  }
  throw new Error("источник не ответил");
}

async function readChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleTimeoutMs: number,
  totalRemainingMs: number,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (totalRemainingMs <= 0) throw new Error("превышен общий срок загрузки");
  const waitMs = Math.min(idleTimeoutMs, totalRemainingMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(totalRemainingMs <= idleTimeoutMs
      ? "превышен общий срок загрузки"
      : "загрузка остановилась: источник давно не передаёт данные")), waitMs);
    timer.unref();
  });
  try {
    return await Promise.race([reader.read(), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function createDownloader(tmpDir: string, maxDownloadBytes = 24 * 1024 * 1024, options: {
  allowedHosts?: string[];
  connectTimeoutMs?: number;
  idleTimeoutMs?: number;
  totalTimeoutMs?: number;
  headerRetries?: number;
} = {}) {
  const allowedHosts = new Set((options.allowedHosts ?? [
    "flibusta.is", "static.flibusta.is", "royallib.com", "www.royallib.com",
  ]).map((host) => host.toLowerCase()));
  const connectTimeoutMs = options.connectTimeoutMs ?? 20_000;
  const idleTimeoutMs = options.idleTimeoutMs ?? 60_000;
  const totalTimeoutMs = options.totalTimeoutMs ?? 10 * 60_000;
  const headerRetries = options.headerRetries ?? 1;

  return {
    async fetchThen(
      url: string,
      filename: string,
      onFile: OnFile,
      fmt?: string,
      onProgress?: (p: { downloaded: number; total: number | null }) => void,
    ): Promise<DownloadMeta> {
      const startedAt = Date.now();
      let current = new URL(url);
      let downloaded = 0;
      let abortResponse: (() => void) | undefined;
      let handle: fs.FileHandle | undefined;
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      let sourceReady = false;
      const safeName = filename.replace(/[^\w.-]+/g, "_");
      const file = path.join(tmpDir, `${crypto.randomUUID()}-${safeName}`);

      const assertUrl = (candidate: URL) => {
        if (candidate.protocol !== "https:" || !allowedHosts.has(candidate.hostname.toLowerCase()) || (candidate.port && candidate.port !== "443")) {
          throw new Error("источник скачивания не разрешён");
        }
      };

      try {
        await fs.mkdir(tmpDir, { recursive: true, mode: 0o700 });
        assertUrl(current);
        let response: Response | undefined;
        for (let redirects = 0; redirects <= 3; redirects++) {
          const remaining = totalTimeoutMs - (Date.now() - startedAt);
          if (remaining <= 0) throw new Error("превышен общий срок загрузки");
          const fetched = await fetchHeaders(current, connectTimeoutMs, headerRetries, startedAt + totalTimeoutMs);
          response = fetched.response;
          abortResponse = fetched.abort;
          if (response.status < 300 || response.status >= 400) break;
          const location = response.headers.get("location");
          await response.body?.cancel().catch(() => {});
          abortResponse();
          abortResponse = undefined;
          if (!location || redirects === 3) throw new Error("слишком много перенаправлений при скачивании");
          current = new URL(location, current);
          assertUrl(current);
        }
        if (!response?.ok || !response.body) throw new Error(`скачивание не удалось: ${response?.status ?? 0}`);

        const totalRaw = response.headers.get("content-length");
        const total = totalRaw ? Number(totalRaw) : null;
        if (total !== null && (!Number.isFinite(total) || total < 0 || total > maxDownloadBytes)) {
          await response.body.cancel().catch(() => {});
          throw new Error(`файл превышает лимит ${Math.floor(maxDownloadBytes / 1024 / 1024)} МБ`);
        }

        handle = await fs.open(file, "wx", 0o600);
        reader = response.body.getReader();
        let lastReport = Date.now();
        for (;;) {
          const remaining = totalTimeoutMs - (Date.now() - startedAt);
          const { done, value } = await readChunk(reader, idleTimeoutMs, remaining);
          if (done) break;
          if (!value) continue;
          downloaded += value.byteLength;
          if (downloaded > maxDownloadBytes) {
            throw new Error(`файл превышает лимит ${Math.floor(maxDownloadBytes / 1024 / 1024)} МБ`);
          }
          let offset = 0;
          while (offset < value.byteLength) {
            const { bytesWritten } = await handle.write(value, offset, value.byteLength - offset);
            if (bytesWritten <= 0) throw new Error("не удалось записать загруженный файл");
            offset += bytesWritten;
          }
          const now = Date.now();
          if (onProgress && now - lastReport >= 1000) {
            onProgress({ downloaded, total });
            lastReport = now;
          }
        }
        await handle.sync();
        await handle.close();
        handle = undefined;
        if (onProgress) onProgress({ downloaded, total });

        if (fmt) {
          const probeHandle = await fs.open(file, "r");
          const probe = Buffer.alloc(Math.min(downloaded, 4096));
          try { await probeHandle.read(probe, 0, probe.length, 0); }
          finally { await probeHandle.close(); }
          if (WRAP_FORMATS.has(fmt) && probe[0] === 0x50 && probe[1] === 0x4b) {
            const archive = await fs.readFile(file);
            const extracted = unwrapZip(archive, maxDownloadBytes, fmt);
            assertDownloadedFormat(fmt, extracted);
            await fs.writeFile(file, extracted, { mode: 0o600 });
          } else {
            assertDownloadedFormat(fmt, probe);
          }
        }
        sourceReady = true;
        return await onFile(file);
      } catch (error) {
        if (!sourceReady) {
          console.warn("download failed", {
            host: current.hostname,
            format: fmt ?? "unknown",
            bytes: downloaded,
            error: error instanceof Error ? error.message : "unknown",
          });
        }
        throw error;
      } finally {
        abortResponse?.();
        await reader?.cancel().catch(() => {});
        await handle?.close().catch(() => {});
        await fs.unlink(file).catch(() => {});
      }
    },
  };
}
