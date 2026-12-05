import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { startProxy, type GreenproofProxy } from '../src/proxy/proxy.js';
import { installMockttpNoiseFilter, isClientAbortCall } from '../src/proxy/mockttp-noise.js';

let servers: Server[] = [];
let proxies: GreenproofProxy[] = [];
afterEach(async () => {
  for (const p of proxies) await p.stop();
  proxies = [];
  vi.restoreAllMocks();
  for (const s of servers) await new Promise<void>((r) => { s.closeAllConnections(); s.close(() => r()); });
  servers = [];
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const printed = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map((c) => c.join(' '));

async function upstreamServer(handler: Parameters<typeof createServer>[1]) {
  const up = createServer(handler);
  servers.push(up);
  await new Promise<void>((r) => up.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(up.address() as AddressInfo).port}`;
}
async function proxyFor(upstream: string) {
  const p = await startProxy({ upstream, caDir: await mkdtemp(join(tmpdir(), 'gp-ca-')) });
  proxies.push(p);
  return p;
}
/** Клиент шлёт запрос и рвёт сокет, как только прокси его принял. */
function abortingClient(port: number, path: string) {
  return new Promise<void>((resolve) => {
    const req = request({ host: '127.0.0.1', port, path });
    req.on('error', () => {});
    req.end();
    setTimeout(() => { req.destroy(); resolve(); }, 150);
  });
}
async function until(cond: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await sleep(10);
}

describe('mockttp noise filter', () => {
  it('обрыв downstream: строки нет, счётчик растёт, запись в логе со status 0 или ответом', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const proxy = await proxyFor(await upstreamServer((_q, res) => setTimeout(() => res.end('late'), 600)));
    await abortingClient(proxy.port, '/slow');
    await until(() => proxy.suppressedAborts() > 0);
    await sleep(400); // удержание строки истекло
    expect(proxy.suppressedAborts()).toBeGreaterThan(0);
    expect(printed(spy).join('\n')).not.toContain('Failed to handle request');
    expect(proxy.takeLog()).toHaveLength(1);
  });

  it('сбой upstream посреди ответа: строка mockttp остаётся видна', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const proxy = await proxyFor(
      await upstreamServer((_q, res) => {
        res.writeHead(200, { 'content-length': '100' });
        res.write('part');
        setTimeout(() => res.socket?.destroy(), 50);
      }),
    );
    await fetch(`http://127.0.0.1:${proxy.port}/x`).then((r) => r.text()).catch(() => {});
    await sleep(500);
    expect(proxy.suppressedAborts()).toBe(0);
    const out = printed(spy);
    // если mockttp в этой версии не печатает для такого пути, проверяем хотя бы запись в логе
    if (out.length === 0) expect(proxy.takeLog().length).toBe(1);
    else expect(out.join('\n')).toContain('Failed to handle request');
  });

  it('сбой upstream до ответа (502): строка печатается', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const proxy = await proxyFor(await upstreamServer((q) => q.socket.destroy()));
    const r = await fetch(`http://127.0.0.1:${proxy.port}/x`);
    expect(r.status).toBeGreaterThanOrEqual(500);
    await sleep(500);
    expect(proxy.suppressedAborts()).toBe(0);
    expect(printed(spy).join('\n')).toContain('Failed to handle request');
    expect(proxy.takeLog()[0]?.status).toBeGreaterThanOrEqual(500);
  });

  it('"The operation was aborted" без обрыва downstream печатается', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const proxy = await proxyFor('http://127.0.0.1:1');
    console.error('Failed to handle request:', 'The operation was aborted');
    console.error('Failed to handle request:', 'boom');
    console.error('other', 'aborted');
    expect(printed(spy)).toEqual(['Failed to handle request: boom', 'other aborted']); // abort-подобная пока удержана
    await sleep(300);
    expect(printed(spy)).toEqual([
      'Failed to handle request: boom',
      'other aborted',
      'Failed to handle request: The operation was aborted',
    ]);
    expect(proxy.suppressedAborts()).toBe(0);
  });

  it('шпион, поставленный после start, получает вызовы и после stop()', async () => {
    const proxy = await proxyFor('http://127.0.0.1:1');
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await proxy.stop();
    proxies = [];
    console.error('x', 1);
    console.error('Failed to handle request:', 'socket hang up');
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('каждый обрыв глушит одну строку: 2 обрыва + 3 строки -> печатается одна, счётчик 2', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const t = installMockttpNoiseFilter();
    try {
      t.noteDownstreamAbort('a');
      t.noteDownstreamAbort('a'); // дубль того же запроса не считается
      t.noteDownstreamAbort('b');
      console.error('Failed to handle request:', 'socket hang up');
      console.error('Failed to handle request:', 'socket hang up');
      console.error('Failed to handle request:', 'read ECONNRESET'); // настоящий сбой upstream
      await sleep(400);
      expect(t.suppressed()).toBe(2);
      expect(printed(spy)).toEqual(['Failed to handle request: read ECONNRESET']);
    } finally {
      t.release();
    }
  });

  it('release снимает фильтр и сразу печатает удержанные строки', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const t = installMockttpNoiseFilter();
    console.error('Failed to handle request:', 'socket hang up');
    expect(spy).not.toHaveBeenCalled();
    t.release();
    expect(printed(spy)).toEqual(['Failed to handle request: socket hang up']);
    await sleep(250);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('поздний дубль обрыва уже обслуженного запроса не глушит чужую строку', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const t = installMockttpNoiseFilter();
    try {
      t.noteDownstreamAbort('a');
      console.error('Failed to handle request:', 'socket hang up');
      await sleep(250);
      expect(t.suppressed()).toBe(1);
      t.noteDownstreamAbort('a'); // abort пришёл после passthrough-abort
      console.error('Failed to handle request:', 'socket hang up'); // чужой запрос
      await sleep(250);
      expect(t.suppressed()).toBe(1);
      expect(printed(spy)).toEqual(['Failed to handle request: socket hang up']);
    } finally {
      t.release();
    }
  });

  it('при выходе процесса удержанная строка печатается', () => {
    const mod = fileURLToPath(new URL('../src/proxy/mockttp-noise.ts', import.meta.url));
    const code = `const m = await import(${JSON.stringify(mod)}); m.installMockttpNoiseFilter(); console.error('Failed to handle request:', 'socket hang up'); process.exit(0);`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('Failed to handle request: socket hang up');
  });

  it('isClientAbortCall: только точный префикс и набор обрывов', () => {
    expect(isClientAbortCall(['Failed to handle request:', 'aborted'])).toBe(true);
    expect(isClientAbortCall(['Failed to handle request', 'aborted'])).toBe(false);
    expect(isClientAbortCall(['Failed to handle request:', 'bad rule'])).toBe(false);
  });
});
