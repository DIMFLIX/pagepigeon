import Database from "better-sqlite3";

export type EventInput = {
  ts: number;
  user_id: number;
  event_type: "search" | "download";
  query?: string;
  book_title?: string;
  book_id?: number;
  author?: string;
  genre?: string;
  format?: string;
  size_bytes?: number;
};

export type DeviceType = "kindle" | "pocketbook";
export type DeviceFormat = "epub" | "fb2";

export type ReaderDevice = {
  id: number;
  userId: number;
  name: string;
  type: DeviceType;
  email: string;
  format: DeviceFormat;
  isDefault: boolean;
};

export type NewReaderDevice = Omit<ReaderDevice, "id" | "isDefault"> & {
  isDefault?: boolean;
};

export type ReaderDevicePatch = Partial<Pick<ReaderDevice, "name" | "email" | "format" | "isDefault">>;

export type Db = {
  logEvent(e: EventInput): void;
  countEventsSince(userId: number, fromTs: number, toTs: number): number;
  countSince(userId: number, eventType: "search" | "download", fromTs: number): number;
  topBooks(days: number): { book_title: string; cnt: number }[];
  topAuthors(days: number): { author: string; cnt: number }[];
  topFormats(days: number): { format: string; cnt: number }[];
  activeUsers(days: number): { user_id: number; cnt: number }[];
  getStats(days: number): {
    totalSearches: number; totalDownloads: number; activeUsers: number;
  };
  cleanupOldEvents(olderThanTs: number): number;
  listDevices(userId: number): ReaderDevice[];
  getDevice(userId: number, deviceId: number): ReaderDevice | undefined;
  addDevice(device: NewReaderDevice): ReaderDevice;
  updateDevice(userId: number, deviceId: number, patch: ReaderDevicePatch): ReaderDevice | undefined;
  deleteDevice(userId: number, deviceId: number): boolean;
  close(): void;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  query TEXT,
  book_title TEXT,
  book_id INTEGER,
  author TEXT,
  genre TEXT,
  format TEXT,
  size_bytes INTEGER
);
CREATE INDEX IF NOT EXISTS idx_events_user_ts ON events(user_id, ts);
CREATE INDEX IF NOT EXISTS idx_events_type_ts ON events(event_type, ts);

