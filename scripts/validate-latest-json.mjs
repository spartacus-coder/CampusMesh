#!/usr/bin/env node
/**
 * Validates `latest.json` against the Tauri v2 static updater + CampusMesh Android schema.
 * Fails with non-zero exit code if invalid.
 *
 * Usage: node scripts/validate-latest-json.mjs latest.json
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const SEMVER_RE = /^v?\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const SHA256_RE = /^[0-9a-fA-F]{64}$/;

function isPlainObject(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isValidHttpsUrl(raw) {
  if (typeof raw !== "string" || !raw.startsWith("https://")) return false;
  try {
    return new URL(raw).protocol === "https:";
  } catch {
    return false;
  }
}

export function validateLatestManifest(manifest) {
  const errors = [];
  if (!isPlainObject(manifest)) {
    return ["Manifest root must be a JSON object"];
  }

  if (typeof manifest.version !== "string" || !SEMVER_RE.test(manifest.version)) {
    errors.push(`Invalid or missing version: ${String(manifest.version)}`);
  }
  if (
    typeof manifest.minSupportedVersion !== "string" ||
    !SEMVER_RE.test(manifest.minSupportedVersion)
  ) {
    errors.push(
      `Invalid or missing minSupportedVersion: ${String(manifest.minSupportedVersion)}`,
    );
  }
  if (typeof manifest.pub_date !== "string" || !manifest.pub_date.trim()) {
    errors.push("Missing or empty pub_date");
  } else if (Number.isNaN(Date.parse(manifest.pub_date))) {
    errors.push(`Invalid pub_date ISO timestamp: ${manifest.pub_date}`);
  }

  if (!isPlainObject(manifest.platforms)) {
    errors.push("platforms must be a JSON object");
  } else {
    for (const [key, entry] of Object.entries(manifest.platforms)) {
      if (key === "android") {
        errors.push(
          "platforms.android is forbidden: move android to top-level so Tauri updater can parse platforms",
        );
        continue;
      }
      if (!isPlainObject(entry)) {
        errors.push(`platforms.${key} must be an object with url and signature`);
        continue;
      }
      if (!isValidHttpsUrl(entry.url)) {
        errors.push(`platforms.${key}.url must be a valid HTTPS URL`);
      }
      if (
        typeof entry.signature !== "string" ||
        entry.signature.trim().length < 16
      ) {
        errors.push(
          `platforms.${key}.signature must be a non-empty minisign signature string (>= 16 chars)`,
        );
      }
    }
  }

  if (manifest.android !== undefined) {
    if (!isPlainObject(manifest.android)) {
      errors.push("Top-level android must be a JSON object");
    } else {
      if (!isValidHttpsUrl(manifest.android.url)) {
        errors.push("android.url must be a valid HTTPS URL");
      }
      if (
        typeof manifest.android.sha256 !== "string" ||
        !SHA256_RE.test(manifest.android.sha256)
      ) {
        errors.push("android.sha256 must be a 64-character hex SHA-256 digest");
      }
      if (
        typeof manifest.android.versionCode !== "number" ||
        !Number.isInteger(manifest.android.versionCode) ||
        manifest.android.versionCode <= 0
      ) {
        errors.push("android.versionCode must be a positive integer");
      }
    }
  }

  return errors;
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const target = path.resolve(process.argv[2] || "latest.json");
  if (!fs.existsSync(target)) {
    console.error(`Manifest file not found: ${target}`);
    process.exit(1);
  }
  const parsed = JSON.parse(fs.readFileSync(target, "utf8"));
  const errors = validateLatestManifest(parsed);
  if (errors.length > 0) {
    console.error(`Invalid update manifest (${target}):`);
    for (const err of errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }
  console.info(`Update manifest valid: ${target}`);
}
