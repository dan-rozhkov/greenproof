import { connect, createServer as createTcp, type Server as TcpServer } from 'node:net';
import { createServer as createHttp, request as httpRequest, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { buildAllowList, EgressAllowError } from '../src/allow-list.js';
import { apiAllowEntry, DEFAULT_EGRESS_ALLOW, hostAllowed, isInternalAddress, startEgressProxy, type EgressProxy } from '../src/egress/proxy.js';
import { parseAllowPrivate, parsePort } from '../src/egress/config.js';

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { for (const c of closers.splice(0)) await c(); });

async function echoHttp(): Promise<{ port: number; hits: string[] }> {
  const hits: string[] = [];
  const s: HttpServer = createHttp((req, res) => { hits.push(`${req.method} ${req.url} host=${req.headers.host}`); res.end('upstream-ok'); });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  closers.push(() => new Promise((r) => { s.closeAllConnections(); s.close(() => r()); }));
  return { port: (s.address() as AddressInfo).port, hits };
}
async function echoTcp(): Promise<number> {
  const s: TcpServer = createTcp((sock) => { sock.on('data', (d) => sock.write(`echo:${d}`)); sock.on('error', () => {}); });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  closers.push(() => new Promise((r) => { s.close(() => r()); }));
  return (s.address() as AddressInfo).port;
}
const LOCAL = ['127.0.0.0/8', '::1/128'];
async function start(allow: string[], allowPrivate: string[] = LOCAL, extra: Partial<Parameters<typeof startEgressProxy>[0]> = {}): Promise<{ p: EgressProxy; logs: string[] }> {
  const logs: string[] = [];
  const p = await startEgressProxy({ port: 0, allow, allowPrivate, log: (l) => logs.push(l), ...extra });
  closers.push(() => p.stop());
  return { p, logs };
}
function connectVia(proxyPort: number, target: string): Promise<{ status: number; sock: import('node:net').Socket }> {
  return new Promise((resolve, reject) => {
    const sock = connect(proxyPort, '127.0.0.1', () => sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    let buf = '';
    sock.on('data', function onData(d) {
      buf += d.toString();
      if (buf.includes('\r\n\r\n')) { sock.off('data', onData); resolve({ status: Number(/^HTTP\/1\.1 (\d+)/.exec(buf)![1]), sock }); }
    });
    sock.on('error', reject);
  });
}
function httpVia(proxyPort: number, url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = httpRequest({ host: '127.0.0.1', port: proxyPort, method: 'GET', path: url, headers: { host: u.host } }, (res) => {
      let body = ''; res.on('data', (d) => (body += d)); res.on('end', () => resolve({ status: res.statusCode!, body }));
    });
    req.on('error', reject); req.end();
  });
}

