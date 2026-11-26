import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createDb, type Db } from "../src/db.js";

describe("db", () => {
  let db: Db;
  // topBooks/getStats and similar windows count from Date.now(). We pin now=epoch
  // so that sinceTs(days) goes negative and events with small ts fall inside the window.
  beforeEach(() => { vi.useFakeTimers({ now: new Date(0) }); db = createDb(":memory:"); });
  afterEach(() => { db.close(); vi.useRealTimers(); });

  it("inserts and counts a search event", () => {
    db.logEvent({ ts: 1000, user_id: 42, event_type: "search", query: "шерлок" });
    expect(db.countEventsSince(42, 999, 1001)).toBe(1);
  });

  it("inserts a download event with book fields", () => {
    db.logEvent({
      ts: 2000, user_id: 42, event_type: "download",
      book_title: "Глория Скотт", book_id: 214600, author: "Конан Дойль",
      genre: "детектив", format: "fb2", size_bytes: 62000,
    });
    const rows = db.topBooks(30);
    expect(rows[0].book_title).toBe("Глория Скотт");
    expect(rows[0].cnt).toBe(1);
  });

  it("rate limit counter sums search+download in window", () => {
    db.logEvent({ ts: 100, user_id: 7, event_type: "search", query: "a" });
    db.logEvent({ ts: 110, user_id: 7, event_type: "download", book_title: "b", book_id: 1 });
    expect(db.countEventsSince(7, 0, 120)).toBe(2);
  });

  it("cleanupOldEvents removes rows older than ttl", () => {
    db.logEvent({ ts: 1, user_id: 1, event_type: "search", query: "old" });
    db.logEvent({ ts: 9999, user_id: 1, event_type: "search", query: "new" });
    const removed = db.cleanupOldEvents(5000);
    expect(removed).toBe(1);
  });

  it("stores reader devices per owner and enforces ownership", () => {
    const kindle = db.addDevice({
      userId: 1, name: "Kindle", type: "kindle", email: "reader@kindle.com", format: "epub",
    });
    const pocketbook = db.addDevice({
      userId: 1, name: "PocketBook", type: "pocketbook", email: "reader@pbsync.com", format: "fb2",
    });

    expect(kindle.isDefault).toBe(true);
    expect(pocketbook.isDefault).toBe(false);
    expect(db.listDevices(1)).toHaveLength(2);
    expect(db.getDevice(2, kindle.id)).toBeUndefined();
    expect(db.updateDevice(2, kindle.id, { name: "stolen" })).toBeUndefined();
    expect(db.deleteDevice(2, kindle.id)).toBe(false);
  });

  it("keeps exactly one default device", () => {
    const first = db.addDevice({
      userId: 1, name: "Kindle", type: "kindle", email: "one@kindle.com", format: "epub",
    });
    const second = db.addDevice({
      userId: 1, name: "PocketBook", type: "pocketbook", email: "two@pbsync.com", format: "fb2",
    });

    db.updateDevice(1, second.id, { isDefault: true });
    expect(db.listDevices(1).filter((device) => device.isDefault)).toEqual([
      expect.objectContaining({ id: second.id }),
    ]);

    db.deleteDevice(1, second.id);
    expect(db.getDevice(1, first.id)?.isDefault).toBe(true);
  });

  it("rejects duplicate device names and emails for one owner", () => {
    db.addDevice({
      userId: 1, name: "Kindle", type: "kindle", email: "reader@kindle.com", format: "epub",
    });
    expect(() => db.addDevice({
      userId: 1, name: "kindle", type: "kindle", email: "other@kindle.com", format: "epub",
    })).toThrow();
    expect(() => db.addDevice({
      userId: 1, name: "Other", type: "kindle", email: "READER@kindle.com", format: "epub",
    })).toThrow();
    expect(() => db.addDevice({
      userId: 2, name: "Kindle", type: "kindle", email: "reader@kindle.com", format: "epub",
    })).not.toThrow();
  });

  it("updates device fields without changing its type or owner", () => {
    const device = db.addDevice({
      userId: 1, name: "PocketBook", type: "pocketbook", email: "old@pbsync.com", format: "fb2",
    });
    const updated = db.updateDevice(1, device.id, {
      name: "PocketBook 623", email: "new@pbsync.com", format: "epub",
    });
    expect(updated).toMatchObject({
      userId: 1, type: "pocketbook", name: "PocketBook 623",
      email: "new@pbsync.com", format: "epub",
    });
  });

  it("getStats aggregates totals", () => {
    db.logEvent({ ts: 100, user_id: 1, event_type: "search", query: "x" });
    db.logEvent({ ts: 100, user_id: 2, event_type: "download", book_title: "y", book_id: 1, format: "epub", size_bytes: 10 });
    const s = db.getStats(30);
    expect(s.totalSearches).toBe(1);
    expect(s.totalDownloads).toBe(1);
    expect(s.activeUsers).toBe(2);
  });
});