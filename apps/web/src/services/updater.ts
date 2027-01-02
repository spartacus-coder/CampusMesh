/**
 * CampusMesh Shared Update Manifest Schema, SemVer Compare, Snooze & Integrity Verification
 * Pure TypeScript helpers shared by Desktop (Tauri), Android (Capacitor), and Web PWA.
 */

export const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours
export const UPDATE_SNOOZE_MS = 24 * 60 * 60 * 1000; // 24 hours
export const UPDATE_MANIFEST_URL =
  "https://github.com/spartacus-coder/CampusMesh/releases/latest/download/latest.json";
export const SNOOZE_STORAGE_KEY = "cm-update-snooze";

export interface DesktopPlatformAsset {
  url: string;
  signature: string;
}

export interface AndroidPlatformAsset {
  url: string;
  sha256: string;
  versionCode: number;
}

export interface UpdateManifest {
  version: string;
  notes: string;
  pub_date: string;
  minSupportedVersion: string;
  /**
   * Tauri static updater format: EVERY entry in `platforms` MUST have `{ url, signature }`.
   * Non-Tauri targets (like Android APK) live at the top level so `tauri-plugin-updater`
   * deserializes `HashMap<String, ReleaseManifestPlatform>` cleanly.
   */
  platforms: {
    "windows-x86_64"?: DesktopPlatformAsset | undefined;
    "darwin-aarch64"?: DesktopPlatformAsset | undefined;
    "darwin-x86_64"?: DesktopPlatformAsset | undefined;
    [key: string]: DesktopPlatformAsset | undefined;
  };
  android?: AndroidPlatformAsset | undefined;
}

export interface SnoozeState {
  version: string;
  until: number;
}

function parseSemverParts(raw: string): [number, number, number] {
  const cleaned = raw.trim().replace(/^v/i, "").split("-")[0] ?? "";
  const parts = cleaned.split(".");
  if (parts.length < 1 || parts.some((p) => !/^\d+$/.test(p))) {
    throw new Error(`Invalid semantic version: "${raw}"`);
  }
  return [Number(parts[0] ?? 0), Number(parts[1] ?? 0), Number(parts[2] ?? 0)];
}

/**
 * Compares two semver strings. Returns:
 *   -1 if a < b, 0 if a === b, +1 if a > b.
 */
export function compareVersions(a: string, b: string): number {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  for (let i = 0; i < 3; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da < db) return -1;
    if (da > db) return 1;
  }
  return 0;
}

export function isUpdateAvailable(
  currentVersion: string,
  latestVersion: string,
): boolean {
  return compareVersions(currentVersion, latestVersion) < 0;
}

export function isUpdateRequired(
  currentVersion: string,
  minSupportedVersion: string,
): boolean {
  return compareVersions(currentVersion, minSupportedVersion) < 0;
}

function isValidHttpsUrl(raw: unknown): raw is string {
  if (typeof raw !== "string" || !raw.startsWith("https://")) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function parseDesktopAsset(
  raw: unknown,
  label: string,
): DesktopPlatformAsset | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object") {
    throw new Error(`Invalid platform entry for ${label}`);
  }
  const obj = raw as Record<string, unknown>;
  if (!isValidHttpsUrl(obj["url"])) {
    throw new Error(`Invalid HTTPS url for ${label}`);
  }
  if (
    typeof obj["signature"] !== "string" ||
    obj["signature"].trim().length < 16
  ) {
    throw new Error(`Missing or invalid updater signature for ${label}`);
  }
  return {
    url: obj["url"],
    signature: obj["signature"].trim(),
  };
}