describe('hostAllowed / buildAllowList', () => {
  it('exact, wildcard, normalization, ports', () => {
    const allow = ['example.com', '*.npmjs.org', 'api.test:8443'];
    expect(hostAllowed(allow, 'EXAMPLE.com.', 443)).toBe(true);
    expect(hostAllowed(allow, 'example.com', 80)).toBe(true);
    expect(hostAllowed(allow, 'example.com', 22)).toBe(false);
    expect(hostAllowed(allow, 'a.b.npmjs.org', 443)).toBe(true);
    expect(hostAllowed(allow, 'npmjs.org', 443)).toBe(false);
    expect(hostAllowed(allow, 'evilnpmjs.org', 443)).toBe(false);
    expect(hostAllowed(allow, 'api.test', 8443)).toBe(true);
    expect(hostAllowed(allow, 'api.test', 443)).toBe(false);
  });
  it('IP literals only when listed explicitly', () => {
    expect(hostAllowed(['example.com'], '93.184.216.34', 443)).toBe(false);
    expect(hostAllowed(['*.0.0.1'], '127.0.0.1', 443)).toBe(false);
    expect(hostAllowed(['127.0.0.1:9000'], '127.0.0.1', 9000)).toBe(true);
    expect(hostAllowed(['::1'], '[::1]', 443)).toBe(true);
    expect(hostAllowed(['example.com'], '[::1]', 443)).toBe(false);
  });
  it('buildAllowList: defaults + base_url host + api host + repo allow, deduped', () => {
    const l = buildAllowList({ baseUrl: 'https://Preview.Example.com/app', apiUrl: 'http://api.gp.dev:8080', repoAllow: ['x.io', 'registry.npmjs.org'] });
    for (const d of DEFAULT_EGRESS_ALLOW) expect(l).toContain(d);
    expect(l).toContain('preview.example.com:443');
    expect(l).toContain('preview.example.com:80'); // редирект http↔https на тот же хост
    expect(l).not.toContain('api.gp.dev:80');
    const withPort = buildAllowList({ baseUrl: 'http://stand.test:8080/x', apiUrl: 'http://api.gp.dev:8080' });
    expect(withPort).toContain('stand.test:8080');
    expect(withPort).not.toContain('stand.test:80');
    expect(withPort).not.toContain('stand.test:443');
    expect(l).toContain('api.gp.dev:8080');
    expect(l).toContain('x.io');
    expect(l.filter((h) => h === 'registry.npmjs.org')).toHaveLength(1);
  });
  it('defaults match the brief', () => {
    expect(DEFAULT_EGRESS_ALLOW).toEqual(['registry.npmjs.org', 'registry.yarnpkg.com', 'pypi.org', 'files.pythonhosted.org', 'cdn.playwright.dev', 'playwright.download.prss.microsoft.com', 'objects.githubusercontent.com']);
  });
});

describe('egress proxy', () => {
  it('CONNECT to an allowed host tunnels bytes', async () => {
    const port = await echoTcp();
    const { p, logs } = await start([`localhost:${port}`]);
    const { status, sock } = await connectVia(p.port, `localhost:${port}`);
    expect(status).toBe(200);
    const got = await new Promise<string>((r) => { sock.once('data', (d) => r(d.toString())); sock.write('hi'); });
    expect(got).toBe('echo:hi');
    sock.destroy();
    expect(logs).toEqual([]);
  });
  it('CONNECT to a denied host: 403 and log', async () => {
    const { p, logs } = await start(['allowed.test']);
    const { status, sock } = await connectVia(p.port, 'evil.example.org:443');
    expect(status).toBe(403);
    sock.destroy();
    expect(logs).toContain('egress запрещён: evil.example.org');
  });
  it('CONNECT to denied port: 403', async () => {
    const port = await echoTcp();
    const { p, logs } = await start(['localhost']);
    const { status, sock } = await connectVia(p.port, `localhost:${port}`);
    expect(status).toBe(403);
    sock.destroy();
    expect(logs[0]).toContain('egress запрещён: localhost');
  });
  it('absolute-URI HTTP request to an allowed host is forwarded', async () => {
    const up = await echoHttp();
    const { p } = await start([`localhost:${up.port}`]);
    const r = await httpVia(p.port, `http://localhost:${up.port}/x?y=1`);
    expect(r).toEqual({ status: 200, body: 'upstream-ok' });
    expect(up.hits).toEqual([`GET /x?y=1 host=localhost:${up.port}`]);
  });
  it('absolute-URI HTTP request to a denied host: 403 and log, upstream untouched', async () => {
    const up = await echoHttp();
    const { p, logs } = await start(['other.test']);
    const r = await httpVia(p.port, `http://localhost:${up.port}/x`);
    expect(r.status).toBe(403);
    expect(up.hits).toEqual([]);
    expect(logs).toContain('egress запрещён: localhost');
  });
  it('origin-form request (not a proxy request): 400', async () => {
    const { p } = await start(['localhost']);
    const r = await new Promise<number>((res, rej) => { httpRequest({ host: '127.0.0.1', port: p.port, path: '/' }, (x) => { x.resume(); res(x.statusCode!); }).on('error', rej).end(); });
    expect(r).toBe(400);
  });
  it('stop() closes the listener', async () => {
    const { p } = await start([]);
    await p.stop();
    await expect(connectVia(p.port, 'a.test:443')).rejects.toBeDefined();
  });
});

