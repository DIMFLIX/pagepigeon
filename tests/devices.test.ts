import { describe, expect, it } from "vitest";
import {
  assertDeviceFormat,
  defaultFormat,
  normalizeDeviceEmail,
  normalizeDeviceName,
} from "../src/devices.js";

describe("reader device validation", () => {
  it("normalizes names and device emails", () => {
    expect(normalizeDeviceName("  PocketBook   623 ")).toBe("PocketBook 623");
    expect(normalizeDeviceEmail(" READER@PBSYNC.COM ", "pocketbook")).toBe("reader@pbsync.com");
  });

  it("restricts delivery domains by device type", () => {
    expect(() => normalizeDeviceEmail("reader@pbsync.com", "kindle")).toThrow(/@kindle\.com/i);
    expect(() => normalizeDeviceEmail("reader@kindle.com", "pocketbook")).toThrow(/@pbsync\.com/i);
  });

  it("uses safe default formats", () => {
    expect(defaultFormat("kindle")).toBe("epub");
    expect(defaultFormat("pocketbook")).toBe("fb2");
    expect(() => assertDeviceFormat("kindle", "fb2")).toThrow();
    expect(() => assertDeviceFormat("pocketbook", "epub")).not.toThrow();
  });
});
