import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';
import { copySuite } from './suite-copy.js';
import { afterAll, beforeAll, expect, test } from 'vitest';
// @ts-expect-error plain ESM without types
import { startDemoApp } from '../../../fixtures/demo-app/server.mjs';
// @ts-expect-error plain ESM without types
import { startSplitDemo } from '../../../fixtures/demo-split/server.mjs';

let app: { url: string; stop(): Promise<void> };
beforeAll(async () => { app = await startDemoApp(0); });
afterAll(async () => { await app?.stop(); });

test('/api/plan with token returns pro', async () => {
  const res = await fetch(`${app.url}/api/plan`, { headers: { authorization: 'Bearer demo' } });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ plan: 'pro', seats: 5 });
});

test('/api/plan without token returns 401', async () => {
  const res = await fetch(`${app.url}/api/plan`);
  expect(res.status).toBe(401);
});

test('/dashboard without cookie redirects to /login', async () => {
  const res = await fetch(`${app.url}/dashboard`, { redirect: 'manual' });
  expect(res.status).toBe(302);
  expect(res.headers.get('location')).toBe('/login');
});

test('login sets cookie, health ok, broken 500', async () => {
  const login = await fetch(`${app.url}/api/login`, { method: 'POST', redirect: 'manual' });
  expect(login.headers.get('set-cookie')).toContain('session=');
  expect(await (await fetch(`${app.url}/api/health`)).json()).toEqual({ ok: true });
  expect((await fetch(`${app.url}/broken`)).status).toBe(500);
});

const run = promisify(execFile);
const fixtureDir = (n: string) => fileURLToPath(new URL(`../../../fixtures/${n}`, import.meta.url));

test('fixture configs load', async () => {
  process.env.BASE_URL = 'http://127.0.0.1:1';
  process.env.APP_ORIGIN = 'http://127.0.0.1:1';
  const pw = await loadConfig(fixtureDir('suite-playwright'));
  expect(pw.proxy.mode).toBe('base_url');
  expect(pw.run.junit).toBe('reports/junit.xml');
  const nd = await loadConfig(fixtureDir('suite-node'));
  expect(nd.proxy.mode).toBe('system');
  expect(nd.app.base_url_env).toBe('APP_ORIGIN');
});

test('фикстура «два порта»: сама по себе зелёная', async () => {
  const demo: { front: string; api: string; stop(): Promise<void> } = await startSplitDemo();
  const copy = await mkdtemp(join(tmpdir(), 'greenproof-smoke-'));
  try {
    await copySuite('suite-split', join(copy, 'suite'));
    expect(new URL(demo.front).port).not.toBe(new URL(demo.api).port);
    // CORS только для origin фронта
    const pre = await fetch(`${demo.api}/plan`, { headers: { origin: demo.front } });
    expect(pre.headers.get('access-control-allow-origin')).toBe(demo.front);
    expect(pre.headers.get('access-control-allow-credentials')).toBe('true');
    expect(pre.status).toBe(401);
    const other = await fetch(`${demo.api}/plan`, { headers: { origin: 'http://evil.example' } });
    expect(other.headers.get('access-control-allow-origin')).toBeNull();

    // асинхронный запуск: серверы фикстуры живут в этом же процессе, синхронный spawn их заблокирует
    const r = await run('npx', ['playwright', 'test', '--reporter=line'], {
      cwd: join(copy, 'suite'),
      env: { ...process.env, FRONT_PORT: new URL(demo.front).port, API_PORT: new URL(demo.api).port },
    });
    expect(r.stdout).toContain('2 passed');
  } finally {
    await demo.stop();
    await rm(copy, { recursive: true, force: true });
  }
}, 120_000);
