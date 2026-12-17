import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig, devices } from '@playwright/test';

const PORT = 5188;
export const E2E_DB = join(tmpdir(), 'puzzle-storm-e2e.db');
export const E2E_SECRET = 'e2e-secret';

export default defineConfig({
  testDir: 'e2e',
  workers: 1,
  globalSetup: './e2e/global-setup.ts',
  use: { baseURL: `http://localhost:${PORT}`, trace: 'retain-on-failure' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: `npx vite --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}`,
    // Never reuse a running dev server: it may point at a real database.
    reuseExistingServer: false,
    env: { TURSO_DATABASE_URL: `file:${E2E_DB}`, TURSO_AUTH_TOKEN: '', ADMIN_SECRET: E2E_SECRET, STORM_INVITE_SECRET: 'e2e-invite-secret' },
  },
});
