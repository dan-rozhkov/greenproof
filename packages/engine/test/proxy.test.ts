import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createHttps, type Server } from 'node:https';
import { createServer as createHttp } from 'node:http';
import { connect as netConnect, type AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { generateCACertificate } from 'mockttp';
import { ProxyAgent, fetch as ufetch } from 'undici';
// @ts-expect-error untyped .mjs fixture
import { startDemoApp } from '../../../fixtures/demo-app/server.mjs';
import { startProxy, type GreenproofProxy } from '../src/proxy/proxy.js';
import { hostKey } from '../src/local.js';
import { createHash } from 'node:crypto';
import { isStandSuspect } from '../src/pipeline/stand-suspect.js';

let app: { url: string; stop: () => Promise<void> } | undefined;
let proxy: GreenproofProxy | undefined;
let extra: Array<{ close: (cb?: () => void) => unknown }> = [];

beforeEach(async () => {
  app = await startDemoApp(0);
  proxy = await startProxy({ upstream: app!.url, insecureUpstream: true, caDir: await mkdtemp(join(tmpdir(), 'gp-ca-')) });
});
afterEach(async () => {
  await proxy?.stop();
  await app?.stop();
  for (const s of extra) await new Promise<void>((r) => s.close(() => r()));
  extra = [];
  proxy = app = undefined;
});

const base = () => `http://127.0.0.1:${proxy!.port}`;
const auth = { authorization: 'Bearer demo' };
const rule = (id: string, action: any, path = '/api/plan', method = 'GET') => ({ id, match: { method, path }, action });

describe('proxy reverse mode', () => {
  it('proxyGenerated: настоящие ответы без флага, ошибка upstream — с флагом', async () => {
    expect((await fetch(`${base()}/api/plan`, { headers: auth })).status).toBe(200);
    expect((await fetch(`${base()}/nope`)).status).toBe(404);
    expect(proxy!.takeLog().map((e) => e.proxyGenerated)).toEqual([undefined, undefined]);
    const dead = createHttp();
    await new Promise<void>((r) => dead.listen(0, '127.0.0.1', r));
    const port = (dead.address() as AddressInfo).port;
    await new Promise<void>((r) => dead.close(() => r()));
    const p2 = await startProxy({ upstream: `http://127.0.0.1:${port}`, caDir: await mkdtemp(join(tmpdir(), 'gp-ca-')) });
    try {
      expect((await fetch(`http://127.0.0.1:${p2.port}/x`)).status).toBe(502);
      expect(p2.takeLog()[0]).toMatchObject({ status: 502, proxyGenerated: true });
    } finally { await p2.stop(); }
  });

  it('serves upstream and logs', async () => {
    const r = await fetch(`${base()}/api/plan?x=1`, { headers: auth });
    expect(await r.json()).toEqual({ plan: 'pro', seats: 5 });
    const log = proxy!.takeLog();
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ method: 'GET', path: '/api/plan', status: 200 });
    expect(log[0]!.host).toBe(new URL(app!.url).host);
    expect(log[0]!.contentType).toContain('json');
    expect(log[0]!.corruptedBy).toBeUndefined();
    expect(proxy!.takeLog()).toEqual([]);
  });

  it('writes CA files', async () => {
    expect(await readFile(proxy!.caCertPath, 'utf8')).toContain('BEGIN CERTIFICATE');
  });

  it('//path не превращается в protocol-relative URL и остаётся на upstream', async () => {
    const r = await fetch(`${base()}//api/plan`, { headers: auth });
    expect(r.status).not.toBe(502);
    const log = proxy!.takeLog();
    expect(log).toHaveLength(1);
    expect(log[0]!.host).toBe(new URL(app!.url).host);
    expect(log[0]!.status).toBe(r.status);
  });

  it('base_url с userinfo: прокси передаёт Basic, strip authorization его снимает', async () => {
    const want = `Basic ${Buffer.from('us er:p@ss').toString('base64')}`;
    const srv = createHttp((q, s) => {
      s.writeHead(q.headers.authorization === want ? 200 : 401);
      s.end('x');
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    extra.push(srv);
    const up = new URL(`http://127.0.0.1:${(srv.address() as any).port}`);
    up.username = 'us er';
    up.password = 'p@ss';
    const p2 = await startProxy({ upstream: up.href, caDir: await mkdtemp(join(tmpdir(), 'gp-ca-')) });
    try {
      expect((await fetch(`http://127.0.0.1:${p2.port}/x`)).status).toBe(200);
      p2.setActive(rule('drop', { strip_header: 'authorization' }, '/x', '*'));
      expect((await fetch(`http://127.0.0.1:${p2.port}/x`, { headers: { authorization: 'Basic eDp5' } })).status).toBe(401);
    } finally {
      await p2.stop();
    }
  });

  it('fail rule gives 500 and corruptedBy', async () => {
    proxy!.setActive(rule('api-500', { fail: 500 }));
    const r = await fetch(`${base()}/api/plan`, { headers: auth });
    expect(r.status).toBe(500);
    expect(proxy!.takeLog()[0]).toMatchObject({ status: 500, corruptedBy: 'api-500' });
    proxy!.setActive(null);
    expect((await fetch(`${base()}/api/plan`, { headers: auth })).status).toBe(200);
    expect(proxy!.takeLog()[0]!.corruptedBy).toBeUndefined();
  });

  it('non-matching rule does not mark', async () => {
    proxy!.setActive(rule('x', { fail: 500 }, '/api/other'));
    expect((await fetch(`${base()}/api/plan`, { headers: auth })).status).toBe(200);
    expect(proxy!.takeLog()[0]!.corruptedBy).toBeUndefined();
  });

  it('redirect and body rules', async () => {
    proxy!.setActive(rule('r', { redirect: '/login' }, '/dashboard'));
    const r = await fetch(`${base()}/dashboard`, { redirect: 'manual' });
    expect(r.status).toBe(302);
    expect(r.headers.get('location')).toBe('/login');
    proxy!.setActive(rule('b', { body: '{}' }));
    const b = await fetch(`${base()}/api/plan`, { headers: auth });
    expect(b.status).toBe(200);
    expect(await b.json()).toEqual({});
    expect(proxy!.takeLog().map((e) => e.corruptedBy)).toEqual(['r', 'b']);
  });

  it('strip_header removes authorization (case-insensitive)', async () => {
    proxy!.setActive(rule('drop-auth', { strip_header: 'Authorization' }, '/api/**', '*'));
    const r = await fetch(`${base()}/api/plan`, { headers: auth });
    expect(r.status).toBe(401);
    expect(proxy!.takeLog()[0]).toMatchObject({ status: 401, corruptedBy: 'drop-auth' });
  });

  it('json_path modifies JSON', async () => {
    proxy!.setActive(rule('j', { json_path: '$.plan', value: 'free' }));
    const r = await fetch(`${base()}/api/plan`, { headers: auth });
    expect(await r.json()).toEqual({ plan: 'free', seats: 5 });
    expect(proxy!.takeLog()[0]!.corruptedBy).toBe('j');
  });

  it('json_path on HTML leaves response untouched and unmarked', async () => {
    proxy!.setActive(rule('j', { json_path: '$.plan', value: 'free' }, '/dashboard'));
    const direct = await (await fetch(`${app!.url}/dashboard`)).text();
    const r = await fetch(`${base()}/dashboard`);
    expect(r.status).toBe(200);
    expect(await r.text()).toBe(direct);
    expect(proxy!.takeLog()[0]!.corruptedBy).toBeUndefined();
  });

  it('json_path on gzip JSON is decoded, modified and served', async () => {
    const gz = createHttp((_q, s) => {
      const body = gzipSync(JSON.stringify({ a: { b: 1 } }));
      s.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
      s.end(body);
    });
    await new Promise<void>((r) => gz.listen(0, '127.0.0.1', r));
    extra.push(gz);
    const p2 = await startProxy({ upstream: `http://127.0.0.1:${(gz.address() as any).port}`, insecureUpstream: true, caDir: await mkdtemp(join(tmpdir(), 'gp-ca-')) });
    try {
      p2.setActive(rule('g', { json_path: '$.a.b', value: 2 }, '/x'));
      const r = await fetch(`http://127.0.0.1:${p2.port}/x`);
      expect(await r.json()).toEqual({ a: { b: 2 } });
      expect(p2.takeLog()[0]!.corruptedBy).toBe('g');
    } finally {
      await p2.stop();
    }
  });

  it('delay_ms delays then passes real response; stop does not hang', async () => {
    proxy!.setActive(rule('d', { delay_ms: 200 }));
    const t = Date.now();
    const r = await fetch(`${base()}/api/plan`, { headers: auth });
    expect(Date.now() - t).toBeGreaterThanOrEqual(190);
    expect(r.status).toBe(200);
    expect(proxy!.takeLog()[0]).toMatchObject({ status: 200, corruptedBy: 'd' });
    // pending delayed request while stopping
    proxy!.setActive(rule('d', { delay_ms: 30000 }));
    const pending = fetch(`${base()}/api/plan`, { headers: auth }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 100));
    const t2 = Date.now();
    await proxy!.stop();
    expect(Date.now() - t2).toBeLessThan(5000);
    await pending;
  });
});