function parseAndroidAsset(raw: unknown): AndroidPlatformAsset | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object") {
    throw new Error("Invalid platform entry for android");
  }
  const obj = raw as Record<string, unknown>;
  if (!isValidHttpsUrl(obj["url"])) {
    throw new Error("Invalid HTTPS url for android");
  }
  if (
    typeof obj["sha256"] !== "string" ||
    !/^[0-9a-fA-F]{64}$/.test(obj["sha256"])
  ) {
    throw new Error("Invalid Android APK sha256 (must be 64 hex characters)");
  }
  if (
    typeof obj["versionCode"] !== "number" ||
    !Number.isInteger(obj["versionCode"]) ||
    obj["versionCode"] <= 0
  ) {
    throw new Error("Invalid Android versionCode");
  }
  return {
    url: obj["url"],
    sha256: obj["sha256"].toLowerCase(),
    versionCode: obj["versionCode"],
  };
}

/**
 * Strictly validates a downloaded `latest.json` update manifest.
 */
export function parseUpdateManifest(raw: unknown): UpdateManifest {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("Update manifest must be a JSON object");
  }
  const m = raw as Record<string, unknown>;
  if (typeof m["version"] !== "string" || !m["version"].trim()) {
    throw new Error("Update manifest missing version");
  }
  // Validate semver
  parseSemverParts(m["version"]);

  const minSupported =
    typeof m["minSupportedVersion"] === "string" &&
    m["minSupportedVersion"].trim()
      ? m["minSupportedVersion"]
      : m["version"];
  parseSemverParts(minSupported);

  if (typeof m["pub_date"] !== "string" || !m["pub_date"].trim()) {
    throw new Error("Update manifest missing pub_date");
  }
  if (typeof m["platforms"] !== "object" || m["platforms"] === null) {
    throw new Error("Update manifest missing platforms object");
  }
  const p = m["platforms"] as Record<string, unknown>;
  const platforms: UpdateManifest["platforms"] = {};
  for (const [key, value] of Object.entries(p)) {
    if (key === "android") {
      throw new Error(
        "android must be a top-level field, not inside platforms (breaks Tauri updater)",
      );
    }
    const parsed = parseDesktopAsset(value, key);
    if (parsed) {
      platforms[key] = parsed;
    }
  }

  return {
    version: m["version"].trim(),
    notes: typeof m["notes"] === "string" ? m["notes"] : "",
    pub_date: m["pub_date"].trim(),
    minSupportedVersion: minSupported.trim(),
    platforms,
    android: parseAndroidAsset(m["android"]),
  };
}

/**
 * Computes SHA-256 hex digest using WebCrypto and checks constant-time equality.
 */
export async function verifySha256Hex(
  bytes: Uint8Array,
  expectedSha256Hex: string,
): Promise<boolean> {
  if (!/^[0-9a-fA-F]{64}$/.test(expectedSha256Hex)) return false;
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", bytes as unknown as ArrayBuffer),
  );
  let actual = "";
  for (let i = 0; i < digest.byteLength; i++) {
    actual += digest[i]!.toString(16).padStart(2, "0");
  }
  const expected = expectedSha256Hex.toLowerCase();
  if (actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < actual.length; i++) {
    diff |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

export interface KeyValueStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function isUpdateSnoozed(
  version: string,
  storage: KeyValueStorageLike | undefined = typeof localStorage !== "undefined"
    ? localStorage
    : undefined,
  now = Date.now(),
): boolean {
  if (!storage) return false;
  try {
    const raw = storage.getItem(SNOOZE_STORAGE_KEY);
    if (!raw) return false;
    const state = JSON.parse(raw) as Partial<SnoozeState>;
    return (
      state.version === version &&
      typeof state.until === "number" &&
      now < state.until
    );
  } catch {
    return false;
  }
}

export function snoozeUpdate(
  version: string,
  storage: KeyValueStorageLike | undefined = typeof localStorage !== "undefined"
    ? localStorage
    : undefined,
  now = Date.now(),
): SnoozeState {
  const state: SnoozeState = {
    version,
    until: now + UPDATE_SNOOZE_MS,
  };
  storage?.setItem(SNOOZE_STORAGE_KEY, JSON.stringify(state));
  return state;
}

export function clearUpdateSnooze(
  storage: KeyValueStorageLike | undefined = typeof localStorage !== "undefined"
    ? localStorage
    : undefined,
): void {
  storage?.removeItem(SNOOZE_STORAGE_KEY);
}
