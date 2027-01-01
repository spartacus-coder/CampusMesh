<script setup lang="ts">
import { Download, RefreshCw, AlertTriangle, X } from "lucide-vue-next";
import { Button } from "@campusmesh/ui";
import { useUpdateStore } from "../stores/update";

const updateStore = useUpdateStore();
</script>

<template>
  <div
    v-if="updateStore.isOpen"
    class="fixed inset-0 z-[100] flex items-center justify-center bg-black/75 backdrop-blur-sm p-4"
  >
    <div
      class="bg-surface border border-border rounded-2xl max-w-md w-full p-6 shadow-2xl space-y-4"
    >
      <div class="flex items-start justify-between gap-3">
        <div class="flex items-center gap-3">
          <div
            class="h-10 w-10 rounded-xl flex items-center justify-center shrink-0"
            :class="
              updateStore.isRequired
                ? 'bg-amber-500/15 text-amber-500'
                : 'bg-primary/15 text-primary'
            "
          >
            <AlertTriangle v-if="updateStore.isRequired" class="h-5 w-5" />
            <RefreshCw v-else-if="updateStore.mode === 'pwa'" class="h-5 w-5" />
            <Download v-else class="h-5 w-5" />
          </div>
          <div>
            <h2 class="text-base font-bold text-textPrimary">
              <template v-if="updateStore.isRequired">
                Update Required
              </template>
              <template v-else-if="updateStore.mode === 'pwa'">
                New version available — Reload
              </template>
              <template v-else>
                CampusMesh v{{ updateStore.manifest?.version }} Available
              </template>
            </h2>
            <p class="text-xs text-textSecondary">
              <template v-if="updateStore.isRequired">
                This version is no longer compatible with the current network
                protocol. Please update to continue.
              </template>
              <template v-else-if="updateStore.mode === 'pwa'">
                Reload to activate the latest encrypted web app build.
              </template>
              <template v-else>
                A verified update is ready to install.
              </template>
            </p>
          </div>
        </div>
        <button
          v-if="!updateStore.isRequired && !updateStore.isUpdating"
          class="text-textMuted hover:text-textPrimary p-1 rounded-md"
          aria-label="Close"
          @click="updateStore.snoozeOrDismiss"
        >
          <X class="h-4 w-4" />
        </button>
      </div>

      <div
        v-if="updateStore.manifest?.notes"
        class="rounded-xl bg-surface-subtle border border-borderSubtle p-3 text-xs text-textSecondary whitespace-pre-wrap max-h-40 overflow-y-auto"
      >
        {{ updateStore.manifest.notes }}
      </div>

      <!-- Download / Install Progress Bar -->
      <div v-if="updateStore.isUpdating" class="space-y-1.5">
        <div class="flex justify-between text-[11px] text-textMuted">
          <span>
            {{
              updateStore.mode === "pwa"
                ? "Reloading…"
                : "Downloading & verifying…"
            }}
          </span>
          <span>{{ updateStore.progress }}%</span>
        </div>
        <div class="h-2 w-full rounded-full bg-border overflow-hidden">
          <div
            class="h-full bg-primary transition-all duration-150"
            :style="{ width: `${updateStore.progress}%` }"
          ></div>
        </div>
      </div>

      <p
        v-if="updateStore.statusMessage"
        class="text-xs text-amber-500 bg-amber-500/10 border border-amber-500/30 rounded-lg p-2.5"
      >
        {{ updateStore.statusMessage }}
      </p>

      <p
        v-if="updateStore.error"
        class="text-xs text-red-400 bg-red-500/10 border border-red-500/30 rounded-lg p-2.5"
      >
        {{ updateStore.error }}
      </p>

      <div class="flex items-center gap-2 pt-1">
        <Button
          v-if="!updateStore.isRequired"
          variant="outline"
          class="flex-1"
          :disabled="updateStore.isUpdating"
          @click="updateStore.snoozeOrDismiss"
        >
          Later
        </Button>
        <Button
          variant="default"
          class="flex-1"
          :disabled="updateStore.isUpdating"
          @click="updateStore.applyUpdate"
        >
          {{
            updateStore.mode === "pwa"
              ? "Reload"
              : updateStore.isUpdating
                ? "Updating…"
                : "Update now"
          }}
        </Button>
      </div>
    </div>
  </div>
</template>