describe('proxy forward mode', () => {
  it('proxies http absolute-URL requests to the original host', async () => {
    const agent = new ProxyAgent(base());
    const r = await ufetch(`${app!.url}/api/plan`, { dispatcher: agent, headers: auth });
    expect(r.status).toBe(200);
    await r.text();
    await agent.close();
    const log = proxy!.takeLog();
    expect(log[0]).toMatchObject({ method: 'GET', path: '/api/plan', host: new URL(app!.url).host });
  });

  it('MITMs HTTPS via CONNECT with the greenproof CA, logs and corrupts', async () => {
    const leaf = await generateCACertificate({ subject: { commonName: 'localhost' } });
    const target: Server = createHttps({ key: leaf.key, cert: leaf.cert }, (_q, s) => {
      s.writeHead(200, { 'content-type': 'application/json' });
      s.end('{"secure":true}');
    });
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
    extra.push(target);
    const port = (target.address() as any).port;
    await proxy!.stop();
    // the HTTPS target is the app under test (first-party), so rules apply to it
    proxy = await startProxy({ upstream: `https://localhost:${port}`, insecureUpstream: true, caDir: await mkdtemp(join(tmpdir(), 'gp-ca-')) });
    const agent = new ProxyAgent({ uri: base(), requestTls: { ca: await readFile(proxy!.caCertPath, 'utf8') } });
    const r = await ufetch(`https://localhost:${port}/secure/1`, { dispatcher: agent });
    expect(await r.json()).toEqual({ secure: true });
    let log = proxy!.takeLog();
    expect(log[0]).toMatchObject({ method: 'GET', host: `localhost:${port}`, path: '/secure/1', status: 200 });

    proxy!.setActive(rule('s', { fail: 503 }, '/secure/*'));
    const r2 = await ufetch(`https://localhost:${port}/secure/1`, { dispatcher: agent });
    expect(r2.status).toBe(503);
    await r2.text();
    log = proxy!.takeLog();
    expect(log[0]).toMatchObject({ status: 503, corruptedBy: 's' });
    await agent.close();
  });
});

