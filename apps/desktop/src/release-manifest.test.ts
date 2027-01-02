import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
// @ts-expect-error ESM release helper script has no .d.ts
import { generateLatestManifest } from "../../../scripts/generate-latest-json.mjs";
// @ts-expect-error ESM validator helper script has no .d.ts
import { validateLatestManifest } from "../../../scripts/validate-latest-json.mjs";

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

describe("Release Manifest Generator & Validator (CI Artifact Layout)", () => {
  it("should match versioned signed desktop artifacts, place android top-level, and read min-supported-version.txt", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-release-test-"));
    try {
      const winSig =
        "dW50cnVzdGVkIGNvbW1lbnQ6IHdpbmRvd3Mgc2lnbmF0dXJlIGZvciBjYW1wdXNtZXNo";
      const macArmSig =
        "dW50cnVzdGVkIGNvbW1lbnQ6IG1hY29zLWFybTY0IHNpZ25hdHVyZSBmb3IgY2FtcHVzbWVzaA==";
      const macX64Sig =
        "dW50cnVzdGVkIGNvbW1lbnQ6IG1hY29zLXg2NCBzaWduYXR1cmUgZm9yIGNhbXB1c21lc2g=";

      // Exact CI downloaded artifact directory layout
      writeFile(
        path.join(
          tmp,
          "CampusMesh-Windows-x64-Setup",
          "CampusMesh_2.1.0_x64-setup.exe",
        ),
        "win-installer-bytes",
      );
      writeFile(
        path.join(
          tmp,
          "CampusMesh-Windows-x64-Setup",
          "CampusMesh_2.1.0_x64-setup.exe.sig",
        ),
        winSig,
      );
      // Stable unversioned copies must NOT be selected by the generator
      writeFile(
        path.join(tmp, "CampusMesh-Windows-x64-Setup", "CampusMesh-setup.exe"),
        "win-installer-bytes",
      );
      writeFile(
        path.join(
          tmp,
          "CampusMesh-Windows-x64-Setup",
          "CampusMesh-portable.exe",
        ),
        "win-portable-bytes",
      );
      writeFile(
        path.join(
          tmp,
          "CampusMesh-Windows-x64-Setup",
          "CampusMesh-portable-swarm.zip",
        ),
        "win-zip-bytes",
      );

      // macOS aarch64 artifact layout
      writeFile(
        path.join(
          tmp,
          "CampusMesh-macOS-aarch64-apple-darwin",
          "CampusMesh_2.1.0_aarch64.app.tar.gz",
        ),
        "mac-arm-bundle",
      );
      writeFile(
        path.join(
          tmp,
          "CampusMesh-macOS-aarch64-apple-darwin",
          "CampusMesh_2.1.0_aarch64.app.tar.gz.sig",
        ),
        macArmSig,
      );
      writeFile(
        path.join(
          tmp,
          "CampusMesh-macOS-aarch64-apple-darwin",
          "CampusMesh-macOS-arm64.dmg",
        ),
        "mac-arm-dmg",
      );

      // macOS x86_64 artifact layout
      writeFile(
        path.join(
          tmp,
          "CampusMesh-macOS-x86_64-apple-darwin",
          "CampusMesh_2.1.0_x64.app.tar.gz",
        ),
        "mac-x64-bundle",
      );
      writeFile(
        path.join(
          tmp,
          "CampusMesh-macOS-x86_64-apple-darwin",
          "CampusMesh_2.1.0_x64.app.tar.gz.sig",
        ),
        macX64Sig,
      );
      writeFile(
        path.join(
          tmp,
          "CampusMesh-macOS-x86_64-apple-darwin",
          "CampusMesh-macOS-x64.dmg",
        ),
        "mac-x64-dmg",
      );

      // Android artifact layout
      writeFile(
        path.join(tmp, "CampusMesh-Android-APK", "CampusMesh_2.1.0.apk"),
        "android-apk-bytes",
      );
      writeFile(
        path.join(tmp, "CampusMesh-Android-APK", "CampusMesh.apk"),
        "android-apk-bytes",
      );

      const manifest = generateLatestManifest({
        dir: tmp,
        tag: "v2.1.0",
        repo: "spartacus-coder/CampusMesh",
        pubDate: "2027-01-02T15:00:00.000Z",
      });

      // Must read committed release/min-supported-version.txt (2.0.0), NOT default to 2.1.0
      expect(manifest.version).toBe("2.1.0");
      expect(manifest.minSupportedVersion).toBe("2.0.0");

      // Only signed versioned desktop entries in platforms
      expect(Object.keys(manifest.platforms).sort()).toEqual([
        "darwin-aarch64",
        "darwin-x86_64",
        "windows-x86_64",
      ]);
      expect(manifest.platforms["windows-x86_64"].url).toContain(
        "/v2.1.0/CampusMesh_2.1.0_x64-setup.exe",
      );
      expect(manifest.platforms["windows-x86_64"].signature).toBe(winSig);
      expect(manifest.platforms["darwin-aarch64"].url).toContain(
        "/v2.1.0/CampusMesh_2.1.0_aarch64.app.tar.gz",
      );
      expect(manifest.platforms["darwin-x86_64"].url).toContain(
        "/v2.1.0/CampusMesh_2.1.0_x64.app.tar.gz",
      );

      // Android MUST be top-level (not inside platforms)
      expect("android" in manifest.platforms).toBe(false);
      expect(manifest.android?.url).toContain("/v2.1.0/CampusMesh_2.1.0.apk");
      expect(manifest.android?.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(manifest.android?.versionCode).toBe(20100);

      // Validator accepts the generated manifest
      expect(validateLatestManifest(manifest)).toEqual([]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("should ignore unsigned desktop files and fail validation when android is inside platforms", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-release-unsigned-"));
    try {
      // Only unsigned versioned exe + unversioned setup.exe with fake sig
      writeFile(
        path.join(
          tmp,
          "CampusMesh-Windows-x64-Setup",
          "CampusMesh_2.0.0_x64-setup.exe",
        ),
        "unsigned-exe",
      );
      writeFile(
        path.join(tmp, "CampusMesh-Windows-x64-Setup", "CampusMesh-setup.exe"),
        "stable-exe",
      );
      writeFile(
        path.join(
          tmp,
          "CampusMesh-Windows-x64-Setup",
          "CampusMesh-setup.exe.sig",
        ),
        "dW50cnVzdGVkIGNvbW1lbnQ6IHVuc3VwcG9ydGVkLXVucmVm",
      );

      const manifest = generateLatestManifest({
        dir: tmp,
        tag: "v2.0.0",
        pubDate: "2027-01-02T15:00:00.000Z",
      });
      expect(manifest.platforms["windows-x86_64"]).toBeUndefined();
      expect(validateLatestManifest(manifest)).toEqual([]);

      // Reject android inside platforms
      const badErrors = validateLatestManifest({
        ...manifest,
        platforms: {
          android: {
            url: "https://example.com/CampusMesh_2.0.0.apk",
            sha256: "a".repeat(64),
            versionCode: 20000,
          },
        },
      });
      expect(
        badErrors.some((e: string) => e.includes("platforms.android")),
      ).toBe(true);

      // Reject missing signature in platforms
      const badSigErrors = validateLatestManifest({
        ...manifest,
        platforms: {
          "windows-x86_64": {
            url: "https://example.com/CampusMesh_2.0.0_x64-setup.exe",
            signature: "",
          },
        },
      });
      expect(badSigErrors.some((e: string) => e.includes("signature"))).toBe(
        true,
      );

      // Reject missing min-supported-version file when no override provided
      expect(() =>
        generateLatestManifest({
          dir: tmp,
          tag: "v2.0.0",
          minVersionFile: path.join(tmp, "does-not-exist.txt"),
        }),
      ).toThrow(/minSupportedVersion/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
