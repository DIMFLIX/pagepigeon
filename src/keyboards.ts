import { InlineKeyboard } from "grammy";
import type { ReaderDevice } from "./db.js";
import { deviceTypeLabel } from "./devices.js";
import type { DeliveryStrategy } from "./delivery-plan.js";
import type { FlibustaBook } from "./search/flibusta.js";

// Texts are rendered as HTML (parse_mode: "HTML" on the calling side).
// Dynamic values are escaped — otherwise <, >, & in titles break the parsing.

const esc = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// "15349" → "15 349" — a thousands separator, easier to compare popularity.
const fmtNum = (s: string): string => s.replace(/\B(?=(\d{3})+(?!\d))/g, " ");

// Pagination: 5 books per page, up to 3 pages (top-15). Continuous numbering —
// book #7 on page 2 stays #7, unambiguously mapped to the book index.
const PER_PAGE = 5;
const MAX_PAGES = 3;

// Ranked list text with contrast: a bold anchor title,
// a bold download count (the "which is better" metric), italic — translator/series.
export function bookListText(books: FlibustaBook[], query?: string, page = 0): string {
  const start = page * PER_PAGE;
  const slice = books.slice(start, start + PER_PAGE);
  const header = query ? `Найдено по запросу «${esc(query)}»:` : "Что нашёл:";
  const items = slice.map((b, i) => listItem(start + i + 1, b));
  const pages = Math.min(MAX_PAGES, Math.ceil(books.length / PER_PAGE));
  const footer =
    pages > 1
      ? `\n\nСтраница ${page + 1} из ${pages}. Нажми номер, чтобы скачать.`
      : "\n\n<i>Нажми номер, чтобы скачать.</i>";
  return [header, "", items.join("\n\n"), footer].join("\n");
}

function listItem(n: number, b: FlibustaBook): string {
  const lines = [`<b>${n}. ${esc(b.title)}</b>${b.author ? ` — ${esc(b.author)}` : ""}`];
  const facts: string[] = [];
  if (b.formats.length) facts.push(b.formats.map((f) => f.toUpperCase()).join(", "));
  if (b.size) facts.push(esc(b.size));
  if (b.downloadsCount) facts.push(`<b>${fmtNum(esc(b.downloadsCount))}</b> скач.`);
  if (facts.length) lines.push(facts.join(" · "));
  const extra: string[] = [];
  if (b.translator) extra.push("пер. " + esc(b.translator.slice(0, 40)));
  if (b.series) extra.push(esc(b.series));
  if (extra.length) lines.push("<i>" + extra.join(" · ") + "</i>");
  return lines.join("\n");
}

// Book card: bold title, structured metadata, description.
export function bookCardText(b: FlibustaBook): string {
  const lines = [`<b>${esc(b.title)}</b>`];
  if (b.author) lines.push(`Автор: ${esc(b.author)}`);
  if (b.category) lines.push(`Жанр: ${esc(b.category)}`);
  const meta: string[] = [];
  if (b.translator) meta.push(`Перевод: ${esc(b.translator)}`);
  if (b.series) meta.push(`Серия: ${esc(b.series)}`);
  if (b.language) meta.push(`Язык: ${esc(b.language)}`);
  if (b.size) meta.push(`Размер: ${esc(b.size)}`);
  if (b.downloadsCount) meta.push(`Скачиваний: <b>${fmtNum(esc(b.downloadsCount))}</b>`);
  if (meta.length) { lines.push(""); lines.push(meta.join("\n")); }
  if (b.description) { lines.push(""); lines.push(esc(b.description.slice(0, 900))); }
  lines.push("");
  lines.push(b.formats.length ? "Выбери формат для скачивания:" : "Форматы не определены.");
  return lines.join("\n");
}

// Number buttons (continuous, book:globalIdx) + page navigation.
export function bookListKeyboard(books: FlibustaBook[], page = 0): InlineKeyboard {
  const kb = new InlineKeyboard();
  const start = page * PER_PAGE;
  const slice = books.slice(start, start + PER_PAGE);
  slice.forEach((_b, i) => kb.text(String(start + i + 1), `book:${start + i}`));
  const pages = Math.min(MAX_PAGES, Math.ceil(books.length / PER_PAGE));
  if (pages > 1) {
    kb.row();
    if (page > 0) kb.text("‹ Назад", `page:${page - 1}`);
    kb.text(`${page + 1}/${pages}`, "noop");
    if (page < pages - 1) kb.text("Вперёд ›", `page:${page + 1}`);
  }
  return kb;
}

