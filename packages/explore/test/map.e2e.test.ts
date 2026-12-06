import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '@greenproof/engine';
import { runLawMap } from '../src/map.js';
import { walkArea } from '../src/walk.js';
import type { Law } from '../src/laws.js';
// @ts-expect-error: фикстура на чистом JS без типов
import { startDemoApp } from '../../../fixtures/demo-app/server.mjs';

// @ts-expect-error: фикстура на чистом JS без типов
import { copySuite } from '../../../fixtures/suite-copy.mjs';

// Своя копия набора: другие файлы e2e гоняют его параллельно и затирают reports/junit.xml.
let suite: { dir: string; remove(): Promise<void> };
let suiteDir: string;

let app: { url: string; stop(): Promise<void> };
let work: string;
beforeAll(async () => {
  suite = await copySuite('suite-playwright');
  suiteDir = suite.dir;
  app = await startDemoApp(0);
  work = await mkdtemp(join(tmpdir(), 'greenproof-map-'));
});
afterAll(async () => {
  await suite?.remove();
  await app?.stop();
  vi.unstubAllEnvs();
  if (work) await rm(work, { recursive: true, force: true });
});

const laws: Law[] = [
  {
    id: 'L1',
    text: 'Дашборд показывает тариф Pro',
    status: 'accepted',
    endpoints: ['GET /api/plan'],
    observes: [{ net: 'GET /api/plan', json: '$.plan' }, { screen: { role: 'heading', name: 'Pro' } }],
    source: 'walk:/dashboard',
  },
  {
    id: 'L2',
    text: 'Дашборд знает число мест',
    status: 'accepted',
    endpoints: ['GET /api/plan'],
    observes: [{ net: 'GET /api/plan', json: '$.seats' }],
    source: 'walk:/dashboard',
  },
];

describe('карта законов e2e', () => {
  it('L1 пойман тестом `shows pro plan`, L2 только тронут', { timeout: 600_000 }, async () => {
    vi.stubEnv('BASE_URL', app.url);
    const walk = await walkArea({
      dir: suiteDir,
      baseUrl: app.url,
      entry: '/dashboard',
      login: { storage_state_command: 'node scripts/login-state.mjs', storage_state: 'playwright/.auth/user.json' },
      forbid: [],
      secrets: [],
      insecureTls: false,
      timeoutMs: 15_000,
    });
    const config = await loadConfig(suiteDir);
    const { report, rows } = await runLawMap({ dir: suiteDir, config, laws, area: 'dashboard', walk, workDir: join(work, 'run') });
    expect(report.sensitivity.status).toBe('available');
    const l1 = rows.find((r) => r.lawId === 'L1')!;
    const l2 = rows.find((r) => r.lawId === 'L2')!;
    expect(l1.status).toBe('caught');
    expect(l1.caughtBy.some((t) => t.endsWith('::shows pro plan'))).toBe(true);
    expect(l1.caughtBy.some((t) => t.endsWith('::url only'))).toBe(false);
    expect(report.corruptions.find((c) => c.id === 'law:dashboard:L1:0:null')!.caughtBy.some((t) => t.endsWith('::shows pro plan'))).toBe(true);
    expect(l2.status).toBe('touched');
    expect(l2.tests.some((t) => t.endsWith('::shows pro plan'))).toBe(true);
  });
});
