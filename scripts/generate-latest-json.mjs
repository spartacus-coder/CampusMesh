#!/usr/bin/env node
/**
 * Generates signed `latest.json` release update manifest for CampusMesh.
 * Usage: node scripts/generate-latest-json.mjs --dir artifacts --tag v2.0.0 --min-version 2.0.0 --out latest.json
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const args = process.argv.slice(2);
const getArg = (name, fallback = "") => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const dir = path.resolve(getArg("--dir", "release-artifacts"));
const tag = getArg("--tag", "v1.0.6");
const version = tag.replace(/^v/i, "");
const minSupportedVersion = getArg("--min-version", version);
const notes = getArg("--notes", `CampusMesh ${tag} release`);
const outPath = path.resolve(getArg("--out", "latest.json"));
const repo = process.env.GITHUB_REPOSITORY || "spartacus-coder/CampusMesh";
const baseUrl = `https://github.com/${repo}/releases/download/${tag}`;

const parts = version
  .split("-")[0]
  .split(".")
  .map((n) => Number(n));
const versionCode = (parts[0] || 0) * 10000 + (parts[1] || 0) * 100 + (parts[2] || 0);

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

const files = walk(dir);
const findFile = (pred) => files.find((f) => pred(path.basename(f)));
const readSig = (assetPath) => {
  if (!assetPath) return "";
  const sigFile = `${assetPath}.sig`;
  return fs.existsSync(sigFile) ? fs.readFileSync(sigFile, "utf8").trim() : "";
};

const platforms = {};

// Windows x86_64 NSIS updater artifact
const winExe = findFile(
  (n) => n.endsWith("-setup.exe") || n.endsWith("_x64-setup.exe"),
);
if (winExe) {
  const sig = readSig(winExe);
  if (sig) {
    platforms["windows-x86_64"] = {
      url: `${baseUrl}/${path.basename(winExe)}`,
      signature: sig,
    };
  }
}

// macOS aarch64 updater artifact (.app.tar.gz)
const macArm = findFile(
  (n) => n.includes("aarch64") && n.endsWith(".app.tar.gz"),
);
if (macArm) {
  const sig = readSig(macArm);
  if (sig) {
    platforms["darwin-aarch64"] = {
      url: `${baseUrl}/${path.basename(macArm)}`,
      signature: sig,
    };
  }
}

// macOS x86_64 updater artifact (.app.tar.gz)
const macX64 = findFile(
  (n) => (n.includes("x64") || n.includes("x86_64")) && n.endsWith(".app.tar.gz"),
);
if (macX64) {
  const sig = readSig(macX64);
  if (sig) {
    platforms["darwin-x86_64"] = {
      url: `${baseUrl}/${path.basename(macX64)}`,
      signature: sig,
    };
  }
}

// Android APK + SHA-256 checksum
const apk = findFile((n) => n.endsWith(".apk") && n !== "CampusMesh.apk") ||
  findFile((n) => n.endsWith(".apk"));
if (apk) {
  const bytes = fs.readFileSync(apk);
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  platforms.android = {
    url: `${baseUrl}/${path.basename(apk)}`,
    sha256,
    versionCode,
  };
}

const manifest = {
  version,
  notes,
  pub_date: new Date().toISOString(),
  minSupportedVersion,
  platforms,
};

fs.writeFileSync(outPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
console.info(`Generated update manifest at ${outPath}`);
