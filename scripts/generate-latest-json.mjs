#!/usr/bin/env node
/**
 * Generates Tauri-compatible `latest.json` release update manifest for CampusMesh.
 *
 * IMPORTANT: Tauri's static updater parses `platforms` as
 * `HashMap<String, ReleaseManifestPlatform>` where EVERY entry must have `{ url, signature }`.
 * Therefore Android lives at the top level under `"android": { url, sha256, versionCode }`.
 *
 * Usage:
 *   node scripts/generate-latest-json.mjs --dir release-artifacts --tag v2.0.0 [--min-version 2.0.0] --out latest.json
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";

const DEFAULT_MIN_SUPPORTED_FILE = path.resolve(
  import.meta.dirname,
  "..",
  "release",
  "min-supported-version.txt",
);

function walk(folder) {
  if (!fs.existsSync(folder)) return [];
  const results = [];
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    const full = path.join(folder, entry.name);
    if (entry.isDirectory()) results.push(...walk(full));
    else results.push(full);
  }
  return results;
}

function readSig(assetPath) {
  if (!assetPath) return "";
  const sigFile = `${assetPath}.sig`;
  return fs.existsSync(sigFile) ? fs.readFileSync(sigFile, "utf8").trim() : "";
}

function readMinSupportedVersion(explicitMinVersion, minVersionFile) {
  if (explicitMinVersion && explicitMinVersion.trim()) {
    return explicitMinVersion.trim().replace(/^v/i, "");
  }
  const filePath = minVersionFile || DEFAULT_MIN_SUPPORTED_FILE;
  if (!fs.existsSync(filePath)) {
    throw new Error(
      `Missing ${filePath}; refusing to default minSupportedVersion to release version.`,
    );
  }
  const value = fs.readFileSync(filePath, "utf8").trim().replace(/^v/i, "");
  if (!value) {
    throw new Error(
      `${filePath} is empty; refusing to default minSupportedVersion to release version.`,
    );
  }
  return value;
}

const VERSIONED_WIN_RE = /_\d+\.\d+\.\d+.*-setup\.exe$/i;
const VERSIONED_MAC_ARM_RE = /_\d+\.\d+\.\d+.*aarch64.*\.app\.tar\.gz$/i;
const VERSIONED_MAC_X64_RE = /_\d+\.\d+\.\d+.*(x64|x86_64).*\.app\.tar\.gz$/i;
const VERSIONED_APK_RE = /_\d+\.\d+\.\d+.*\.apk$/i;

export function generateLatestManifest({
  dir = "release-artifacts",
  tag,
  minVersion = "",
  minVersionFile = DEFAULT_MIN_SUPPORTED_FILE,
  notes = "",
  repo = process.env.GITHUB_REPOSITORY || "spartacus-coder/CampusMesh",
  pubDate = new Date().toISOString(),
}) {
  if (!tag || !tag.trim()) {
    throw new Error("--tag is required (e.g. v2.0.0)");
  }
  const cleanTag = tag.trim();
  const version = cleanTag.replace(/^v/i, "");
  const minSupportedVersion = readMinSupportedVersion(
    minVersion,
    minVersionFile,
  );
  const baseUrl = `https://github.com/${repo}/releases/download/${cleanTag}`;

  const parts = version
    .split("-")[0]
    .split(".")
    .map((n) => Number(n));
  const versionCode =
    (parts[0] || 0) * 10000 + (parts[1] || 0) * 100 + (parts[2] || 0);

  const files = walk(path.resolve(dir));
  const findSigned = (pattern) =>
    files.find((f) => pattern.test(path.basename(f)) && readSig(f).length > 0);

  const platforms = {};

  // Windows x86_64: only versioned installer that has a matching .sig
  const winExe = findSigned(VERSIONED_WIN_RE);
  if (winExe) {
    platforms["windows-x86_64"] = {
      url: `${baseUrl}/${path.basename(winExe)}`,
      signature: readSig(winExe),
    };
  }

  // macOS aarch64: only versioned .app.tar.gz that has a matching .sig
  const macArm = findSigned(VERSIONED_MAC_ARM_RE);
  if (macArm) {
    platforms["darwin-aarch64"] = {
      url: `${baseUrl}/${path.basename(macArm)}`,
      signature: readSig(macArm),
    };
  }

  // macOS x86_64: only versioned .app.tar.gz that has a matching .sig
  const macX64 = findSigned(VERSIONED_MAC_X64_RE);
  if (macX64) {
    platforms["darwin-x86_64"] = {
      url: `${baseUrl}/${path.basename(macX64)}`,
      signature: readSig(macX64),
    };
  }

  const manifest = {
    version,
    notes: notes || `CampusMesh ${cleanTag} release`,
    pub_date: pubDate,
    minSupportedVersion,
    platforms,
  };

  // Android APK + SHA-256 checksum (top-level so Tauri updater ignores it cleanly)
  const apk =
    files.find((f) => VERSIONED_APK_RE.test(path.basename(f))) ||
    files.find((f) => path.basename(f).toLowerCase().endsWith(".apk"));
  if (apk) {
    const bytes = fs.readFileSync(apk);
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    manifest.android = {
      url: `${baseUrl}/${path.basename(apk)}`,
      sha256,
      versionCode,
    };
  }

  return manifest;
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const args = process.argv.slice(2);
  const getArg = (name, fallback = "") => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
  };

  const rootPkg = JSON.parse(
    fs.readFileSync(
      path.resolve(import.meta.dirname, "..", "package.json"),
      "utf8",
    ),
  );
  const dir = getArg("--dir", "release-artifacts");
  const tag = getArg("--tag", `v${rootPkg.version}`);
  const minVersion = getArg("--min-version", "");
  const notes = getArg("--notes", "");
  const outPath = path.resolve(getArg("--out", "latest.json"));

  const manifest = generateLatestManifest({ dir, tag, minVersion, notes });
  fs.writeFileSync(outPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  console.info(`Generated update manifest at ${outPath}`);
}
