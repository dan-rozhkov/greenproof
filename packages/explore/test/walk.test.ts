import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { walkArea, LoginError, type WalkOptions } from '../src/walk.js';
// @ts-expect-error: фикстура на чистом JS без типов
import { startDemoApp } from '../../../fixtures/demo-app/server.mjs';

const suiteDir = fileURLToPath(new URL('../../../fixtures/suite-playwright', import.meta.url));
let app: { url: string; stop: () => Promise<void> };
beforeAll(async () => { app = await startDemoApp(0); });
afterAll(async () => { await app.stop(); });

const base = (): WalkOptions => ({
  dir: suiteDir, baseUrl: app.url, entry: '/dashboard', forbid: [], secrets: [], insecureTls: false, timeoutMs: 15_000,
});
const stateLogin = { storage_state_command: 'node scripts/login-state.mjs', storage_state: 'playwright/.auth/user.json' };

describe('walkArea, вход', () => {
  it('storage_state: дашборд, снимок и JSON-ответ', async () => {
    const r = await walkArea({ ...base(), login: stateLogin });
    expect(r.pages[0]!.path).toBe('/dashboard');
    expect(r.pages[0]!.aria).toContain('Pro');
    const plan = r.responses.find((x) => x.method === 'GET' && x.path === '/api/plan');
    expect((plan?.json as { plan: string }).plan).toBe('pro');
  });

  describe('form', () => {
    const saved = { u: process.env.GREENPROOF_SECRET_E2E_USER, p: process.env.GREENPROOF_SECRET_E2E_PASSWORD };
    afterEach(() => {
      for (const [k, v] of [['GREENPROOF_SECRET_E2E_USER', saved.u], ['GREENPROOF_SECRET_E2E_PASSWORD', saved.p]] as const) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    });
    it('вход формой с секретами даёт тот же результат', async () => {
      process.env.GREENPROOF_SECRET_E2E_USER = 'demo';
      process.env.GREENPROOF_SECRET_E2E_PASSWORD = 'pw';
      const r = await walkArea({ ...base(), login: { form: { url: '/login', user: 'secret:e2e-user', password: 'secret:e2e-password' } } });
      expect(r.pages[0]!.path).toBe('/dashboard');
      expect(r.pages[0]!.aria).toContain('Pro');
      expect((r.responses.find((x) => x.path === '/api/plan')?.json as { plan: string }).plan).toBe('pro');
    });
    it('нет секрета — LoginError', async () => {
      delete process.env.GREENPROOF_SECRET_E2E_USER;
      await expect(
        walkArea({ ...base(), login: { form: { url: '/login', user: 'secret:e2e-user', password: 'secret:e2e-password' } } }),
      ).rejects.toThrow(LoginError);
    });
  });

  it('без login: entry уводит на страницу входа — LoginError', async () => {
    const p = walkArea(base());
    await expect(p).rejects.toThrow(LoginError);
    await expect(p).rejects.toThrow('Вход не удался: /dashboard открывает страницу входа');
  });

  it('падение storage_state_command — LoginError', async () => {
    await expect(walkArea({ ...base(), login: { storage_state_command: 'exit 3', storage_state: 'x.json' } })).rejects.toThrow(LoginError);
  });
});

describe('walkArea, обход', () => {
  let srv: Server;
  let url: string;
  const visited: string[] = [];
  beforeAll(async () => {
    srv = createServer((req, res) => {
      const path = new URL(req.url!, 'http://x').pathname;
      visited.push(path);
      const html = (b: string): void => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(`<!doctype html><body>${b}</body>`); };
      if (path === '/area') {
        return html(`<h1>Область</h1>
<a href="/area/b">Beta</a><a href="/area/a">Alpha</a><a href="/area/danger">Опасно</a><a href="/area/skipme">Не ходить</a>
<a href="/area/c">C</a><a href="/area/d">D</a><a href="/area/e">E</a><a href="/area/zlast">Z</a>
<a href="/area/logout">Выйти</a><a href="http://example.invalid/x">Чужая</a>
<script>fetch('/api/j'); fetch('/api/t'); fetch('/api/big')</script>`);
      }
      if (path.startsWith('/area/')) return html(`<h1>${path}</h1>`);
      if (path === '/api/j') { res.writeHead(200, { 'content-type': 'application/json' }); return void res.end('{"a":{"b":1}}'); }
      if (path === '/api/t') { res.writeHead(200, { 'content-type': 'text/plain' }); return void res.end('{"a":1}'); }
      if (path === '/api/big') { res.writeHead(200, { 'content-type': 'application/json' }); return void res.end(JSON.stringify({ x: 'y'.repeat(70_000) })); }
      res.writeHead(404); res.end();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  });
  afterAll(() => new Promise<void>((r) => { srv.closeAllConnections(); srv.close(() => r()); }));

  it('forbid и выход не посещаются; страницы по пути; не-JSON и большие без json', async () => {
    visited.length = 0;
    const r = await walkArea({
      ...base(), baseUrl: url, entry: '/area',
      forbid: [{ path: '/area/danger' }, { role: 'link', name: '/^Не ходить$/' }, { role: 'link', name: 'Beta' }],
    });
    expect(r.pages.map((p) => p.path)).toEqual(['/area', '/area/a', '/area/c', '/area/d', '/area/e', '/area/zlast']);
    expect(visited).not.toContain('/area/danger');
    expect(visited).not.toContain('/area/skipme');
    expect(visited).not.toContain('/area/b');
    expect(visited).not.toContain('/area/logout');
    expect(r.responses.map((x) => `${x.method} ${x.path}`)).toEqual(['GET /api/big', 'GET /api/j', 'GET /api/t', 'GET /area', 'GET /area/a', 'GET /area/c', 'GET /area/d', 'GET /area/e', 'GET /area/zlast']);
    const by = (p: string) => r.responses.find((x) => x.path === p)!;
    expect(by('/api/j').json).toEqual({ a: { b: 1 } });
    expect(by('/api/t').json).toBeUndefined();
    expect(by('/api/big').json).toBeUndefined();
  });

  it('не больше 5 ссылок', async () => {
    visited.length = 0;
    const r = await walkArea({ ...base(), baseUrl: url, entry: '/area', forbid: [] });
    // кандидаты по алфавиту: a b c d danger | e skipme zlast — берутся первые 5
    expect(r.pages.map((p) => p.path)).toEqual(['/area', '/area/a', '/area/b', '/area/c', '/area/d', '/area/danger']);
  });
});
