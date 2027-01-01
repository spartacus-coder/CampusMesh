import { defineStore } from "pinia";
import { ref } from "vue";
import {
  UPDATE_CHECK_INTERVAL_MS,
  UPDATE_MANIFEST_URL,
  isUpdateAvailable,
  isUpdateRequired,
  isUpdateSnoozed,
  parseUpdateManifest,
  snoozeUpdate,
  type UpdateManifest,
} from "../services/updater";
import { nativeService } from "../services/native";

export const APP_VERSION =
  (import.meta.env?.VITE_APP_VERSION as string | undefined) || "1.0.6";

export type UpdateMode = "native" | "pwa";

export const useUpdateStore = defineStore("update", () => {
  const isOpen = ref(false);
  const mode = ref<UpdateMode>("native");
  const isRequired = ref(false);
  const isChecking = ref(false);
  const isUpdating = ref(false);
  const progress = ref(0);
  const error = ref<string | null>(null);
  const statusMessage = ref<string | null>(null);
  const manifest = ref<UpdateManifest | null>(null);
  const needsUnknownSourcesGuide = ref(false);

  let checkTimer: ReturnType<typeof setInterval> | null = null;
  let pwaUpdateFn: ((reloadPage?: boolean) => Promise<void>) | null = null;

  function registerPwaPrompt(
    updateSW: (reloadPage?: boolean) => Promise<void>,
  ) {
    pwaUpdateFn = updateSW;
    mode.value = "pwa";
    isRequired.value = false;
    manifest.value = {
      version: "latest",
      notes: "A newer version of the CampusMesh Web App is ready.",
      pub_date: new Date().toISOString(),
      minSupportedVersion: APP_VERSION,
      platforms: {},
    };
    isOpen.value = true;
  }

  async function checkForUpdates(manual = false): Promise<void> {
    if (isChecking.value) return;
    isChecking.value = true;
    error.value = null;
    if (manual) statusMessage.value = null;

    try {
      // Skip automatic updater when Android APK was installed from F-Droid
      if (nativeService.isAndroid) {
        const fdroid = await nativeService.isInstalledFromFdroid();
        if (fdroid) {
          if (manual) {
            statusMessage.value =
              "Installed via F-Droid — please update through F-Droid.";
          }
          return;
        }
      }

      const resp = await fetch(UPDATE_MANIFEST_URL, {
        cache: "no-store",
      });
      if (!resp.ok) {
        if (manual) {
          error.value = `Could not fetch update manifest (HTTP ${resp.status}).`;
        }
        return;
      }

      const parsed = parseUpdateManifest(await resp.json());
      manifest.value = parsed;

      const required = isUpdateRequired(
        APP_VERSION,
        parsed.minSupportedVersion,
      );
      const available = isUpdateAvailable(APP_VERSION, parsed.version);

      if (!available && !required) {
        if (manual) {
          statusMessage.value = `You're up to date (v${APP_VERSION}).`;
        }
        return;
      }

      if (!required && !manual && isUpdateSnoozed(parsed.version)) {
        return;
      }

      mode.value = "native";
      isRequired.value = required;
      isOpen.value = true;
    } catch (err) {
      if (manual) {
        error.value =
          err instanceof Error
            ? `Update check failed: ${err.message}`
            : "Update check failed.";
      }
    } finally {
      isChecking.value = false;
    }
  }

  function startPeriodicChecks() {
    if (checkTimer) return;
    void checkForUpdates(false);
    checkTimer = setInterval(() => {
      void checkForUpdates(false);
    }, UPDATE_CHECK_INTERVAL_MS);
  }

  function stopPeriodicChecks() {
    if (checkTimer) {
      clearInterval(checkTimer);
      checkTimer = null;
    }
  }

  function snoozeOrDismiss() {
    if (isRequired.value) return; // Blocking update cannot be dismissed
    if (manifest.value?.version && mode.value === "native") {
      snoozeUpdate(manifest.value.version);
    }
    isOpen.value = false;
    needsUnknownSourcesGuide.value = false;
  }

  async function applyUpdate() {
    error.value = null;
    isUpdating.value = true;
    progress.value = 5;

    try {
      if (mode.value === "pwa") {
        if (pwaUpdateFn) {
          await pwaUpdateFn(true);
        } else if (typeof window !== "undefined") {
          window.location.reload();
        }
        return;
      }

      const m = manifest.value;
      if (!m) return;

      if (nativeService.isTauri) {
        // Desktop (Windows/macOS): delegate to @tauri-apps/plugin-updater + plugin-process
        const updaterMod = await import("@tauri-apps/plugin-updater");
        const processMod = await import("@tauri-apps/plugin-process");
        const update = await updaterMod.check();
        if (!update) {
          statusMessage.value = `You're up to date (v${APP_VERSION}).`;
          isOpen.value = false;
          return;
        }
        let downloaded = 0;
        let total = 0;
        await update.downloadAndInstall((event) => {
          if (event.event === "Started") {
            total = event.data.contentLength ?? 0;
            progress.value = 10;
          } else if (event.event === "Progress") {
            downloaded += event.data.chunkLength;
            if (total > 0) {
              progress.value = Math.min(
                95,
                Math.round((downloaded / total) * 100),
              );
            }
          } else if (event.event === "Finished") {
            progress.value = 100;
          }
        });
        await processMod.relaunch();
        return;
      }

      if (nativeService.isAndroid && m.platforms.android) {
        const res = await nativeService.downloadAndInstallApk(
          m.platforms.android.url,
          m.platforms.android.sha256,
        );
        progress.value = 100;
        if (res === "needs_permission") {
          needsUnknownSourcesGuide.value = true;
          statusMessage.value =
            'Please allow "Install unknown apps" for CampusMesh, then tap Update now again.';
        } else if (res === "sha256_mismatch") {
          error.value =
            "APK integrity verification failed (SHA-256 mismatch). Update aborted.";
        } else if (res === "error") {
          error.value = "Failed downloading or starting APK installer.";
        }
        return;
      }

      // Web fallback: open latest release page
      if (typeof window !== "undefined") {
        window.open(
          "https://github.com/spartacus-coder/CampusMesh/releases/latest",
          "_blank",
          "noopener,noreferrer",
        );
      }
    } catch (err) {
      error.value = err instanceof Error ? err.message : String(err);
    } finally {
      isUpdating.value = false;
    }
  }

  return {
    isOpen,
    mode,
    isRequired,
    isChecking,
    isUpdating,
    progress,
    error,
    statusMessage,
    manifest,
    needsUnknownSourcesGuide,
    registerPwaPrompt,
    checkForUpdates,
    startPeriodicChecks,
    stopPeriodicChecks,
    snoozeOrDismiss,
    applyUpdate,
  };
});
