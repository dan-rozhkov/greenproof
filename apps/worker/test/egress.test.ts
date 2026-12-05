import { connect, createServer as createTcp, type Server as TcpServer } from 'node:net';
import { createServer as createHttp, request as httpRequest, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { buildAllowList, DEFAULT_EGRESS_ALLOW, hostAllowed, startEgressProxy, type EgressProxy } from '../src/egress/proxy.js';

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
async function start(allow: string[]): Promise<{ p: EgressProxy; logs: string[] }> {
  const logs: string[] = [];
  const p = await startEgressProxy({ port: 0, allow, log: (l) => logs.push(l) });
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
