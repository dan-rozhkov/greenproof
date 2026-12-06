import { defineConfig } from 'vitest/config';

// Проекты: Docker-Postgres (globalSetup) поднимается только для api/worker, engine и cli о нём не знают.
export default defineConfig({
  test: {
    projects: [
      { test: { name: 'unit', include: ['packages/*/test/**/*.test.ts', 'apps/cli/test/**/*.test.ts', 'bench/*/test/**/*.test.ts'] } },
      {
        test: {
          name: 'service',
          include: ['apps/api/test/**/*.test.ts', 'apps/worker/test/**/*.test.ts'],
          globalSetup: ['apps/api/test/globalSetup.ts'],
          hookTimeout: 120_000,
          // Integration tests run real git, Docker and Postgres; 5 s is too tight on a loaded CI runner.
          testTimeout: 30_000,
        },
      },
    ],
  },
});
