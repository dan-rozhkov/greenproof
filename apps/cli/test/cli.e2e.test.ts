import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile, readdir } from 'node:fs/promises';
import { createServer as createHttps } from 'node:https';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { connect as netConnect, createServer, type AddressInfo, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateCACertificate } from 'mockttp';
import { ReportSchema } from '@greenproof/engine';
// @ts-expect-error plain ESM without types
import { startDemoApp } from '../../../fixtures/demo-app/server.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const cli = join(root, 'apps/cli/dist/cli.js');
const suite = join(root, 'fixtures/suite-playwright');

interface Res { code: number; stdout: string; stderr: string }
const run = (args: string[], env: Record<string, string> = {}): Promise<Res> =>
  new Promise((resolve) => {
    execFile('node', [cli, ...args], { env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? ((err as { code?: number }).code ?? 1) : 0;
      resolve({ code: typeof code === 'number' ? code : 1, stdout, stderr });
    });
  });

const MINIMAL_REPORT = {
  schemaVersion: 1, catalogVersion: 'x', startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:00:01.000Z', durationMs: 1000,
  config: { command: 'c', mode: 'both', base_url: 'http://127.0.0.1:1' }, degraded: [], partial: false,
  sensitivity: { status: 'available' }, budget: { limitMinutes: 60, usedMinutes: 0 },
  signals: [], tests: [], corruptions: [], attempts: [], summary: { tests: 0, harmful: 0, catchesNothing: 0, uncaughtCorruptions: [] },
};

