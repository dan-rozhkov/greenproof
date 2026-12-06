import { defineConfig } from '@playwright/test';

// Адрес фронта зашит жёстко (как у реальных клиентов), BASE_URL не используется.
export default defineConfig({
  testDir: './tests',
  globalSetup: './tests/setup.ts',
  workers: 1,
  retries: 0,
  use: {
    baseURL: 'http://localhost:' + process.env.FRONT_PORT,
  },
});
