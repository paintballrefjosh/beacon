import { defineConfig } from '@playwright/test';

const port = Number(process.env['E2E_PORT'] ?? 18080);

/**
 * Opt-in browser smoke test: `pnpm build && pnpm --filter @beacon/web e2e`.
 * It needs a Chromium: `pnpm --filter @beacon/web exec playwright install chromium`.
 */
export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  outputDir: './test-results',
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    viewport: { width: 1440, height: 860 },
    screenshot: 'only-on-failure',
  },
  webServer: {
    command: 'node e2e/start-server.mjs',
    cwd: '..',
    url: `http://127.0.0.1:${port}/api/v1/health`,
    reuseExistingServer: false,
    timeout: 30_000,
    env: { E2E_PORT: String(port) },
  },
});