describe('proxy review fixes', () => {
  const waitLog = async (n: number) => {
    const acc: any[] = [];
    for (let i = 0; i < 40 && acc.length < n; i++) {
      acc.push(...proxy!.takeLog());
      if (acc.length < n) await new Promise((r) => setTimeout(r, 50));
    }
    return acc;
  };

  it('forwards the upstream Host header on reverse requests', async () => {
    const seen: string[] = [];
    const h = createHttp((q, s) => { seen.push(String(q.headers.host)); s.end('ok'); });
    await new Promise<void>((r) => h.listen(0, '127.0.0.1', r));
    extra.push(h);
    const up = `127.0.0.1:${(h.address() as any).port}`;
    const p2 = await startProxy({ upstream: `http://${up}`, caDir: await mkdtemp(join(tmpdir(), 'gp-ca-')) });
    try {
      await fetch(`http://localhost:${p2.port}/a`);
      p2.setActive(rule('s', { strip_header: 'x-a' }, '/b'));
      await fetch(`http://localhost:${p2.port}/b`, { headers: { 'x-a': '1' } });
      expect(seen).toEqual([up, up]);
    } finally { await p2.stop(); }
  });

  it('logs status 0 when upstream is down', async () => {
    await app!.stop();
    const r = await fetch(`${base()}/api/plan`, { headers: auth }).catch(() => undefined);
    void r;
    const log = await waitLog(1);
    expect(log[0]).toMatchObject({ path: '/api/plan', status: 502 });
    app = undefined;
  });

  it('logs aborted delayed request', async () => {
    proxy!.setActive(rule('d', { delay_ms: 30000 }));
    const ac = new AbortController();
    const p = fetch(`${base()}/api/plan`, { headers: auth, signal: ac.signal }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 150));
    ac.abort();
    await p;
    const log = await waitLog(1);
    expect(log[0]).toMatchObject({ path: '/api/plan', status: 0 });
  });

  it('does not corrupt third-party hosts and flags them', async () => {
    const other = createHttp((_q, s) => { s.writeHead(200, { 'content-type': 'application/json' }); s.end('{"x":1}'); });
    await new Promise<void>((r) => other.listen(0, '127.0.0.1', r));
    extra.push(other);
    const ourl = `http://localhost:${(other.address() as any).port}`;
    proxy!.setActive(rule('all', { fail: 500 }, '/**', '*'));
    const agent = new ProxyAgent(base());
    const r = await ufetch(`${ourl}/api/x`, { dispatcher: agent });
    expect(r.status).toBe(200);
    await r.text();
    await agent.close();
    const log = proxy!.takeLog();
    expect(log[0]).toMatchObject({ thirdParty: true, status: 200 });
    expect(log[0]!.corruptedBy).toBeUndefined();
  });

  it('joins upstream path prefix', async () => {
    const paths: string[] = [];
    const h = createHttp((q, s) => { paths.push(q.url!); s.end('ok'); });
    await new Promise<void>((r) => h.listen(0, '127.0.0.1', r));
    extra.push(h);
    const p2 = await startProxy({ upstream: `http://127.0.0.1:${(h.address() as any).port}/app/`, caDir: await mkdtemp(join(tmpdir(), 'gp-ca-')) });
    try {
      await fetch(`http://127.0.0.1:${p2.port}/api/x?q=1`);
      expect(paths).toEqual(['/app/api/x?q=1']);
      expect(p2.takeLog()[0]!.path).toBe('/api/x');
    } finally { await p2.stop(); }
  });

  it('reuses an existing CA in caDir', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gp-ca-'));
    const a = await startProxy({ upstream: app!.url, caDir: dir });
    const c1 = await readFile(a.caCertPath, 'utf8');
    await a.stop();
    const b = await startProxy({ upstream: app!.url, caDir: dir });
    expect(await readFile(b.caCertPath, 'utf8')).toBe(c1);
    await b.stop();
  });
});