describe('buildAllowList: repoAllow validation', () => {
  const base = { baseUrl: 'https://a.example.com', apiUrl: 'https://api.example.com' };
  it.each([['10.0.0.1'], ['[::1]'], ['169.254.169.254:80'], ['*.com'], ['*.'], ['*'], ['x.io:0'], ['x.io:70000'], ['x.io:abc'], [''], ['a*.example.com'], ['*.*.example.com'], ['foo.*.com'], ['*.github.io'], ['*.co.uk'], ['*.herokuapp.com'], ['*.amazonaws.com'], ['*.vercel.app']])('rejects %j', (bad) => {
    expect(() => buildAllowList({ ...base, repoAllow: [bad] })).toThrow(EgressAllowError);
  });
  it('message is Russian and names the entry', () => {
    expect(() => buildAllowList({ ...base, repoAllow: ['*.com'] })).toThrow(/egress\.allow.*\*\.com/);
  });
  it('accepts normal entries', () => {
    expect(buildAllowList({ ...base, repoAllow: ['*.cdn.example.org', 'x.io:8443'] })).toEqual(expect.arrayContaining(['*.cdn.example.org', 'x.io:8443']));
  });
});

describe('isInternalAddress', () => {
  it.each(['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '100.127.255.255', '0.0.0.0', '0.1.2.3', '224.0.0.1', '255.255.255.255', '::1', '::', 'fc00::1', 'fd12::1', 'fe80::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '198.18.0.1', '198.19.255.255', '192.0.0.8', '64:ff9b::7f00:1', '64:ff9b::a00:1', '64:ff9b::127.0.0.1', '2002:7f00:1::', '2002:a9fe:a9fe::1', '::127.0.0.1', '::10.1.2.3', '::a9fe:a9fe', '240.0.0.1', '255.255.255.255'])('%s is internal', (ip) => {
    expect(isInternalAddress(ip, [])).toBe(true);
  });
  it.each(['93.184.216.34', '8.8.8.8', '172.32.0.1', '100.128.0.1', '2606:4700::1111', '::ffff:8.8.8.8', '64:ff9b::808:808', '2002:808:808::1', '198.20.0.1', '192.0.1.1'])('%s is public', (ip) => {
    expect(isInternalAddress(ip, [])).toBe(false);
  });
  it('operator CIDR list also exempts unwrapped embedded addresses', () => {
    expect(isInternalAddress('64:ff9b::a00:1', ['10.0.0.0/8'])).toBe(false);
    expect(isInternalAddress('2002:a00:1::', ['10.0.0.0/8'])).toBe(false);
  });
  it('operator CIDR list exempts', () => {
    expect(isInternalAddress('10.1.2.3', ['10.0.0.0/8'])).toBe(false);
    expect(isInternalAddress('127.0.0.1', ['10.0.0.0/8'])).toBe(true);
    expect(isInternalAddress('::1', ['::1/128'])).toBe(false);
  });
});

describe('egress config', () => {
  it('parsePort', () => {
    expect(parsePort(undefined)).toBe(3128);
    expect(parsePort('0')).toBe(0);
    expect(parsePort('8080')).toBe(8080);
    for (const bad of ['abc', '-1', '65536', '1.5', ' ']) expect(() => parsePort(bad)).toThrow(/PORT/);
  });
  it('parseAllowPrivate', () => {
    expect(parseAllowPrivate(undefined)).toEqual([]);
    expect(parseAllowPrivate(' 10.0.0.0/8, ::1/128 ,')).toEqual(['10.0.0.0/8', '::1/128']);
    expect(() => parseAllowPrivate('nonsense')).toThrow(/EGRESS_ALLOW_PRIVATE/);
    expect(() => parseAllowPrivate('10.0.0.0/99')).toThrow(/EGRESS_ALLOW_PRIVATE/);
  });
});

