import { defineConfig, devices } from '@playwright/test';

// The harness gives each shard its own HARNESS_PORT so parallel shards on one machine
// each start their own server without port clashes.
const port = Number(process.env.HARNESS_PORT ?? 5173);

export default defineConfig({
  testDir: 'tests',
  fullyParallel: true,
  retries: process.env.CI ? 1 : 0,
  use: { baseURL: `http://127.0.0.1:${port}` },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'node server.mjs',
    url: `http://127.0.0.1:${port}`,
    env: { HARNESS_PORT: String(port) },
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
