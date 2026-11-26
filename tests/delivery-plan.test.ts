import { describe, expect, it } from "vitest";
import { planBookDelivery } from "../src/delivery-plan.js";

const kindle = { id: 1, userId: 1, name: "Kindle", type: "kindle", email: "x@kindle.com", format: "epub", isDefault: true } as const;
const pocketbook = { id: 2, userId: 1, name: "PocketBook", type: "pocketbook", email: "x@pbsync.com", format: "fb2", isDefault: false } as const;

const book = (formats: string[]) => ({ title: "Book", formats, downloads: formats.map((format) => ({ format, link: `/b/1/${format}` })) }) as any;

describe("book delivery planning", () => {
  it("prefers direct device format when available", () => {
    expect(planBookDelivery(book(["epub", "pdf"]), kindle)[0]).toMatchObject({ kind: "direct", sourceFormat: "epub", outputFormat: "epub" });
    expect(planBookDelivery(book(["fb2", "epub"]), pocketbook)[0]).toMatchObject({ kind: "direct", sourceFormat: "fb2", outputFormat: "fb2" });
  });

  it("offers original PDF and text-PDF conversion for both readers", () => {
    for (const device of [kindle, pocketbook]) {
      expect(planBookDelivery(book(["pdf"]), device)).toEqual([
        expect.objectContaining({ kind: "direct", sourceFormat: "pdf", outputFormat: "pdf", recommended: true }),
        expect.objectContaining({ kind: "convert", sourceFormat: "pdf", outputFormat: "epub" }),
      ]);
    }
  });

  it.each(["fb2", "mobi", "azw3", "docx", "rtf", "html", "txt"])("offers %s to EPUB when no direct format exists", (format) => {
    const plans = planBookDelivery(book([format]), kindle);
    expect(plans).toContainEqual(expect.objectContaining({ kind: "convert", sourceFormat: format, outputFormat: "epub" }));
  });

  it("does not promise conversion for unsupported DJVU", () => {
    expect(planBookDelivery(book(["djvu"]), kindle)).toEqual([]);
  });
});