describe('upstream (egress) proxy', () => {
  it('sends upstream traffic through the configured proxy (CONNECT tunnel)', async () => {
    const seen: string[] = [];
    const egress = createHttp();
    egress.on('connect', (req, client, head) => {
      seen.push(`CONNECT ${req.url}`);
      const [host, port] = req.url!.split(':');
      const up = netConnect(Number(port), host!, () => {
        client.write('HTTP/1.1 200 OK\r\n\r\n');
        if (head.length) up.write(head);
        up.pipe(client);
        client.pipe(up);
      });
      up.on('error', () => client.destroy());
      client.on('error', () => up.destroy());
    });
    await new Promise<void>((r) => egress.listen(0, '127.0.0.1', r));
    extra.push(egress);
    const egressUrl = `http://127.0.0.1:${(egress.address() as AddressInfo).port}`;
    await proxy!.stop();
    // egress-хост (127.0.0.1) исключён из проксирования целиком, поэтому стенд адресуем по имени localhost
    const standUrl = app!.url.replace('127.0.0.1', 'localhost');
    proxy = await startProxy({ upstream: standUrl, caDir: await mkdtemp(join(tmpdir(), 'gp-ca-')), egressProxy: egressUrl });
    const r = await fetch(`${base()}/api/plan`, { headers: auth });
    expect(await r.json()).toEqual({ plan: 'pro', seats: 5 });
    expect(seen).toEqual([`CONNECT ${new URL(standUrl).host}`]);
  });

  it('does not forward requests addressed to the egress proxy host through itself', async () => {
    const seen: string[] = [];
    const egress = createHttp((req, res) => { seen.push(`${req.method} ${req.url}`); res.end('egress-direct'); });
    egress.on('connect', (req, client) => { seen.push(`CONNECT ${req.url}`); client.destroy(); });
    await new Promise<void>((r) => egress.listen(0, '127.0.0.1', r));
    extra.push(egress);
    const egressHost = `127.0.0.1:${(egress.address() as AddressInfo).port}`;
    await proxy!.stop();
    // upstream = сам egress-хост: ответ приходит напрямую, без CONNECT через самого себя
    proxy = await startProxy({ upstream: `http://${egressHost}`, caDir: await mkdtemp(join(tmpdir(), 'gp-ca-')), egressProxy: `http://${egressHost}` });
    const r = await fetch(`${base()}/x`);
    expect(await r.text()).toBe('egress-direct');
    expect(seen).toEqual(['GET /x']);
  });

  it('IPv6 egress host: noProxy uses the bare hostname and the proxy still starts and passes through directly', async () => {
    const seen: string[] = [];
    const egress = createHttp((req, res) => { seen.push(`${req.method} ${req.url}`); res.end('egress-direct6'); });
    egress.on('connect', (req, client) => { seen.push(`CONNECT ${req.url}`); client.destroy(); });
    await new Promise<void>((r) => egress.listen(0, '::1', r));
    extra.push(egress);
    const egressHost = `[::1]:${(egress.address() as AddressInfo).port}`;
    await proxy!.stop();
    proxy = await startProxy({ upstream: `http://${egressHost}`, caDir: await mkdtemp(join(tmpdir(), 'gp-ca-')), egressProxy: `http://${egressHost}` });
    const r = await fetch(`${base()}/x`);
    expect(await r.text()).toBe('egress-direct6');
    expect(seen).toEqual(['GET /x']);
  });

  it('refuses requests to the egress host on any other port', async () => {
    const egress = createHttp((req, res) => res.end('egress'));
    await new Promise<void>((r) => egress.listen(0, '127.0.0.1', r));
    extra.push(egress);
    await proxy!.stop();
    // стенд на том же хосте, что egress, но на другом порту: не уходит напрямую в обход прокси
    proxy = await startProxy({ upstream: app!.url, caDir: await mkdtemp(join(tmpdir(), 'gp-ca-')), egressProxy: `http://127.0.0.1:${(egress.address() as AddressInfo).port}` });
    const r = await fetch(`${base()}/api/plan`, { headers: auth });
    expect(r.status).toBe(403);
    expect(await r.text()).not.toContain('seats');
    const log = proxy!.takeLog();
    expect(log[0]).toMatchObject({ status: 403, proxyGenerated: true });
    expect(isStandSuspect(log, [])).toBe(true);
  });

  it('ответ с x-greenproof-egress без egress-прокси не считается ответом прокси', async () => {
    const up = createHttp((_req, res) => { res.writeHead(403, { 'x-greenproof-egress': 'denied' }).end('egress запрещён\n'); });
    await new Promise<void>((r) => up.listen(0, '127.0.0.1', r));
    extra.push(up);
    await proxy!.stop();
    proxy = await startProxy({ upstream: `http://127.0.0.1:${(up.address() as AddressInfo).port}`, caDir: await mkdtemp(join(tmpdir(), 'gp-ca-')) });
    expect((await fetch(`${base()}/api/plan`)).status).toBe(403);
    // без egress-прокси заголовок принадлежит стенду: не помечаем
    expect(proxy!.takeLog()[0]!.proxyGenerated).toBeUndefined();
  });

  it('с egress-прокси ответ с x-greenproof-egress: denied помечается proxyGenerated; чужое значение — нет', async () => {
    let val = 'denied';
    const up = createHttp((_req, res) => { res.writeHead(403, { 'x-greenproof-egress': val }).end('x\n'); });
    await new Promise<void>((r) => up.listen(0, '127.0.0.1', r));
    extra.push(up);
    await proxy!.stop();
    // upstream = сам egress-хост: ответ приходит напрямую (как в тесте выше), заголовок видит beforeResponse
    const hp = `127.0.0.1:${(up.address() as AddressInfo).port}`;
    proxy = await startProxy({ upstream: `http://${hp}`, caDir: await mkdtemp(join(tmpdir(), 'gp-ca-')), egressProxy: `http://${hp}` });
    expect((await fetch(`${base()}/api/plan`)).status).toBe(403);
    const log = proxy!.takeLog();
    expect(log[0]).toMatchObject({ status: 403, proxyGenerated: true });
    expect(isStandSuspect(log, [{ status: 'passed' }])).toBe(true);
    val = 'something-else';
    await fetch(`${base()}/api/plan`);
    expect(proxy!.takeLog()[0]!.proxyGenerated).toBeUndefined();
  });

  it('ответ egress-прокси с x-greenproof-egress (запрет) помечается proxyGenerated и не считается ответом стенда', async () => {
    const egress = createHttp((_req, res) => { res.writeHead(403, { 'x-greenproof-egress': 'denied' }).end('egress запрещён\n'); });
    egress.on('connect', (_req, client) => { client.end('HTTP/1.1 403 Forbidden\r\nx-greenproof-egress: denied\r\ncontent-length: 0\r\nconnection: close\r\n\r\n'); });
    await new Promise<void>((r) => egress.listen(0, '127.0.0.1', r));
    extra.push(egress);
    await proxy!.stop();
    proxy = await startProxy({ upstream: 'http://localhost:9', caDir: await mkdtemp(join(tmpdir(), 'gp-ca-')), egressProxy: `http://127.0.0.1:${(egress.address() as AddressInfo).port}` });
    const r = await fetch(`${base()}/api/plan`);
    expect([403, 502]).toContain(r.status);
    const log = proxy!.takeLog();
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ proxyGenerated: true });
    expect(isStandSuspect(log, [{ status: 'passed' }])).toBe(true);
  });
});

