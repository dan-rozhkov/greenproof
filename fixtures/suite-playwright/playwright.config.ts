import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  workers: 1,
  retries: 0,
  use: {
    baseURL: process.env.BASE_URL,
    ignoreHTTPSErrors: true,
  },
});