CREATE TABLE IF NOT EXISTS user_devices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL COLLATE NOCASE,
  device_type TEXT NOT NULL CHECK (device_type IN ('kindle', 'pocketbook')),
  email TEXT NOT NULL COLLATE NOCASE,
  format TEXT NOT NULL CHECK (format IN ('epub', 'fb2')),
  is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE (user_id, name),
  UNIQUE (user_id, email)
);
CREATE INDEX IF NOT EXISTS idx_user_devices_owner ON user_devices(user_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_user_devices_default
  ON user_devices(user_id) WHERE is_default = 1;
`;

type DeviceRow = {
  id: number;
  user_id: number;
  name: string;
  device_type: DeviceType;
  email: string;
  format: DeviceFormat;
  is_default: number;
};

function toDevice(row: DeviceRow): ReaderDevice {
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    type: row.device_type,
    email: row.email,
    format: row.format,
    isDefault: row.is_default === 1,
  };
}

export function createDb(path: string): Db {
  const d = new Database(path);
  d.pragma("foreign_keys = ON");
  d.exec(SCHEMA);

  const insertEvent = d.prepare(`INSERT INTO events
    (ts, user_id, event_type, query, book_title, book_id, author, genre, format, size_bytes)
    VALUES (@ts, @user_id, @event_type, @query, @book_title, @book_id, @author, @genre, @format, @size_bytes)`);
  const listDevices = d.prepare(`SELECT id, user_id, name, device_type, email, format, is_default
    FROM user_devices WHERE user_id=? ORDER BY is_default DESC, name COLLATE NOCASE, id`);
  const getDevice = d.prepare(`SELECT id, user_id, name, device_type, email, format, is_default
    FROM user_devices WHERE user_id=? AND id=?`);
  const countDevices = d.prepare(`SELECT COUNT(*) AS count FROM user_devices WHERE user_id=?`);
  const clearDefault = d.prepare(`UPDATE user_devices SET is_default=0, updated_at=unixepoch()
    WHERE user_id=? AND is_default=1`);
  const insertDevice = d.prepare(`INSERT INTO user_devices
    (user_id, name, device_type, email, format, is_default)
    VALUES (@userId, @name, @type, @email, @format, @isDefault)`);
  const updateDevice = d.prepare(`UPDATE user_devices
    SET name=@name, email=@email, format=@format, is_default=@isDefault, updated_at=unixepoch()
    WHERE user_id=@userId AND id=@id`);
  const removeDevice = d.prepare(`DELETE FROM user_devices WHERE user_id=? AND id=?`);
  const pickDefault = d.prepare(`UPDATE user_devices SET is_default=1, updated_at=unixepoch()
    WHERE id=(SELECT id FROM user_devices WHERE user_id=? ORDER BY name COLLATE NOCASE, id LIMIT 1)`);

  const addDevice = d.transaction((device: NewReaderDevice): ReaderDevice => {
    const count = (countDevices.get(device.userId) as { count: number }).count;
    const isDefault = device.isDefault === true || count === 0;
    if (isDefault) clearDefault.run(device.userId);
    const result = insertDevice.run({ ...device, isDefault: isDefault ? 1 : 0 });
    return toDevice(getDevice.get(device.userId, Number(result.lastInsertRowid)) as DeviceRow);
  });

  const changeDevice = d.transaction((userId: number, deviceId: number, patch: ReaderDevicePatch): ReaderDevice | undefined => {
    const currentRow = getDevice.get(userId, deviceId) as DeviceRow | undefined;
    if (!currentRow) return undefined;
    const current = toDevice(currentRow);
    const next = {
      id: deviceId,
      userId,
      name: patch.name ?? current.name,
      email: patch.email ?? current.email,
      format: patch.format ?? current.format,
      isDefault: patch.isDefault ?? current.isDefault,
    };
    if (next.isDefault) clearDefault.run(userId);
    updateDevice.run({ ...next, isDefault: next.isDefault ? 1 : 0 });
    if (!next.isDefault && current.isDefault) pickDefault.run(userId);
    const row = getDevice.get(userId, deviceId) as DeviceRow | undefined;
    return row ? toDevice(row) : undefined;
  });

  const deleteDevice = d.transaction((userId: number, deviceId: number): boolean => {
    const current = getDevice.get(userId, deviceId) as DeviceRow | undefined;
    if (!current) return false;
    removeDevice.run(userId, deviceId);
    if (current.is_default === 1) pickDefault.run(userId);
    return true;
  });

  const sinceTs = (days: number): number =>
    Math.floor(Date.now() / 1000) - days * 86400;

  return {
    logEvent(e) {
      insertEvent.run({
        ts: e.ts, user_id: e.user_id, event_type: e.event_type,
        query: e.query ?? null, book_title: e.book_title ?? null,
        book_id: e.book_id ?? null, author: e.author ?? null,
        genre: e.genre ?? null, format: e.format ?? null,
        size_bytes: e.size_bytes ?? null,
      });
    },
    countEventsSince(userId, fromTs, toTs) {
      const row = d.prepare(
        `SELECT COUNT(*) c FROM events WHERE user_id=? AND ts>=? AND ts<?`
      ).get(userId, fromTs, toTs) as { c: number };
      return row.c;
    },
    countSince(userId, eventType, fromTs) {
      const row = d.prepare(
        `SELECT COUNT(*) c FROM events WHERE user_id=? AND event_type=? AND ts>=?`
      ).get(userId, eventType, fromTs) as { c: number };
      return row.c;
    },
    topBooks(days) {
      return d.prepare(
        `SELECT book_title, COUNT(*) cnt FROM events
         WHERE event_type='download' AND book_title IS NOT NULL AND ts>=?
         GROUP BY book_title ORDER BY cnt DESC LIMIT 10`
      ).all(sinceTs(days)) as { book_title: string; cnt: number }[];
    },
    topAuthors(days) {
      return d.prepare(
        `SELECT author, COUNT(*) cnt FROM events
         WHERE event_type='download' AND author IS NOT NULL AND ts>=?
         GROUP BY author ORDER BY cnt DESC LIMIT 10`
      ).all(sinceTs(days)) as { author: string; cnt: number }[];
    },
    topFormats(days) {
      return d.prepare(
        `SELECT format, COUNT(*) cnt FROM events
         WHERE event_type='download' AND format IS NOT NULL AND ts>=?
         GROUP BY format ORDER BY cnt DESC`
      ).all(sinceTs(days)) as { format: string; cnt: number }[];
    },
    activeUsers(days) {
      return d.prepare(
        `SELECT user_id, COUNT(*) cnt FROM events WHERE ts>=?
         GROUP BY user_id ORDER BY cnt DESC LIMIT 10`
      ).all(sinceTs(days)) as { user_id: number; cnt: number }[];
    },
    getStats(days) {
      const from = sinceTs(days);
      const stats = d.prepare(
        `SELECT SUM(event_type='search') sc, SUM(event_type='download') dl,
                COUNT(DISTINCT user_id) au FROM events WHERE ts>=?`
      ).get(from) as { sc: number | null; dl: number | null; au: number | null };
      return {
        totalSearches: stats.sc ?? 0, totalDownloads: stats.dl ?? 0, activeUsers: stats.au ?? 0,
      };
    },
    cleanupOldEvents(olderThanTs) {
      const result = d.prepare(`DELETE FROM events WHERE ts<?`).run(olderThanTs);
      return result.changes;
    },
    listDevices(userId) {
      return (listDevices.all(userId) as DeviceRow[]).map(toDevice);
    },
    getDevice(userId, deviceId) {
      const row = getDevice.get(userId, deviceId) as DeviceRow | undefined;
      return row ? toDevice(row) : undefined;
    },
    addDevice,
    updateDevice: changeDevice,
    deleteDevice,
    close() { d.close(); },
  };
}
