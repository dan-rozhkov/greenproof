import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { readOracle, startCase, type SpawnFn } from '../src/host.ts';
import type { ManifestCase } from '../src/source.ts';

const c: ManifestCase = {
  id: 'x-case',
  app: 'xapp',
  entry: '/',
  login: { form: { url: '/login', user: 'u', password: 'p' } },
  split: 'dev',
  status: 'ok',
};

type Script = { out?: string; err?: string; code?: number; hang?: boolean };
type Call = { cmd: string; args: string[]; cwd: string };

/** Поддельный spawn: сценарий по строке команды; записывает вызовы. */
function fake(script: (cmd: string, args: string[]) => Script) {
  const calls: Call[] = [];
  const killed: string[] = [];
  const spawn: SpawnFn = (cmd, args, opts) => {
    calls.push({ cmd, args, cwd: opts.cwd });
    const s = script(cmd, args);
    const proc = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill(): boolean };
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.kill = () => {
      killed.push(`${cmd} ${args.join(' ')}`);
      queueMicrotask(() => proc.emit('close', null));
      return true;
    };
    queueMicrotask(() => {
      if (s.out) proc.stdout.write(s.out);
      if (s.err) proc.stderr.write(s.err);
      if (!s.hang) setTimeout(() => proc.emit('close', s.code ?? 0), 5);
    });
    return proc;
  };
  return { spawn, calls, killed };
}

const isServe = (args: string[]) => args.includes('serve');

describe('startCase', () => {
  it('разбирает READY среди прочего вывода и отдаёт url', async () => {
    const f = fake((_cmd, args) =>
      isServe(args) ? { out: 'boot...\npulling image\nREADY {"url":"http://127.0.0.1:18080"}\n', hang: true } : {},
    );
    const h = await startCase('/root', c, 'buggy', { spawn: f.spawn });
    expect(h.url).toBe('http://127.0.0.1:18080');
    const serve = f.calls.find((x) => isServe(x.args))!;
    expect(serve.cwd).toBe('/root/apps/real-world');
    expect(serve.args).toEqual(['host.mjs', 'serve', 'xapp', 'x-case', 'buggy']);
    await h.stop();
    expect(f.calls.some((x) => x.args.includes('stop'))).toBe(true);
    expect(f.killed.some((k) => k.includes('serve'))).toBe(true);
  });

  it('строка Error до READY даёт отказ с хвостом лога', async () => {
    const f = fake((_cmd, args) =>
      isServe(args) ? { out: 'step 1\nstep 2\n', err: 'Error: образ не найден\n    at foo\n', hang: true } : {},
    );
    await expect(startCase('/root', c, 'clean', { spawn: f.spawn })).rejects.toThrow(/Error: образ не найден[\s\S]*step 1/);
  });

  it('завершение serve без READY — отказ с кодом', async () => {
    const f = fake((_cmd, args) => (isServe(args) ? { out: 'oops\n', code: 3 } : {}));
    await expect(startCase('/root', c, 'clean', { spawn: f.spawn })).rejects.toThrow(/кодом 3[\s\S]*oops/);
  });

  it('stop идёт до serve', async () => {
    const f = fake((_cmd, args) => (isServe(args) ? { out: 'READY {"url":"http://127.0.0.1:18080"}\n', hang: true } : {}));
    await startCase('/root', c, 'decoy', { spawn: f.spawn });
    const iStop = f.calls.findIndex((x) => x.args.includes('stop'));
    const iServe = f.calls.findIndex((x) => isServe(x.args));
    expect(iStop).toBeGreaterThanOrEqual(0);
    expect(iStop).toBeLessThan(iServe);
  });

  it('ошибка первого stop (нет сокета) глотается', async () => {
    const f = fake((_cmd, args) =>
      args.includes('stop') ? { err: 'Error: connect ENOENT /tmp/real-world-host.sock', code: 1 } : isServe(args) ? { out: 'READY {"url":"http://u"}\n', hang: true } : {},
    );
    await expect(startCase('/root', c, 'clean', { spawn: f.spawn })).resolves.toMatchObject({ url: 'http://u' });
  });

  it('чистит контейнеры прошлой попытки до serve', async () => {
    const f = fake((cmd, args) =>
      cmd === 'docker' && args[0] === 'ps' ? { out: 'abc123\ndef456\n' } : isServe(args) ? { out: 'READY {"url":"http://u"}\n', hang: true } : {},
    );
    await startCase('/root', c, 'clean', { spawn: f.spawn });
    const rm = f.calls.findIndex((x) => x.cmd === 'docker' && x.args[0] === 'rm');
    expect(rm).toBeGreaterThanOrEqual(0);
    expect(f.calls[rm]!.args).toEqual(expect.arrayContaining(['-f', 'abc123', 'def456']));
    expect(rm).toBeLessThan(f.calls.findIndex((x) => isServe(x.args)));
  });

  it('таймаут даёт отказ «не поднялось за N с»', async () => {
    const f = fake((_cmd, args) => (isServe(args) ? { out: 'ещё грузится\n', hang: true } : {}));
    await expect(startCase('/root', c, 'clean', { spawn: f.spawn, timeoutMs: 50 })).rejects.toThrow(/приложение не поднялось за 0\.05 с/);
    expect(f.killed.some((k) => k.includes('serve'))).toBe(true);
  });
});

describe('readOracle', () => {
  it('разбирает последнюю строку {"result":…}', async () => {
    const f = fake(() => ({ out: 'шум\n{"result":{"reached":true,"oracleHolds":false,"reachedBugScreen":true}}\n' }));
    const r = await readOracle('/root', f.spawn);
    expect(r).toEqual({ reached: true, oracleHolds: false, reachedBugScreen: true });
    expect(f.calls[0]!.args).toEqual(['host.mjs', 'oracle']);
  });

  it('ненулевой код — отказ', async () => {
    const f = fake(() => ({ err: 'Error: нет сокета', code: 1 }));
    await expect(readOracle('/root', f.spawn)).rejects.toThrow(/нет сокета/);
  });
});
