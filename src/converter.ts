import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

export const CONVERTIBLE_FORMATS = ["fb2", "mobi", "azw3", "docx", "rtf", "txt", "html", "pdf"] as const;
export type ConvertibleFormat = typeof CONVERTIBLE_FORMATS[number];

export type ConversionRequest = {
  sourceFormat: ConvertibleFormat;
  title?: string;
  author?: string;
  language?: string;
};

export type Converter = {
  convert<T>(
    userId: number,
    inputPath: string,
    request: ConversionRequest,
    use: (outputPath: string, size: number) => Promise<T>,
  ): Promise<T>;
};

type ConversionResult = {
  status: "ok" | "error";
  size?: number;
  code?: string;
  message?: string;
};

export class ConversionError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "ConversionError";
  }
}

function isConvertibleFormat(value: string): value is ConvertibleFormat {
  return (CONVERTIBLE_FORMATS as readonly string[]).includes(value);
}

export function assertInputSignature(format: ConvertibleFormat, header: Buffer): void {
  const ascii = header.toString("latin1");
  const trimmed = header.toString("utf8").trimStart().toLowerCase();
  const zip = header[0] === 0x50 && header[1] === 0x4b;
  const valid = format === "pdf" ? ascii.startsWith("%PDF-")
    : format === "fb2" ? /<\?xml|<fictionbook/i.test(trimmed.slice(0, 1024))
      : format === "mobi" ? ascii.includes("BOOKMOBI")
        : format === "azw3" ? ascii.includes("BOOKMOBI")
          : format === "docx" ? zip
            : format === "rtf" ? ascii.startsWith("{\\rtf")
              : format === "html" ? /<!doctype html|<html|<body|<article/i.test(trimmed.slice(0, 2048))
                : format === "txt" ? !header.includes(0)
                  : false;
  if (!valid) throw new ConversionError("signature", `Файл не похож на ${format.toUpperCase()}`);
}

export function createConverter(options: {
  jobsDir: string;
  maxSourceBytes?: number;
  maxOutputBytes?: number;
  timeoutMs?: number;
  pollMs?: number;
  maxQueue?: number;
}) : Converter {
  const maxSourceBytes = options.maxSourceBytes ?? 32 * 1024 * 1024;
  const maxOutputBytes = options.maxOutputBytes ?? 17 * 1024 * 1024;
  const timeoutMs = options.timeoutMs ?? 130_000;
  const pollMs = options.pollMs ?? 250;
  const maxQueue = options.maxQueue ?? 8;
  const activeUsers = new Set<number>();
  let queued = 0;

  return {
    async convert(userId, inputPath, request, use) {
      if (!isConvertibleFormat(request.sourceFormat)) throw new ConversionError("format", "Этот формат нельзя преобразовать в EPUB");
      if (activeUsers.has(userId)) throw new ConversionError("busy", "У вас уже выполняется одна конвертация");
      if (queued >= maxQueue) throw new ConversionError("queue", "Очередь конвертации заполнена, попробуйте позже");
      activeUsers.add(userId);
      queued++;
      const jobId = crypto.randomUUID();
      const jobDir = path.join(options.jobsDir, jobId);
      try {
        const sourceStat = await fs.stat(inputPath);
        if (!sourceStat.isFile() || sourceStat.size <= 0 || sourceStat.size > maxSourceBytes) {
          throw new ConversionError("size", "Исходный файл слишком большой или пустой");
        }
        const handle = await fs.open(inputPath, "r");
        const header = Buffer.alloc(Math.min(4096, sourceStat.size));
        try { await handle.read(header, 0, header.length, 0); }
        finally { await handle.close(); }
        assertInputSignature(request.sourceFormat, header);

        await fs.mkdir(jobDir, { recursive: false, mode: 0o700 });
        const stagedInput = path.join(jobDir, `input.${request.sourceFormat}`);
        await fs.copyFile(inputPath, stagedInput, fs.constants.COPYFILE_EXCL);
        await fs.chmod(stagedInput, 0o600);
        const requestTemp = path.join(jobDir, "request.json.tmp");
        await fs.writeFile(requestTemp, JSON.stringify({
          sourceFormat: request.sourceFormat,
          title: request.title,
          author: request.author,
          language: request.language,
        }), { mode: 0o600 });
        await fs.rename(requestTemp, path.join(jobDir, "request.json"));

        const deadline = Date.now() + timeoutMs;
        const resultPath = path.join(jobDir, "result.json");
        let result: ConversionResult | undefined;
        while (Date.now() < deadline) {
          try {
            result = JSON.parse(await fs.readFile(resultPath, "utf8")) as ConversionResult;
            break;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
          }
          await new Promise((resolve) => setTimeout(resolve, pollMs));
        }
        if (!result) throw new ConversionError("timeout", "Конвертация не завершилась вовремя");
        if (result.status !== "ok") throw new ConversionError(result.code ?? "conversion", result.message ?? "Не удалось преобразовать файл");
        const outputPath = path.join(jobDir, "output.epub");
        const outputStat = await fs.stat(outputPath);
        if (!outputStat.isFile() || outputStat.size <= 0 || outputStat.size > maxOutputBytes) {
          throw new ConversionError("output", "Полученный EPUB слишком большой или пустой");
        }
        const outputHeader = await fs.readFile(outputPath).then((value) => value.subarray(0, 2));
        if (outputHeader.toString("ascii") !== "PK") throw new ConversionError("output", "Конвертер вернул некорректный EPUB");
        return await use(outputPath, outputStat.size);
      } finally {
        activeUsers.delete(userId);
        queued--;
        await fs.rm(jobDir, { recursive: true, force: true });
      }
    },
  };
}
