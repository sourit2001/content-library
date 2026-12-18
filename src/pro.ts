/**
 * Content Library Pro: the same AI features as "bring your own key", with the AI provided for you.
 * A subscription gives a license key; requests go through the Pro backend, which holds the model key.
 *
 * Fill in the three addresses below once the backend and the Stripe payment link exist.
 * While PRO_API_BASE is empty, nothing about Pro is shown anywhere in the plugin.
 */
import { requestUrl } from "obsidian";

/** Backend address, e.g. "https://content-library-pro.<account>.workers.dev" (no trailing slash). */
export const PRO_API_BASE = "";
/** Stripe Payment Link for subscribing. */
export const PRO_CHECKOUT_URL = "";
/** Stripe customer portal login link, for cancelling or changing the card. */
export const PRO_PORTAL_URL = "";

export function proEnabled(): boolean {
  return PRO_API_BASE.length > 0;
}

/** A random id for this device, kept outside the vault so syncing a vault doesn't share it. */
export function proDeviceId(): string {
  const storageKey = "content-library-pro-device";
  try {
    const existing = window.localStorage.getItem(storageKey);
    if (existing) return existing;
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
    window.localStorage.setItem(storageKey, id);
    return id;
  } catch {
    return "unknown-device";
  }
}

export function proHeaders(licenseKey: string): Record<string, string> {
  return { Authorization: `Bearer ${licenseKey.trim()}`, "X-Device-Id": proDeviceId() };
}

export interface ProLicenseInfo {
  status: string;
  periodEnd: number;
  devices: number;
  maxDevices: number;
  requests: number;
  requestLimit: number;
}

/** Error code from the backend ("invalid_key", "inactive", "device_limit", "monthly_limit", …) or "network". */
export class ProError extends Error {
  constructor(public code: string, message: string) {
    super(message);
  }
}

export function proErrorFrom(status: number, body: unknown): ProError {
  const error = (body as { error?: { code?: unknown; message?: unknown } } | null)?.error;
  const code = typeof error?.code === "string" ? error.code : `http_${status}`;
  return new ProError(code, typeof error?.message === "string" ? error.message : `HTTP ${status}`);
}

/** Check a license key and register this device with it. */
export async function checkProLicense(licenseKey: string): Promise<ProLicenseInfo> {
  let response;
  try {
    response = await requestUrl({ url: `${PRO_API_BASE}/v1/license`, method: "GET", headers: proHeaders(licenseKey), throw: false });
  } catch {
    throw new ProError("network", "network");
  }
  let body: unknown = null;
  try {
    body = response.json;
  } catch {
    body = null;
  }
  if (response.status >= 400) throw proErrorFrom(response.status, body);
  return body as ProLicenseInfo;
}

/** Give this device's slot back (used when the key is removed from this device). */
export async function deactivateProDevice(licenseKey: string): Promise<void> {
  try {
    await requestUrl({ url: `${PRO_API_BASE}/v1/deactivate`, method: "POST", headers: proHeaders(licenseKey), throw: false });
  } catch {
    // best effort: an idle device frees its slot on its own after a month
  }
}
