import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { startProxy } from '../src/proxy/proxy.js';
import { getSuppressedAbortCount, isClientAbortCall } from '../src/proxy/mockttp-noise.js';

let servers: Server[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of servers) await new Promise<void>((r) => { s.closeAllConnections(); s.close(() => r()); });
  servers = [];
});

describe('mockttp noise filter', () => {
  it('abort клиента посреди запроса не печатает "Failed to handle request"', async () => {
    const up = createServer((_q, res) => setTimeout(() => res.end('late'), 800));
    servers.push(up);
    await new Promise<void>((r) => up.listen(0, '127.0.0.1', r));
    // шпион ставится ДО startProxy: фильтр оборачивает его, и мы видим только пропущенное
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const proxy = await startProxy({
      upstream: `http://127.0.0.1:${(up.address() as AddressInfo).port}`,
      caDir: await mkdtemp(join(tmpdir(), 'gp-ca-')),
    });
    const suppressedBefore = getSuppressedAbortCount();
    try {
      for (let i = 0; i < 3; i++) {
        await new Promise<void>((resolve) => {
          const req = request({ host: '127.0.0.1', port: proxy.port, path: '/slow' });
          req.on('error', () => {});
          req.end();
          setTimeout(() => { req.destroy(); resolve(); }, 150);
        });
      }
      await new Promise((r) => setTimeout(r, 1200));
      await proxy.idle(2000);
    } finally {
      await proxy.stop();
    }
    expect(spy.mock.calls.flat().join(' ')).not.toContain('Failed to handle request');
    // обрыв посчитан, а не потерян
    expect(getSuppressedAbortCount()).toBeGreaterThan(suppressedBefore);
    expect(proxy.takeLog()).toHaveLength(3);
  });

  it('не-abort ошибка проходит через фильтр, abort глушится, фильтр снимается после stop()', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const before = console.error;
    const caDir = await mkdtemp(join(tmpdir(), 'gp-ca-'));
    const a = await startProxy({ upstream: 'http://127.0.0.1:1', caDir });
    const b = await startProxy({ upstream: 'http://127.0.0.1:1', caDir });
    const installed = console.error;
    expect(installed).not.toBe(before);

    console.error('Failed to handle request:', 'socket hang up');
    console.error('Failed to handle request:', 'boom: unexpected');
    console.error('other', 'aborted');
    const out = spy.mock.calls.map((c) => c.join(' '));
    expect(out).toEqual(['Failed to handle request: boom: unexpected', 'other aborted']);

    await a.stop();
    expect(console.error).toBe(installed); // b ещё жив
    await b.stop();
    expect(console.error).toBe(before);
  });

  it('isClientAbortCall: только точный префикс и набор обрывов', () => {
    expect(isClientAbortCall(['Failed to handle request:', 'aborted'])).toBe(true);
    expect(isClientAbortCall(['Failed to handle request:', Object.assign(new Error('x'), { code: 'ECONNRESET' })])).toBe(true);
    expect(isClientAbortCall(['Failed to handle request', 'aborted'])).toBe(false);
    expect(isClientAbortCall(['Failed to handle request:', 'bad rule'])).toBe(false);
  });
});
