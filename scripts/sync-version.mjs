#!/usr/bin/env node
/**
 * Single source of truth for CampusMesh version across monorepo, Tauri, and Android.
 * Reads root package.json `version` and syncs:
 * - apps/desktop/package.json
 * - apps/web/package.json
 * - apps/desktop/src-tauri/tauri.conf.json
 * - apps/desktop/src-tauri/Cargo.toml
 * - apps/mobile/android/app/build.gradle (versionName & monotonic versionCode)
 */

import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const rootPkg = JSON.parse(
  fs.readFileSync(path.join(root, "package.json"), "utf8"),
);
const version = rootPkg.version;

const parts = version
  .replace(/^v/i, "")
  .split("-")[0]
  .split(".")
  .map((n) => Number(n));
const [maj = 0, min = 0, pat = 0] = parts;
const versionCode = maj * 10000 + min * 100 + pat;

function updateJsonVersion(relPath) {
  const full = path.join(root, relPath);
  const data = JSON.parse(fs.readFileSync(full, "utf8"));
  data.version = version;
  fs.writeFileSync(full, JSON.stringify(data, null, 2) + "\n", "utf8");
}

updateJsonVersion("apps/desktop/package.json");
updateJsonVersion("apps/web/package.json");
updateJsonVersion("apps/desktop/src-tauri/tauri.conf.json");

const cargoPath = path.join(root, "apps/desktop/src-tauri/Cargo.toml");
const cargoText = fs
  .readFileSync(cargoPath, "utf8")
  .replace(/^version\s*=\s*"[^"]+"/m, `version = "${version}"`);
fs.writeFileSync(cargoPath, cargoText, "utf8");

const gradlePath = path.join(root, "apps/mobile/android/app/build.gradle");
const gradleText = fs
  .readFileSync(gradlePath, "utf8")
  .replace(/versionCode\s+\d+/, `versionCode ${versionCode}`)
  .replace(/versionName\s+"[^"]+"/, `versionName "${version}"`);
fs.writeFileSync(gradlePath, gradleText, "utf8");

console.info(
  `Synced CampusMesh version ${version} (Android versionCode ${versionCode}) across all targets.`,
);
