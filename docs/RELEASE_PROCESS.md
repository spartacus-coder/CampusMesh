# CampusMesh Release & Key Management Process

## 1. Release Channels

| Channel         | Trigger             | Deliverables                                                                                       | Audience                   |
| --------------- | ------------------- | -------------------------------------------------------------------------------------------------- | -------------------------- |
| **Development** | Merge to `main`     | Automatic Cloudflare Pages preview & dev manifest                                                  | Internal / Nightly testers |
| **Beta**        | Tag `v*.*.*-beta.*` | Desktop NSIS/DMG beta installers, Android beta APK, `latest.json`                                  | Community testers          |
| **Stable**      | Tag `v*.*.*`        | Signed Windows NSIS `.exe`, unsigned macOS `.dmg` (arm64 + x64), signed Android APK, `latest.json` | General public             |

Single source of truth for version: root `package.json`. Run `node scripts/sync-version.mjs` (automated in CI) to propagate `version` into `apps/web/package.json`, `apps/desktop/package.json`, `apps/desktop/src-tauri/tauri.conf.json`, `apps/desktop/src-tauri/Cargo.toml`, and Android `versionName` / `versionCode` (`major*10000 + minor*100 + patch`).

After building platform artifacts, CI runs `scripts/generate-latest-json.mjs` and validates the output with `scripts/validate-latest-json.mjs` before publishing `latest.json` as a GitHub Release asset. `minSupportedVersion` is read from `release/min-supported-version.txt` (overrideable via workflow input) and never defaults to the release version.

**Manual vs. Publish Workflow Runs:**

- Tag pushes (`v*`) always enforce all signing secrets (Tauri `.sig` + all 4 Android keystore secrets) and publish the GitHub Release + `latest.json` when all builds succeed.
- Manual `workflow_dispatch` runs default to `publish: false` and only upload workflow artifacts as test builds.
- To publish from a manual run, set both `publish: true` **and** `target: all` (which enables the same strict signing checks and release gate).

`latest.json` keeps Android at the top level (`"android": { url, sha256, versionCode }`) because Tauri's static updater requires `{ url, signature }` on every entry inside `platforms`.

---

## 2. Desktop (Tauri 2) Update Signing & Recovery

1. **Application ID:** `com.campusmesh.desktop`
2. **Signing Keys:** Tauri auto-updater (`@tauri-apps/plugin-updater`) validates updates using a minisign Ed25519 keypair. The public key is committed in `apps/desktop/src-tauri/tauri.conf.json`.
3. **CI Secret Storage:** Store the private key exclusively in GitHub Actions Encrypted Secrets:
   - `TAURI_SIGNING_PRIVATE_KEY` — full contents of `tauri-updater.key`
   - `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` — key password (empty string if generated with `--ci` / no password)
4. **Backup Warning:** **Back up `tauri-updater.key` in encrypted offline cold storage.** Losing this private key means existing Windows and macOS installs can **never** auto-update again (they would require a manual reinstall).
5. **macOS Gatekeeper Note:** Under our zero-cost policy (`$0.00/month`), macOS `.dmg` builds (`aarch64` and `x86_64`) are **unsigned and not notarized**. First-launch instructions for users: **Right-click `CampusMesh.app` → Open**.

---

## 3. Android (Capacitor 8) Signing & Update Handoff

1. **Application ID:** `app.campusmesh.mobile`
2. **One-Time Release Keystore Generation (outside the repository):**

   ```powershell
   New-Item -ItemType Directory -Force "$env:USERPROFILE\.campusmesh-secrets" | Out-Null
   & "C:\Program Files\Microsoft\jdk-17.0.21.102-hotspot\bin\keytool.exe" `
     -genkeypair -v `
     -keystore "$env:USERPROFILE\.campusmesh-secrets\campusmesh-release.jks" `
     -alias campusmesh-release `
     -keyalg RSA -keysize 4096 -validity 10000 `
     -storetype PKCS12
   ```

   Base64-encode the keystore for GitHub Secrets (do **not** commit or paste the output anywhere public):

   ```powershell
   [Convert]::ToBase64String([IO.File]::ReadAllBytes("$env:USERPROFILE\.campusmesh-secrets\campusmesh-release.jks")) | Set-Clipboard
   ```

3. **CI Secret Storage:** Add these GitHub Actions Encrypted Secrets:
   - `ANDROID_KEYSTORE_BASE64` — base64-encoded contents of `campusmesh-release.jks`
   - `ANDROID_KEYSTORE_PASSWORD` — keystore store password
   - `ANDROID_KEY_ALIAS` — e.g. `campusmesh-release`
   - `ANDROID_KEY_PASSWORD` — key password (often same as store password for PKCS#12)
4. **Signature Verification:** Built with APK Signature Scheme v2 and v3 when the keystore env vars are set in CI (unsigned fallback warning when unset locally).
5. **Update Handoff:** The app fetches `latest.json`, downloads the APK to app cache, verifies SHA-256 (deleting on mismatch), checks `canRequestPackageInstalls()` (guiding the user to "Install unknown apps" if not granted), and triggers `FileProvider` + `Intent.ACTION_INSTALL_PACKAGE`.
6. **F-Droid Installs:** When the installer package is F-Droid (`org.fdroid.fdroid` / `org.fdroid.basic`), the in-app updater is automatically skipped so updates come through F-Droid.

---

## 4. Web PWA Updates

`vite-plugin-pwa` uses `registerType: "prompt"`. When a new service worker is available, the shared `UpdateDialog` displays **"New version available — Reload"** so users never lose unsent messages mid-session.
