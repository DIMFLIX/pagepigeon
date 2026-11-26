import type { DeviceFormat, DeviceType, ReaderDevice } from "./db.js";

const EMAIL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+$/i;
const DOMAIN_BY_TYPE: Record<DeviceType, string> = {
  kindle: "kindle.com",
  pocketbook: "pbsync.com",
};

export function normalizeDeviceName(value: string): string {
  const name = value.replace(/\s+/g, " ").trim();
  if (!name || name.length > 40 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new Error("Название устройства должно содержать от 1 до 40 символов");
  }
  return name;
}

export function normalizeDeviceEmail(value: string, type: DeviceType): string {
  const email = value.trim().toLowerCase();
  if (!EMAIL_RE.test(email) || email.length > 254) {
    throw new Error("Некорректный email устройства");
  }
  const domain = email.slice(email.lastIndexOf("@") + 1);
  if (domain !== DOMAIN_BY_TYPE[type]) {
    throw new Error(type === "kindle"
      ? "Для Kindle нужен адрес @kindle.com"
      : "Для PocketBook нужен адрес @pbsync.com");
  }
  return email;
}

export function defaultFormat(type: DeviceType): DeviceFormat {
  return type === "kindle" ? "epub" : "fb2";
}

export function allowedFormats(type: DeviceType): DeviceFormat[] {
  return type === "kindle" ? ["epub"] : ["epub", "fb2"];
}

export function assertDeviceFormat(type: DeviceType, format: DeviceFormat): void {
  if (!allowedFormats(type).includes(format)) {
    throw new Error("Этот формат не поддерживается выбранным типом устройства");
  }
}

export function assertDeliverableDevice(device: ReaderDevice): void {
  normalizeDeviceName(device.name);
  normalizeDeviceEmail(device.email, device.type);
  assertDeviceFormat(device.type, device.format);
}

export function deviceTypeLabel(type: DeviceType): string {
  return type === "kindle" ? "Kindle" : "PocketBook";
}