let app: { url: string; stop(): Promise<void> };
let tmp: string;
let catalog: string;
beforeAll(async () => {
  execFileSync('npx', ['tsc', '-b'], { cwd: root, stdio: 'inherit' });
  app = await startDemoApp(0);
  tmp = await mkdtemp(join(tmpdir(), 'gp-cli-'));
  catalog = join(tmp, 'catalog.yml');
  await writeFile(catalog, '- id: api-500-plan\n  match: { method: GET, path: /api/plan }\n  action: { fail: 500 }\n');
}, 120_000);
afterAll(async () => {
  await app?.stop();
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

describe('greenproof CLI', () => {
  it('run: creates report.json and index.html, prints summary', { timeout: 300_000 }, async () => {
    const out = join(tmp, 'out');
    const r = await run(['run', suite, '--base-url', app.url, '--catalog', catalog, '--out', out]);
    expect(r.code, r.stderr).toBe(0);
    const report = ReportSchema.parse(JSON.parse(await readFile(join(out, 'report.json'), 'utf8')));
    expect(report.sensitivity.status).toBe('available');
    expect(report.corruptions.map((c) => c.id)).toEqual(['api-500-plan']);
    expect(await readFile(join(out, 'index.html'), 'utf8')).toContain('<html');
    expect(r.stdout).toMatch(/ничего не ловят/);
    expect(r.stdout).toContain(join(out, 'index.html'));
  });

  it('run --json prints the report JSON only', { timeout: 300_000 }, async () => {
    const r = await run(['run', suite, '--base-url', app.url, '--catalog', catalog, '--out', join(tmp, 'out-json'), '--json']);
    expect(r.code, r.stderr).toBe(0);
    expect(ReportSchema.safeParse(JSON.parse(r.stdout)).success).toBe(true);
  });

  it('report: re-renders HTML from JSON', async () => {
    const input = join(tmp, 'in-report.json');
    const out2 = join(tmp, 'out-re');
    await writeFile(input, JSON.stringify(MINIMAL_REPORT));
    const r = await run(['report', input, '--out', out2]);
    expect(r.code, r.stderr).toBe(0);
    expect(await readFile(join(out2, 'index.html'), 'utf8')).toContain('<html');
  });

  it('app.expect не совпал: exit 2, stand_mismatch, прогон не начат', async () => {
    const dir = join(tmp, 'suite-expect');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'greenproof.yml'),
      'app:\n  base_url: http://127.0.0.1:1\n  expect: { path: /api/health, contains: needle-not-there }\nrun:\n  command: node -e "require(\'fs\').writeFileSync(\'ran\',\'1\')"\n');
    const r = await run(['run', dir, '--base-url', app.url, '--out', join(tmp, 'out-mismatch')]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('отвечает не то приложение');
    expect(r.stderr).toContain('needle-not-there');
    expect(existsSync(join(dir, 'ran'))).toBe(false);
    expect(existsSync(join(tmp, 'out-mismatch', 'report.json'))).toBe(false);
  });

  it('app.expect: неверный статус — то же', async () => {
    const dir = join(tmp, 'suite-expect2');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'greenproof.yml'), 'app:\n  base_url: http://127.0.0.1:1\n  expect: { path: /nope, status: 200 }\nrun:\n  command: "true"\n');
    const r = await run(['run', dir, '--base-url', app.url, '--out', join(tmp, 'out-mismatch2')]);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/статус 404, ожидался 200/);
  });

  it('чужой сервер без app.expect: в сводке жёлтая строка про stand-suspect', { timeout: 120_000 }, async () => {
    const foreign = createHttpServer((_q, s) => { s.writeHead(404); s.end('x'); });
    await new Promise<void>((r) => foreign.listen(0, '127.0.0.1', r));
    const dir = join(tmp, 'suite-foreign');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'greenproof.yml'), 'app:\n  base_url: http://127.0.0.1:1\nrun:\n  command: "true"\n');
    try {
      const r = await run(['run', dir, '--base-url', `http://127.0.0.1:${(foreign.address() as AddressInfo).port}`, '--out', join(tmp, 'out-foreign')]);
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toContain('Похоже, на http://127.0.0.1:');
      expect(r.stdout).toContain('отвечает не то приложение');
    } finally {
      await new Promise<void>((r) => foreign.close(() => r()));
    }
  });

  it('unreachable stand: exit 2, mentions model B, no run starts', async () => {
    const out = join(tmp, 'out-down');
    const r = await run(['run', suite, '--base-url', 'http://127.0.0.1:1', '--out', out]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('Стенд недоступен: http://127.0.0.1:1. Укажите доступный base_url или запустите агента в CI (модель B)');
    await expect(readdir(out)).rejects.toThrow();
  });

  it('base_url with userinfo is probed without credentials in URL', { timeout: 300_000 }, async () => {
    const u = new URL(app.url);
    u.username = 'u';
    u.password = 'p';
    const r = await run(['run', suite, '--base-url', u.href.replace(/\/$/, ''), '--catalog', catalog, '--out', join(tmp, 'out-userinfo')]);
    expect(r.stderr).not.toContain('Стенд недоступен');
  });

  it.each(['70000', ' ', '0', '12ab'])('invalid GREENPROOF_PROXY_PORT %j: exit 2', async (v) => {
    const r = await run(['run', suite, '--base-url', app.url, '--catalog', catalog, '--out', join(tmp, 'out-badport')], { GREENPROOF_PROXY_PORT: v });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('GREENPROOF_PROXY_PORT');
  });

  it('report: lists schema issues with paths', async () => {
    const bad = join(tmp, 'bad.json');
    await writeFile(bad, JSON.stringify({ ...MINIMAL_REPORT, durationMs: 'x', partial: 1 }));
    const r = await run(['report', bad, '--out', join(tmp, 'out-bad')]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('durationMs');
    expect(r.stderr).toContain('partial');
  });

  it('missing config: exit 2', async () => {
    const r = await run(['run', tmp, '--base-url', app.url]);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/greenproof\.yml/);
  });

  it('busy proxy port: report with sensitivity unavailable, exit 0', { timeout: 300_000 }, async () => {
    const srv: Server = createServer();
    await new Promise<void>((res) => srv.listen(0, res));
    const port = (srv.address() as { port: number }).port;
    try {
      const out = join(tmp, 'out-busy');
      const r = await run(['run', suite, '--base-url', app.url, '--catalog', catalog, '--out', out], { GREENPROOF_PROXY_PORT: String(port) });
      expect(r.code, r.stderr).toBe(0);
      const report = ReportSchema.parse(JSON.parse(await readFile(join(out, 'report.json'), 'utf8')));
      expect(report.sensitivity.status).toBe('unavailable');
      expect(await readFile(join(out, 'index.html'), 'utf8')).toContain('чувствительность недоступна');
    } finally {
      await new Promise((res) => srv.close(res));
    }
  });

  it('stand unreachable: URL in message has no userinfo, query or hash', async () => {
    const r = await run(['run', suite, '--base-url', 'http://usr:pa%24s@127.0.0.1:1/p?token=abc#frag', '--out', join(tmp, 'out-safe')]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('Стенд недоступен: http://127.0.0.1:1.');
    for (const leak of ['usr', 'pa%24s', 'token', 'abc', 'frag']) expect(r.stderr).not.toContain(leak);
  });

  it('malformed percent-encoding in userinfo: Некорректный base_url', async () => {
    const r = await run(['run', suite, '--base-url', 'http://u:%E0%A4%A@127.0.0.1:1', '--out', join(tmp, 'out-pct')]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('Некорректный base_url');
    expect(r.stderr).not.toContain('Стенд недоступен');
  });

  it('catalog with duplicate ids: exit 2 naming the id', async () => {
    const dup = join(tmp, 'dup.yml');
    const one = '- id: same-id\n  match: { method: GET, path: /api/plan }\n  action: { fail: 500 }\n';
    await writeFile(dup, one + one);
    const r = await run(['run', suite, '--base-url', app.url, '--catalog', dup, '--out', join(tmp, 'out-dup')]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('same-id');
  });

  it('self-signed HTTPS stand: exit 2 with TLS hint; --insecure-tls passes the probe', { timeout: 120_000 }, async () => {
    const ca = await generateCACertificate();
    const srv = createHttps({ key: ca.key, cert: ca.cert }, (_q, s) => s.end('ok'));
    await new Promise<void>((res) => srv.listen(0, '127.0.0.1', res));
    const url = `https://127.0.0.1:${(srv.address() as { port: number }).port}`;
    const dir = await mkdtemp(join(tmp, 'tls-suite-'));
    await writeFile(join(dir, 'greenproof.yml'), `app:\n  base_url: ${url}\nrun:\n  command: "true"\n`);
    try {
      const bad = await run(['run', dir, '--out', join(tmp, 'out-tls')]);
      expect(bad.code).toBe(2);
      expect(bad.stderr).toMatch(/Сертификат стенда не принят: \S+\. Если это тестовый стенд, добавьте --insecure-tls/);
      expect(bad.stderr).not.toContain('Стенд недоступен');
      const ok = await run(['run', dir, '--insecure-tls', '--out', join(tmp, 'out-tls2')]);
      expect(ok.stderr).not.toContain('Сертификат');
      expect(ok.stderr).not.toContain('Стенд недоступен');
      expect(ok.code, ok.stderr).toBe(0);
    } finally {
      await new Promise((res) => srv.close(res));
    }
  });

  it('SIGINT: exit 130, child process group killed, workDir removed', { timeout: 60_000 }, async () => {
    const dir = await mkdtemp(join(tmp, 'sig-suite-'));
    const tmpRoot = await mkdtemp(join(tmp, 'sig-tmp-'));
    await writeFile(join(dir, 'greenproof.yml'), `app:\n  base_url: ${app.url}\nrun:\n  command: sleep 7316\n`);
    const child = spawn('node', [cli, 'run', dir, '--out', join(tmp, 'out-sig')], { env: { ...process.env, TMPDIR: tmpRoot }, stdio: 'ignore' });
    const exit = new Promise<number | null>((res) => child.on('exit', (c) => res(c)));
    const pgrep = () => {
      try {
        return execFileSync('pgrep', ['-f', 'sleep 7316'], { encoding: 'utf8' }).trim() !== '';
      } catch {
        return false;
      }
    };
    for (let i = 0; i < 100 && !pgrep(); i++) await new Promise((r) => setTimeout(r, 100));
    expect(pgrep()).toBe(true);
    expect((await readdir(tmpRoot)).some((n) => n.startsWith('greenproof-run-'))).toBe(true);
    child.kill('SIGINT');
    expect(await exit).toBe(130);
    expect(pgrep()).toBe(false);
    expect(await readdir(tmpRoot)).toEqual([]);
  });
});

describe('GREENPROOF_EGRESS_PROXY', () => {
  it.each([['nonsense'], ['ftp://x:1'], ['socks5://x:1']])('rejects invalid value %j with exit 2', async (bad) => {
    const r = await run(['run', suite, '--base-url', app.url], { GREENPROOF_EGRESS_PROXY: bad });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('GREENPROOF_EGRESS_PROXY');
  });

  it('stand probe, engine traffic and --upload all go through the egress proxy', { timeout: 300_000 }, async () => {
    const appPort = Number(new URL(app.url).port);
    const api = createHttpServer((req, res) => {
      req.resume();
      req.on('end', () => { res.writeHead(201, { 'content-type': 'application/json' }); res.end(JSON.stringify({ url: 'http://reports.invalid/r/1/tok' })); });
    });
    await new Promise<void>((r) => api.listen(0, '127.0.0.1', r));
    const apiPort = (api.address() as AddressInfo).port;
    // единственный путь к *.invalid — через этот прокси; он отображает всё на 127.0.0.1
    const seen = new Set<string>();
    const egress = createHttpServer((req, res) => {
      const u = new URL(req.url!);
      seen.add(u.hostname);
      const fwd = httpRequest({ host: '127.0.0.1', port: Number(u.port), method: req.method, path: u.pathname + u.search, headers: { ...req.headers, host: u.host } }, (ur) => { res.writeHead(ur.statusCode!, ur.headers); ur.pipe(res); });
      fwd.on('error', () => { res.writeHead(502); res.end(); });
      req.pipe(fwd);
    });
    egress.on('connect', (req, client, head) => {
      const [host, port] = req.url!.split(':');
      seen.add(host!);
      const up = netConnect(Number(port), '127.0.0.1', () => { client.write('HTTP/1.1 200 OK\r\n\r\n'); if (head.length) up.write(head); up.pipe(client); client.pipe(up); });
      up.on('error', () => client.destroy());
      client.on('error', () => up.destroy());
    });
    await new Promise<void>((r) => egress.listen(0, '127.0.0.1', r));
    const egressPort = (egress.address() as AddressInfo).port;
    try {
      const out = join(tmp, 'out-egress');
      const r = await run(['run', suite, '--base-url', `http://stand.invalid:${appPort}`, '--catalog', catalog, '--out', out, '--upload'], {
        GREENPROOF_EGRESS_PROXY: `http://127.0.0.1:${egressPort}`,
        GREENPROOF_API_URL: `http://api.invalid:${apiPort}`,
        GREENPROOF_TOKEN: 'gp_00000000000000000000000000000000',
      });
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toContain('http://reports.invalid/r/1/tok');
      expect(seen.has('stand.invalid')).toBe(true);
      expect(seen.has('api.invalid')).toBe(true);
    } finally {
      egress.closeAllConnections();
      await new Promise<void>((r) => egress.close(() => r()));
      api.closeAllConnections();
      await new Promise<void>((r) => api.close(() => r()));
    }
  });

  async function denyingProxy(denyHost: string, seen: string[]) {
    const egress = createHttpServer((req, res) => {
      const u = new URL(req.url!);
      seen.push(u.hostname);
      if (u.hostname === denyHost) { res.writeHead(403, { 'x-greenproof-egress': 'denied' }); res.end('denied'); return; }
      const fwd = httpRequest({ host: '127.0.0.1', port: Number(u.port), method: req.method, path: u.pathname + u.search, headers: { ...req.headers, host: u.host } }, (ur) => { res.writeHead(ur.statusCode!, ur.headers); ur.pipe(res); });
      fwd.on('error', () => { res.writeHead(502); res.end(); });
      req.pipe(fwd);
    });
    egress.on('connect', (req, client, head) => {
      const [host, port] = req.url!.split(':');
      seen.push(host!);
      if (host === denyHost) { client.end('HTTP/1.1 403 Forbidden\r\nx-greenproof-egress: denied\r\ncontent-length: 0\r\n\r\n'); return; }
      const up = netConnect(Number(port), '127.0.0.1', () => { client.write('HTTP/1.1 200 OK\r\n\r\n'); if (head.length) up.write(head); up.pipe(client); client.pipe(up); });
      up.on('error', () => client.destroy());
      client.on('error', () => up.destroy());
    });
    await new Promise<void>((r) => egress.listen(0, '127.0.0.1', r));
    return { port: (egress.address() as AddressInfo).port, close: async () => { egress.closeAllConnections(); await new Promise<void>((r) => egress.close(() => r())); } };
  }

  it('probe: a denial from the egress proxy (403 + marker) means stand unavailable', async () => {
    const seen: string[] = [];
    const eg = await denyingProxy('stand.invalid', seen);
    try {
      const r = await run(['run', suite, '--base-url', 'http://stand.invalid:80', '--out', join(tmp, 'out-deny')], { GREENPROOF_EGRESS_PROXY: `http://127.0.0.1:${eg.port}` });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain('Стенд недоступен');
    } finally { await eg.close(); }
  });

  it('upload: a denial from the egress proxy fails with an upload error naming egress', { timeout: 300_000 }, async () => {
    const seen: string[] = [];
    const eg = await denyingProxy('api.invalid', seen);
    try {
      const appPort = Number(new URL(app.url).port);
      const r = await run(['run', suite, '--base-url', `http://stand.invalid:${appPort}`, '--catalog', catalog, '--out', join(tmp, 'out-deny-up'), '--upload'], {
        GREENPROOF_EGRESS_PROXY: `http://127.0.0.1:${eg.port}`,
        GREENPROOF_API_URL: 'http://api.invalid:80',
        GREENPROOF_TOKEN: 'gp_00000000000000000000000000000000',
      });
      expect(r.code).toBe(3);
      expect(r.stderr).toMatch(/egress/i);
    } finally { await eg.close(); }
  });
});
