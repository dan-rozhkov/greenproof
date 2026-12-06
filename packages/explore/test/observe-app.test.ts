import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isAppRequest } from '../src/observe.js';
import { walkArea } from '../src/walk.js';
// @ts-expect-error: фикстура на чистом JS без типов
import { startSplitDemo } from '../../../fixtures/demo-split/server.mjs';

const front = 'http://localhost:3000';
const u = (s: string) => new URL(s);

describe('isAppRequest', () => {
  it('фронт — всегда приложение', () => {
    expect(isAppRequest(u('http://localhost:3000/x'), front)).toBe(true);
  });
  it('без опций второй порт — чужой (хостед)', () => {
    expect(isAppRequest(u('http://localhost:4000/plan'), front)).toBe(false);
    expect(isAppRequest(u('https://cdn.example.com/a'), front, {})).toBe(false);
  });
  it('loopbackIsApp: второй loopback-порт — приложение, внешний хост — нет', () => {
    const app = { loopbackIsApp: true as const };
    expect(isAppRequest(u('http://localhost:4000/plan'), front, app)).toBe(true);
    expect(isAppRequest(u('http://127.0.0.1:4000/plan'), front, app)).toBe(true);
    expect(isAppRequest(u('https://cdn.example.com/a'), front, app)).toBe(false);
  });
  it('appOrigins: явный адрес — приложение, остальное — нет', () => {
    const app = { appOrigins: ['http://localhost:4000'] };
    expect(isAppRequest(u('http://localhost:4000/plan'), front, app)).toBe(true);
    expect(isAppRequest(u('http://localhost:5000/plan'), front, app)).toBe(false);
    expect(isAppRequest(u('https://evil.example.com/'), front, app)).toBe(false);
  });
});

describe('walkArea на demo-split', () => {
  let demo: { front: string; api: string; stop: () => Promise<void> };
  let dir: string;
  beforeAll(async () => {
    demo = await startSplitDemo();
    dir = await mkdtemp(join(tmpdir(), 'gp-split-'));
    await mkdir(join(dir, 'auth'));
    await writeFile(
      join(dir, 'auth/state.json'),
      JSON.stringify({ cookies: [{ name: 'session', value: 'demo', domain: 'localhost', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' }], origins: [] }),
    );
  });
  afterAll(async () => { await demo.stop(); await rm(dir, { recursive: true, force: true }); });

  const run = (app?: { loopbackIsApp?: true }) =>
    walkArea({
      dir, baseUrl: demo.front, entry: '/dashboard', forbid: [], secrets: [], insecureTls: false, timeoutMs: 15_000,
      login: { storage_state: 'auth/state.json' }, ...(app ? { app } : {}),
    });

  it('с loopbackIsApp в наблюдениях есть GET /plan', { timeout: 60_000 }, async () => {
    const r = await run({ loopbackIsApp: true });
    expect((r.responses.find((x) => x.method === 'GET' && x.path === '/plan')?.json as { plan: string })?.plan).toBe('pro');
  });
  it('без опций API на втором порту не виден (хостед)', { timeout: 60_000 }, async () => {
    const r = await run();
    expect(r.responses.find((x) => x.path === '/plan')).toBeUndefined();
  });
});