describe('egress proxy: SSRF and failures', () => {
  it('without EGRESS_ALLOW_PRIVATE loopback is denied for CONNECT and HTTP', async () => {
    const up = await echoHttp();
    const { p, logs } = await start([`127.0.0.1:${up.port}`], []);
    const c = await connectVia(p.port, `127.0.0.1:${up.port}`);
    expect(c.status).toBe(403);
    c.sock.destroy();
    const h = await httpVia(p.port, `http://127.0.0.1:${up.port}/`);
    expect(h.status).toBe(403);
    expect(up.hits).toEqual([]);
    expect(logs).toEqual([`egress запрещён: 127.0.0.1 (внутренний адрес; разрешите через EGRESS_ALLOW_PRIVATE)`, `egress запрещён: 127.0.0.1 (внутренний адрес; разрешите через EGRESS_ALLOW_PRIVATE)`]);
  });
  it('allowed name resolving to a private address is denied', async () => {
    const up = await echoHttp();
    const { p, logs } = await start([`localhost:${up.port}`], []);
    const c = await connectVia(p.port, `localhost:${up.port}`);
    expect(c.status).toBe(403);
    c.sock.destroy();
    expect(logs[0]).toBe('egress запрещён: localhost (внутренний адрес; разрешите через EGRESS_ALLOW_PRIVATE)');
  });
  it('CONNECT to a closed port: 502', async () => {
    const s = createTcp(); await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    const closed = (s.address() as AddressInfo).port; await new Promise<void>((r) => s.close(() => r()));
    const { p } = await start([`127.0.0.1:${closed}`]);
    const c = await connectVia(p.port, `127.0.0.1:${closed}`);
    expect(c.status).toBe(502);
    c.sock.destroy();
  });
  it('strips headers named in Connection', async () => {
    const seen: Record<string, unknown>[] = [];
    const s = createHttp((req, res) => { seen.push(req.headers); res.end('ok'); });
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    closers.push(() => new Promise((r) => { s.closeAllConnections(); s.close(() => r()); }));
    const port = (s.address() as AddressInfo).port;
    const { p } = await start([`127.0.0.1:${port}`]);
    await new Promise<void>((res, rej) => {
      const req = httpRequest({ host: '127.0.0.1', port: p.port, path: `http://127.0.0.1:${port}/`, headers: { connection: 'x-secret, close', 'x-secret': 'v', 'x-keep': 'k' } }, (r) => { r.resume(); r.on('end', res); });
      req.on('error', rej); req.end();
    });
    expect(seen[0]!['x-secret']).toBeUndefined();
    expect(seen[0]!['x-keep']).toBe('k');
  });
  it('absolute-URI websocket upgrade: allowed is tunnelled, denied gets 403', async () => {
    const s = createHttp();
    const ups: import('node:stream').Duplex[] = [];
    s.on('upgrade', (req, sock) => { ups.push(sock); sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'); sock.on('data', (d) => sock.write(`ws:${d}`)); sock.on('error', () => {}); });
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    closers.push(() => new Promise((r) => { for (const u of ups) u.destroy(); s.closeAllConnections(); s.close(() => r()); }));
    const port = (s.address() as AddressInfo).port;
    const { p, logs } = await start([`127.0.0.1:${port}`]);
    const ws = (target: string) => new Promise<{ head: string; sock: import('node:net').Socket }>((resolve, reject) => {
      const sock = connect(p.port, '127.0.0.1', () => sock.write(`GET ${target} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`));
      let buf = '';
      sock.on('data', function f(d) { buf += d; if (buf.includes('\r\n\r\n')) { sock.off('data', f); resolve({ head: buf, sock }); } });
      sock.on('error', reject);
    });
    const ok = await ws(`ws://127.0.0.1:${port}/s`);
    expect(ok.head).toMatch(/^HTTP\/1.1 101/);
    const echoed = await new Promise<string>((r) => { ok.sock.once('data', (d) => r(String(d))); ok.sock.write('yo'); });
    expect(echoed).toBe('ws:yo');
    ok.sock.destroy();
    const bad = await ws('ws://evil.test/s');
    expect(bad.head).toMatch(/^HTTP\/1.1 403/);
    bad.sock.destroy();
    expect(logs).toContain('egress запрещён: evil.test');
  });
});

describe('egress proxy: round 2', () => {
  it('client RST during a slow lookup does not crash the proxy', async () => {
    const up = await echoHttp();
    const { p } = await start([`slow.test:${up.port}`], LOCAL, { resolve: async () => { await new Promise((r) => setTimeout(r, 200)); return ['127.0.0.1']; } });
    for (const mk of [(s: import('node:net').Socket) => s.write(`CONNECT slow.test:${up.port} HTTP/1.1\r\n\r\n`), (s: import('node:net').Socket) => s.write(`GET ws://slow.test:${up.port}/ HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`)]) {
      const sock = connect(p.port, '127.0.0.1', () => { mk(sock); setTimeout(() => sock.resetAndDestroy(), 30); });
      sock.on('error', () => {});
    }
    await new Promise((r) => setTimeout(r, 500));
    const r = await httpVia(p.port, `http://slow.test:${up.port}/ok`);
    expect(r.status).toBe(200);
  });
  it('proxy-originated responses carry x-greenproof-egress', async () => {
    const { p } = await start(['allowed.test'], []);
    const hdr = await new Promise<string | undefined>((res, rej) => {
      httpRequest({ host: '127.0.0.1', port: p.port, path: 'http://evil.test/' }, (r) => { r.resume(); res(r.headers['x-greenproof-egress'] as string | undefined); }).on('error', rej).end();
    });
    expect(hdr).toBe('denied');
    const s = createTcp(); await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    const closed = (s.address() as AddressInfo).port; await new Promise<void>((r) => s.close(() => r()));
    const q = await start([`127.0.0.1:${closed}`]);
    const hdr2 = await new Promise<string | undefined>((res, rej) => {
      httpRequest({ host: '127.0.0.1', port: q.p.port, path: `http://127.0.0.1:${closed}/` }, (r) => { r.resume(); res(r.headers['x-greenproof-egress'] as string | undefined); }).on('error', rej).end();
    });
    expect(hdr2).toBe('unreachable');
  });
  it('trusted (operator API) host is exempt from the internal-address block; tenant hosts are not', async () => {
    const up = await echoHttp();
    const entry = apiAllowEntry(`http://127.0.0.1:${up.port}`);
    expect(entry).toBe(`127.0.0.1:${up.port}`);
    const a = await start([entry], [], { trusted: [entry] });
    expect((await httpVia(a.p.port, `http://127.0.0.1:${up.port}/`)).status).toBe(200);
    const b = await start([entry], []);
    expect((await httpVia(b.p.port, `http://127.0.0.1:${up.port}/`)).status).toBe(403);
    expect(b.logs[0]).toBe(`egress запрещён: 127.0.0.1 (внутренний адрес; разрешите через EGRESS_ALLOW_PRIVATE)`);
  });
  it('upgrade with wss:/https: is rejected with 400', async () => {
    const { p } = await start(['127.0.0.1']);
    for (const t of ['wss://127.0.0.1/s', 'https://127.0.0.1/s']) {
      const head = await new Promise<string>((resolve, reject) => {
        const sock = connect(p.port, '127.0.0.1', () => sock.write(`GET ${t} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`));
        sock.once('data', (d) => { sock.destroy(); resolve(String(d)); }); sock.on('error', reject);
      });
      expect(head).toMatch(/^HTTP\/1.1 400/);
    }
  });
});
