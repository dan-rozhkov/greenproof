import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { createServer, request as httpRequest, type Server } from 'node:http';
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

describe('walkArea, ревью', () => {
  let srv: Server;
  let url: string;
  let planCalls = 0;
  const page = (res: import('node:http').ServerResponse, body: string): void => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><body>${body}</body>`);
  };
  const json = (res: import('node:http').ServerResponse, obj: unknown, status = 200): void => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  beforeAll(async () => {
    srv = createServer((req, res) => {
      const u = new URL(req.url!, 'http://x');
      const path = u.pathname;
      const authed = /(?:^|;\s*)s=1(?:;|$)/.test(req.headers.cookie ?? '');
      switch (path) {
        case '/login':
          return page(res, `<form id="f"><input name="u"><input type="password" name="p"><button type="submit">Войти</button></form>
<script>f.addEventListener('submit', (e) => { e.preventDefault(); setTimeout(async () => { await fetch('/api/login', { method: 'POST' }); location.href = '/home'; }, 400); });</script>`);
        case '/api/login':
          res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 's=1; Path=/' });
          return void res.end('{"ok":true}');
        case '/home':
          if (!authed) { res.writeHead(302, { location: '/login' }); return void res.end(); }
          return page(res, '<h1>Домой</h1><script>fetch("/api/me")</script>');
        case '/api/me': return json(res, { me: 1 });
        case '/pw': // смена пароля: поле пароля и кнопка, но не вход
          return page(res, '<h1>Смена пароля</h1><form><input type="password" name="np"><button type="submit">Сохранить</button></form>');
        case '/area':
          return page(res, `<h1>Область</h1>
<a href="/area/ok">Ок</a><a href="/area/err">Сбой</a><a href="/area/signin">Вход</a>
<a href="/area/x?action=logout">Икс</a><a href="/area/y?_method=delete">Игрек</a><a href="/area/danger?z=1">Опасно</a>
<script>
fetch('/api/plan').then(() => fetch('/api/plan'));
fetch('/api/slow?n=1'); setTimeout(() => fetch('/api/slow?n=2'), 50);
</script>`);
        case '/area/ok': return page(res, '<h1>ok</h1>');
        case '/area/err': req.socket.destroy(); return;
        case '/area/signin':
          return page(res, '<form><input name="login"><input type="password"><button>Войти</button></form>');
        case '/api/plan': return json(res, planCalls++ % 2 === 0 ? { err: 1 } : { plan: 'ok' }, planCalls % 2 === 1 ? 500 : 200);
        case '/api/slow': {
          const n = u.searchParams.get('n');
          return void setTimeout(() => json(res, { n: Number(n) }), n === '1' ? 500 : 0);
        }
        default:
          if (path.startsWith('/area/')) return page(res, `<h1>${path}</h1>`);
          res.writeHead(404); return void res.end();
      }
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  });
  afterAll(() => new Promise<void>((r) => { srv.closeAllConnections(); srv.close(() => r()); }));
  const o = (extra: Partial<WalkOptions>): WalkOptions => ({ ...base(), baseUrl: url, ...extra });

  it('форма с задержкой перехода: ждёт ухода с form.url; литералы; трафик входа не в результате', async () => {
    const r = await walkArea(o({ entry: '/home', login: { form: { url: '/login', user: 'bob', password: 'pw' } } }));
    expect(r.pages[0]!.path).toBe('/home');
    expect(r.responses.map((x) => `${x.method} ${x.path}`)).toEqual(['GET /api/me', 'GET /home']);
  });

  it('при login.form страница входа определяется по пути формы', async () => {
    const p = walkArea(o({ entry: '/login', login: { form: { url: '/login', user: 'bob', password: 'pw' } } }));
    await expect(p).rejects.toThrow('открывает страницу входа');
  });

  it('ошибка перехода и страница входа на ссылках — пропуск, а не падение; logout/_method=delete/forbid не посещаются', async () => {
    const r = await walkArea(o({ entry: '/area', forbid: [{ path: '/area/danger' }] }));
    expect(r.pages.map((x) => x.path)).toEqual(['/area', '/area/ok']);
    expect(r.skipped).toEqual([
      { path: '/area/err', reason: expect.stringMatching(/^error: /) },
      { path: '/area/signin', reason: 'login-page' },
    ]);
  });

  it('образец: 2xx с json и последний по порядку запросов', async () => {
    const r = await walkArea(o({ entry: '/area' }));
    const by = (p: string) => r.responses.find((x) => x.path === p)!;
    expect(by('/api/plan').json).toEqual({ plan: 'ok' });
    expect(by('/api/plan').status).toBe(200);
    expect(by('/api/slow').json).toEqual({ n: 2 });
  });

  it('entry с полем смены пароля без формы входа — не LoginError', async () => {
    const r = await walkArea(o({ entry: '/pw' }));
    expect(r.pages[0]!.path).toBe('/pw');
  });

  it('storage_state_command получает env набора и прокси', async () => {
    const login = { storage_state_command: 'test "$FOO" = bar && test "$HTTPS_PROXY" = http://127.0.0.1:9 && node scripts/login-state.mjs', storage_state: 'playwright/.auth/user.json' };
    const hits: string[] = [];
    const proxy = createServer((req, res) => {
      hits.push(req.url!);
      const t = new URL(req.url!);
      const up = httpRequest({ host: t.hostname, port: t.port, path: t.pathname + t.search, method: req.method, headers: req.headers }, (ur) => {
        res.writeHead(ur.statusCode!, ur.headers);
        ur.pipe(res);
      });
      req.pipe(up);
    });
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
    const proxyUrl = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    try {
      const cmd = login.storage_state_command.replace('http://127.0.0.1:9', proxyUrl);
      const r = await walkArea({ ...base(), login: { ...login, storage_state_command: cmd }, env: { FOO: 'bar' }, egressProxy: proxyUrl });
      expect(r.pages[0]!.path).toBe('/dashboard');
      expect(hits.some((h) => h.endsWith('/dashboard'))).toBe(true);
    } finally {
      proxy.closeAllConnections();
      await new Promise((r) => proxy.close(r));
    }
  });

  it('ошибки входа — LoginError с cause', async () => {
    const miss = walkArea({ ...base(), login: { storage_state: 'playwright/.auth/нет.json' } });
    await expect(miss).rejects.toThrow(LoginError);
    await expect(miss).rejects.toHaveProperty('cause');
    const noField = walkArea({ ...base(), timeoutMs: 1500, login: { form: { url: '/api/health', user: 'a', password: 'b' } } });
    await expect(noField).rejects.toThrow(LoginError);
    await expect(noField).rejects.toHaveProperty('cause');
  });
});
