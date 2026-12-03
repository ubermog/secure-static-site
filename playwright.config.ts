import { defineConfig, devices } from "@playwright/test";

const port = 4173;

export default defineConfig({
  testDir: "tests/e2e",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  reporter: process.env.CI ? "github" : "list",
  use: {
    baseURL: `http://localhost:${port}`,
    ...devices["Desktop Chrome"],
    // Use the installed Edge/Chrome locally if Playwright's Chromium is not downloaded.
    ...(process.env.PW_CHANNEL ? { channel: process.env.PW_CHANNEL } : {})
  },
  webServer: {
    command: `npx tsx tests/e2e/server.ts`,
    env: { PORT: String(port) },
    url: `http://localhost:${port}/`,
    reuseExistingServer: !process.env.CI
  }
});