// Book formats, e-reader delivery, and back to the list.
export function formatsKeyboard(book: FlibustaBook, index: number, hasDevices = false): InlineKeyboard {
  const kb = new InlineKeyboard();
  for (const fmt of book.formats) kb.text(fmt.toUpperCase(), `fmt:${index}:${fmt}`);
  if (hasDevices) {
    kb.row();
    kb.text("📨 На читалку", `mailbook:${index}`);
  }
  kb.row();
  kb.text("← Назад к списку", "list");
  return kb;
}

export function devicesText(devices: ReaderDevice[]): string {
  if (!devices.length) return "Читалки пока не добавлены.";
  return ["Ваши читалки:", "", ...devices.map((device) => {
    const marker = device.isDefault ? "⭐ " : "";
    return `${marker}<b>${esc(device.name)}</b> · ${deviceTypeLabel(device.type)} · ${device.format.toUpperCase()}\n<code>${esc(device.email)}</code>`;
  })].join("\n\n");
}

export function settingsKeyboard(devices: ReaderDevice[]): InlineKeyboard {
  const kb = new InlineKeyboard();
  for (const device of devices) {
    kb.text(`${device.isDefault ? "⭐ " : ""}${device.name}`, `device:view:${device.id}`).row();
  }
  kb.text("➕ Добавить читалку", "device:add");
  return kb;
}

export function deviceKeyboard(device: ReaderDevice): InlineKeyboard {
  const kb = new InlineKeyboard();
  if (!device.isDefault) kb.text("⭐ Сделать основной", `device:default:${device.id}`).row();
  kb.text("✏️ Название", `device:rename:${device.id}`)
    .text("✉️ Email", `device:email:${device.id}`).row();
  if (device.type === "pocketbook") kb.text("📄 Формат", `device:format:${device.id}`).row();
  kb.text("🗑 Удалить", `device:delete:${device.id}`).row();
  kb.text("← К списку", "device:list");
  return kb;
}

export function deviceDeleteKeyboard(deviceId: number): InlineKeyboard {
  return new InlineKeyboard()
    .text("Удалить", `device:delete-confirm:${deviceId}`)
    .text("Отмена", `device:view:${deviceId}`);
}

export function deviceFormatKeyboard(deviceId: number): InlineKeyboard {
  return new InlineKeyboard()
    .text("EPUB", `device:format-set:${deviceId}:epub`)
    .text("FB2", `device:format-set:${deviceId}:fb2`)
    .row()
    .text("Отмена", `device:view:${deviceId}`);
}

export function deviceTypeKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text("Kindle", "device:add-type:kindle")
    .text("PocketBook", "device:add-type:pocketbook")
    .row()
    .text("Отмена", "device:list");
}

export function articleDeliveryDeviceKeyboard(devices: ReaderDevice[], requestId: string): InlineKeyboard {
  const kb = new InlineKeyboard();
  for (const device of devices) {
    kb.text(`${device.isDefault ? "⭐ " : ""}${device.name}`, `sendarticle:${requestId}:${device.id}`).row();
  }
  kb.text("Отмена", `cancelarticle:${requestId}`);
  return kb;
}

export function deliveryStrategyKeyboard(bookIndex: number, deviceId: number, strategies: DeliveryStrategy[]): InlineKeyboard {
  const kb = new InlineKeyboard();
  strategies.forEach((strategy, index) => {
    kb.text(`${strategy.recommended ? "⭐ " : ""}${strategy.label}`, `deliver:${bookIndex}:${deviceId}:${index}`).row();
  });
  kb.text("← К выбору читалки", `mailbook:${bookIndex}`);
  return kb;
}

export function deliveryDeviceKeyboard(devices: ReaderDevice[], bookIndex: number): InlineKeyboard {
  const kb = new InlineKeyboard();
  for (const device of devices) {
    kb.text(`${device.isDefault ? "⭐ " : ""}${device.name}`, `sendto:${bookIndex}:${device.id}`).row();
  }
  kb.text("← Назад", `book:${bookIndex}`);
  return kb;
}
