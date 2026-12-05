import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ProxyAgent, fetch as ufetch } from 'undici';
import { checkStand } from '../src/stand.js';
import { startProxy, type GreenproofProxy } from '../src/proxy/proxy.js';
import type { GreenproofConfig } from '../src/config.js';

const H = 'x-vercel-protection-bypass';
const auth = { header: H, value: 's3cret-bypass' };
const servers: Server[] = [];
let proxy: GreenproofProxy | undefined;

async function listen(handler: Parameters<typeof createServer>[1], host = '127.0.0.1') {
  const seen: Array<Record<string, string | string[] | undefined>> = [];
  const srv = createServer((q, s) => {
    seen.push(q.headers);
    handler!(q, s);
  });
  await new Promise<void>((r) => srv.listen(0, host, r));
  servers.push(srv);
  return { url: `http://${host}:${(srv.address() as AddressInfo).port}`, seen };
}

afterEach(async () => {
  await proxy?.stop();
  proxy = undefined;
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
});

const cfg = (url: string, expect_?: GreenproofConfig['app']['expect']): GreenproofConfig =>
  ({ app: { base_url: url, base_url_env: 'BASE_URL', insecure_tls: false, ...(expect_ ? { expect: expect_ } : {}) } }) as GreenproofConfig;

describe('stand_auth в checkStand', () => {
  it('шлёт заголовок на стенд; без standAuth не шлёт', async () => {
    const a = await listen((_q, s) => { s.writeHead(200); s.end('ok'); });
    expect(await checkStand(cfg(a.url), { baseUrl: a.url, standAuth: auth })).toEqual({ ok: true });
    expect(a.seen[0]![H]).toBe(auth.value);
    await checkStand(cfg(a.url), { baseUrl: a.url });
    expect(a.seen[1]![H]).toBeUndefined();
  });

  it('редирект на другой хост не отправляется и заголовок туда не уходит', async () => {
    const other = await listen((_q, s) => { s.writeHead(200); s.end('x'); });
    const a = await listen((_q, s) => { s.writeHead(302, { location: other.url.replace('127.0.0.1', 'localhost') + '/' }); s.end(); });
    const r = await checkStand(cfg(a.url, { path: '/x' }), { baseUrl: a.url, standAuth: auth });
    expect(r).toMatchObject({ ok: false, code: 'stand_mismatch' });
    expect(other.seen).toHaveLength(0);
  });
});

describe('stand_auth: не понижать схему', () => {
  it('редирект https→http на том же хосте не выполняется (секрет не уходит открытым текстом)', async () => {
    // https-цель эмулируется адресом с протоколом https и редиректом на http того же хоста: до сети не доходит
    const a = await listen((_q, s) => { s.writeHead(302, { location: 'http://127.0.0.1:1/x' }); s.end(); });
    // свой сервер http: переход http→http допустим, https→http проверяется юнит-логикой через небезопасный https-адрес
    const { schemeDowngrade } = await import('../src/stand.js');
    expect(schemeDowngrade(new URL('https://h/a'), new URL('http://h/b'))).toBe(true);
    expect(schemeDowngrade(new URL('http://h/a'), new URL('https://h/b'))).toBe(false);
    expect(schemeDowngrade(new URL('https://h/a'), new URL('https://h/b'))).toBe(false);
    void a;
  });
});

describe('stand_auth в прокси', () => {
  const caDir = () => mkdtemp(join(tmpdir(), 'gp-ca-'));

  it('upstream получает заголовок, клиентский с тем же именем перезаписывается', async () => {
    const up = await listen((_q, s) => { s.writeHead(200); s.end('ok'); });
    proxy = await startProxy({ upstream: up.url, caDir: await caDir(), standAuth: auth });
    const r = await fetch(`http://127.0.0.1:${proxy.port}/a`, { headers: { [H]: 'client-value' } });
    await r.text();
    expect(up.seen[0]![H]).toBe(auth.value);
  });

  it('без standAuth заголовок клиента не трогается', async () => {
    const up = await listen((_q, s) => { s.writeHead(200); s.end('ok'); });
    proxy = await startProxy({ upstream: up.url, caDir: await caDir() });
    await (await fetch(`http://127.0.0.1:${proxy.port}/a`, { headers: { [H]: 'client-value' } })).text();
    expect(up.seen[0]![H]).toBe('client-value');
  });

  it('сторонний хост (system-режим) заголовок не получает, хост стенда — получает', async () => {
    const up = await listen((_q, s) => { s.writeHead(200); s.end('ok'); });
    const third = await listen((_q, s) => { s.writeHead(200); s.end('3'); }, '127.0.0.1');
    proxy = await startProxy({ upstream: up.url, caDir: await caDir(), standAuth: auth });
    const agent = new ProxyAgent(`http://127.0.0.1:${proxy.port}`);
    await (await ufetch(`${third.url.replace('127.0.0.1', 'localhost')}/x`, { dispatcher: agent })).text();
    await (await ufetch(`${up.url}/y`, { dispatcher: agent })).text();
    await agent.close();
    expect(third.seen[0]![H]).toBeUndefined();
    expect(up.seen[0]![H]).toBe(auth.value);
  });

  it('редирект стенда на другой хост: заголовка у цели нет', async () => {
    const third = await listen((_q, s) => { s.writeHead(200); s.end('3'); });
    const thirdUrl = third.url.replace('127.0.0.1', 'localhost');
    const up = await listen((_q, s) => { s.writeHead(302, { location: `${thirdUrl}/z` }); s.end(); });
    proxy = await startProxy({ upstream: up.url, caDir: await caDir(), standAuth: auth });
    const agent = new ProxyAgent(`http://127.0.0.1:${proxy.port}`);
    const r = await ufetch(`${up.url}/go`, { dispatcher: agent, redirect: 'follow' });
    await r.text();
    await agent.close();
    expect(up.seen[0]![H]).toBe(auth.value);
    expect(third.seen[0]![H]).toBeUndefined();
  });

  it('strip_header на заголовок stand_auth не применяется: заголовок уходит, поломка не засчитана', async () => {
    const up = await listen((_q, s) => { s.writeHead(200); s.end('ok'); });
    proxy = await startProxy({ upstream: up.url, caDir: await caDir(), standAuth: auth });
    proxy.setActive({ id: 'strip-bypass', match: { method: '*', path: '/a' }, action: { strip_header: H.toUpperCase() } } as never);
    await (await fetch(`http://127.0.0.1:${proxy.port}/a`, { headers: { [H]: 'client-value' } })).text();
    expect(up.seen[0]![H]).toBe(auth.value);
    expect(proxy.takeLog()[0]!.corruptedBy).toBeUndefined();
  });
});
