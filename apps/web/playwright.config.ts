import { defineConfig, devices } from "@playwright/test";
import fs from "node:fs";

const systemChromeWin =
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const useLocalChrome =
  !process.env.CI &&
  process.platform === "win32" &&
  fs.existsSync(systemChromeWin);

export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/*.spec.ts",
  timeout: 60_000,
  expect: {
    timeout: 15_000,
  },
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["list"]] : "list",
  use: {
    baseURL: "http://localhost:4173",
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        launchOptions: {
          ...(useLocalChrome ? { executablePath: systemChromeWin } : {}),
          args: [
            "--use-fake-ui-for-media-stream",
            "--use-fake-device-for-media-stream",
            "--autoplay-policy=no-user-gesture-required",
          ],
        },
      },
    },
  ],
  webServer: {
    command: "pnpm exec vite --host localhost --port 4173 --strictPort",
    url: "http://localhost:4173/e2e/harness/index.html",
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
