import { describe, it, expect } from "vitest";
import {
  compareVersions,
  isUpdateAvailable,
  isUpdateRequired,
  parseUpdateManifest,
  verifySha256Hex,
  isUpdateSnoozed,
  snoozeUpdate,
  UPDATE_SNOOZE_MS,
  type KeyValueStorageLike,
} from "./updater";

function createMemoryStorage(): KeyValueStorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

describe("Shared In-App Updater helpers", () => {
  it("should compare semantic versions accurately", () => {
    expect(compareVersions("1.0.6", "1.0.6")).toBe(0);
    expect(compareVersions("1.0.6", "1.0.7")).toBe(-1);
    expect(compareVersions("2.0.0", "1.9.9")).toBe(1);
    expect(compareVersions("v1.2.0", "1.2.0")).toBe(0);
    expect(isUpdateAvailable("1.0.6", "2.0.0")).toBe(true);
    expect(isUpdateAvailable("2.0.0", "2.0.0")).toBe(false);
    expect(isUpdateRequired("1.0.6", "2.0.0")).toBe(true);
    expect(isUpdateRequired("2.0.0", "2.0.0")).toBe(false);
  });

  it("should enforce 24-hour snooze per version", () => {
    const store = createMemoryStorage();
    const t0 = 1_700_000_000_000;
    expect(isUpdateSnoozed("2.0.0", store, t0)).toBe(false);
    snoozeUpdate("2.0.0", store, t0);
    expect(isUpdateSnoozed("2.0.0", store, t0 + 1000)).toBe(true);
    expect(isUpdateSnoozed("2.0.1", store, t0 + 1000)).toBe(false);
    expect(isUpdateSnoozed("2.0.0", store, t0 + UPDATE_SNOOZE_MS + 1)).toBe(
      false,
    );
  });

  it("should parse valid latest.json manifest and reject bad signature, sha256, or android inside platforms", () => {
    const validSha = "a".repeat(64);
    const validSig = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWdu";
    const parsed = parseUpdateManifest({
      version: "2.0.0",
      notes: "Real E2EE + calling fixes",
      pub_date: "2027-01-01T00:00:00Z",
      minSupportedVersion: "2.0.0",
      platforms: {
        "windows-x86_64": {
          url: "https://github.com/spartacus-coder/CampusMesh/releases/download/v2.0.0/CampusMesh_2.0.0_x64-setup.exe",
          signature: validSig,
        },
        "darwin-aarch64": {
          url: "https://github.com/spartacus-coder/CampusMesh/releases/download/v2.0.0/CampusMesh_2.0.0_aarch64.app.tar.gz",
          signature: validSig,
        },
      },
      android: {
        url: "https://github.com/spartacus-coder/CampusMesh/releases/download/v2.0.0/CampusMesh_2.0.0.apk",
        sha256: validSha,
        versionCode: 20000,
      },
    });
    expect(parsed.version).toBe("2.0.0");
    expect(parsed.minSupportedVersion).toBe("2.0.0");
    expect(parsed.platforms["windows-x86_64"]?.signature).toBe(validSig);
    expect(parsed.platforms["darwin-aarch64"]?.signature).toBe(validSig);
    expect(parsed.android?.versionCode).toBe(20000);

    // Reject android placed inside platforms (breaks Tauri static updater parsing)
    expect(() =>
      parseUpdateManifest({
        version: "2.0.0",
        pub_date: "2027-01-01T00:00:00Z",
        platforms: {
          android: {
            url: "https://example.com/app.apk",
            sha256: validSha,
            versionCode: 20000,
          },
        },
      }),
    ).toThrow(/top-level/);

    // Reject missing/short desktop signature
    expect(() =>
      parseUpdateManifest({
        version: "2.0.0",
        pub_date: "2027-01-01T00:00:00Z",
        platforms: {
          "windows-x86_64": {
            url: "https://example.com/setup.exe",
            signature: "short",
          },
        },
      }),
    ).toThrow(/signature/);

    // Reject arbitrary platforms entry without signature
    expect(() =>
      parseUpdateManifest({
        version: "2.0.0",
        pub_date: "2027-01-01T00:00:00Z",
        platforms: {
          "linux-x86_64": {
            url: "https://example.com/app.AppImage",
          },
        },
      }),
    ).toThrow(/signature/);

    // Reject invalid Android sha256
    expect(() =>
      parseUpdateManifest({
        version: "2.0.0",
        pub_date: "2027-01-01T00:00:00Z",
        platforms: {},
        android: {
          url: "https://example.com/app.apk",
          sha256: "not-hex",
          versionCode: 20000,
        },
      }),
    ).toThrow(/sha256/);

    // Reject non-HTTPS download URL
    expect(() =>
      parseUpdateManifest({
        version: "2.0.0",
        pub_date: "2027-01-01T00:00:00Z",
        platforms: {},
        android: {
          url: "http://insecure.example/app.apk",
          sha256: validSha,
          versionCode: 20000,
        },
      }),
    ).toThrow(/HTTPS/);
  });

  it("should verify SHA-256 checksums and reject mismatches", async () => {
    const data = new TextEncoder().encode("campusmesh-apk-bytes");
    const expectedHash =
      "35484cb27e11160de2a9a7d5897a710f562e59f932a17f5e94179a1230f114b8";
    const digest = new Uint8Array(
      await crypto.subtle.digest("SHA-256", data as unknown as ArrayBuffer),
    );
    const actualHex = Array.from(digest)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    expect(await verifySha256Hex(data, actualHex)).toBe(true);
    expect(await verifySha256Hex(data, expectedHash)).toBe(false);
    expect(await verifySha256Hex(data, "bad")).toBe(false);
  });
});
