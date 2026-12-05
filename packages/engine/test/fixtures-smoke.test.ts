import { afterAll, beforeAll, expect, test } from 'vitest';
// @ts-expect-error plain ESM without types
import { startDemoApp } from '../../../fixtures/demo-app/server.mjs';

let app: { url: string; stop(): Promise<void> };
beforeAll(async () => { app = await startDemoApp(0); });
afterAll(async () => { await app.stop(); });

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
