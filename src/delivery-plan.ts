import type { DeviceFormat, ReaderDevice } from "./db.js";
import type { FlibustaBook } from "./search/flibusta.js";
import { CONVERTIBLE_FORMATS, type ConvertibleFormat } from "./converter.js";

export type DeliveryFormat = DeviceFormat | "pdf";
export type DeliveryStrategy = {
  kind: "direct" | "convert";
  sourceFormat: string;
  outputFormat: DeliveryFormat;
  label: string;
  recommended?: boolean;
};

const CONVERSION_PRIORITY: ConvertibleFormat[] = ["fb2", "azw3", "mobi", "docx", "rtf", "html", "txt", "pdf"];

function uniqueFormats(book: FlibustaBook): string[] {
  return [...new Set(book.formats.map((format) => format.toLowerCase()))];
}

export function planBookDelivery(book: FlibustaBook, device: ReaderDevice): DeliveryStrategy[] {
  const formats = uniqueFormats(book);
  const result: DeliveryStrategy[] = [];
  if (formats.includes(device.format)) {
    result.push({ kind: "direct", sourceFormat: device.format, outputFormat: device.format, label: `${device.format.toUpperCase()} как есть`, recommended: true });
  }
  if (formats.includes("epub") && device.format !== "epub") {
    result.push({ kind: "direct", sourceFormat: "epub", outputFormat: "epub", label: "EPUB как есть", recommended: true });
  }
  if (formats.includes("pdf")) {
    result.push({ kind: "direct", sourceFormat: "pdf", outputFormat: "pdf", label: "PDF как есть", recommended: true });
  }
  if (!result.some((strategy) => strategy.outputFormat === "epub")) {
    const source = CONVERSION_PRIORITY.find((format) => format !== "pdf" && formats.includes(format));
    if (source) result.push({ kind: "convert", sourceFormat: source, outputFormat: "epub", label: `${source.toUpperCase()} → EPUB`, recommended: true });
    else if (formats.includes("pdf")) result.push({ kind: "convert", sourceFormat: "pdf", outputFormat: "epub", label: "PDF → EPUB (только текстовый PDF)" });
  }
  return result.filter((strategy, index, all) => all.findIndex((candidate) => candidate.kind === strategy.kind && candidate.sourceFormat === strategy.sourceFormat && candidate.outputFormat === strategy.outputFormat) === index);
}

export function isConvertibleSource(format: string): format is ConvertibleFormat {
  return (CONVERTIBLE_FORMATS as readonly string[]).includes(format.toLowerCase());
}