describe('несколько хостов приложения', () => {
  const waitLog = async (n: number) => {
    const acc: any[] = [];
    for (let i = 0; i < 40 && acc.length < n; i++) {
      acc.push(...proxy!.takeLog());
      if (acc.length < n) await new Promise((r) => setTimeout(r, 50));
    }
    return acc;
  };
  const listen = async (h: any) => {
    const s = createHttp(h);
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    extra.push(s);
    return `http://localhost:${(s.address() as AddressInfo).port}`;
  };
  const planHandler = (_q: any, s: any) => { s.writeHead(200, { 'content-type': 'application/json' }); s.end('{"plan":1}'); };
  const bRule = (b: string) => ({ id: 'b500', match: { method: 'GET', path: '/plan', host: hostKey(new URL(b)) }, action: { fail: 500 } });

  it('второй хост приложения: правило с host применяется, thirdParty нет', async () => {
    const b = await listen(planHandler);
    await proxy!.stop();
    proxy = await startProxy({ upstream: app!.url, appOrigins: [b], caDir: await mkdtemp(join(tmpdir(), 'gp-ca-')) });
    proxy.setActive(bRule(b));
    const agent = new ProxyAgent(base());
    const r = await ufetch(`${b}/plan`, { dispatcher: agent });
    expect(r.status).toBe(500);
    await r.text();
    await agent.close();
    const log = await waitLog(1);
    expect(log[0]).toMatchObject({ corruptedBy: 'b500', status: 500 });
    expect(log[0].thirdParty).toBeUndefined();
  });

  it('без appOrigins тот же хост сторонний', async () => {
    const b = await listen(planHandler);
    proxy!.setActive(bRule(b));
    const agent = new ProxyAgent(base());
    const r = await ufetch(`${b}/plan`, { dispatcher: agent });
    expect(r.status).toBe(200);
    await r.text();
    await agent.close();
    const log = await waitLog(1);
    expect(log[0]).toMatchObject({ thirdParty: true, status: 200 });
  });

  it('правило с host другого хоста не трогает основной', async () => {
    const b = await listen(planHandler);
    await proxy!.stop();
    proxy = await startProxy({ upstream: app!.url, appOrigins: [b], caDir: await mkdtemp(join(tmpdir(), 'gp-ca-')) });
    proxy.setActive(bRule(b));
    const r = await fetch(`${base()}/api/plan`, { headers: auth });
    expect(r.status).toBe(200);
  });

  it('loopbackIsApp: любой loopback-хост — приложение, прокси на себя не ходит на upstream', async () => {
    const b = await listen(planHandler);
    await proxy!.stop();
    proxy = await startProxy({ upstream: app!.url, loopbackIsApp: true, caDir: await mkdtemp(join(tmpdir(), 'gp-ca-')) });
    proxy.setActive(bRule(b));
    const agent = new ProxyAgent(base());
    const r = await ufetch(`${b}/plan`, { dispatcher: agent });
    expect(r.status).toBe(500);
    await r.text();
    // origin-form запрос к самому прокси уходит на upstream
    const r2 = await fetch(`${base()}/api/plan`, { headers: auth });
    expect(r2.status).toBe(200);
    await r2.text();
    await agent.close();
    const log = await waitLog(2);
    expect(log.some((e) => e.thirdParty)).toBe(false);
  });

  it('WebSocket к loopback-хосту проходит через прокси', async () => {
    // минимальный ws-эхо без зависимостей: рукопожатие + ответный текстовый фрейм без маски
    const http = createHttp();
    const socks: Array<{ destroy: () => void }> = [];
    http.on('upgrade', (q, sock) => {
      socks.push(sock);
      const accept = createHash('sha1').update(String(q.headers['sec-websocket-key']) + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      sock.on('data', (d: Buffer) => {
        const len = d[1]! & 0x7f;
        const mask = d.subarray(2, 6);
        const text = Buffer.from(d.subarray(6, 6 + len)).map((x, i) => x ^ mask[i % 4]!).toString();
        const out = Buffer.from(`echo:${text}`);
        sock.write(Buffer.concat([Buffer.from([0x81, out.length]), out]));
      });
      sock.on('error', () => {});
    });
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
    extra.push({ close: (cb) => { socks.forEach((x) => x.destroy()); return http.close(cb); } });
    const wport = (http.address() as AddressInfo).port;
    await proxy!.stop();
    proxy = await startProxy({ upstream: app!.url, loopbackIsApp: true, caDir: await mkdtemp(join(tmpdir(), 'gp-ca-')) });
    const got = await new Promise<string>((resolve, reject) => {
      const sock = netConnect(proxy!.port, '127.0.0.1');
      let buf = '';
      let sent = false;
      const timer = setTimeout(() => { sock.destroy(); reject(new Error('timeout: ' + buf)); }, 5000);
      sock.on('error', reject);
      sock.on('connect', () => {
        sock.write(
          `GET http://localhost:${wport}/ HTTP/1.1\r\nHost: localhost:${wport}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`,
        );
      });
      sock.on('data', (d) => {
        buf += d.toString('latin1');
        if (buf.includes(' 101 ') && !sent) {
          sent = true;
          const mask = Buffer.from([1, 2, 3, 4]);
          const payload = Buffer.from('hi').map((b, i) => b ^ mask[i % 4]!);
          sock.write(Buffer.concat([Buffer.from([0x81, 0x80 | 2]), mask, payload]));
        }
        if (buf.includes('echo:hi')) { clearTimeout(timer); sock.destroy(); resolve('echo:hi'); }
      });
    });
    expect(got).toBe('echo:hi');
  });

  it('https upstream с самоподписанным сертификатом проходит с insecureUpstream + loopbackIsApp', async () => {
    const leaf = await generateCACertificate({ subject: { commonName: 'localhost' } });
    const target: Server = createHttps({ key: leaf.key, cert: leaf.cert }, (_q, s) => {
      s.writeHead(200, { 'content-type': 'application/json' });
      s.end('{"secure":true}');
    });
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
    extra.push(target);
    const port = (target.address() as any).port;
    await proxy!.stop();
    proxy = await startProxy({ upstream: app!.url, insecureUpstream: true, loopbackIsApp: true, caDir: await mkdtemp(join(tmpdir(), 'gp-ca-')) });
    const agent = new ProxyAgent({ uri: base(), requestTls: { ca: await readFile(proxy!.caCertPath, 'utf8') } });
    const r = await ufetch(`https://localhost:${port}/x`, { dispatcher: agent });
    expect(r.status).toBe(200);
    await r.text();
    await agent.close();
    const log = await waitLog(1);
    expect(log[0].thirdParty).toBeUndefined();
  });
});
