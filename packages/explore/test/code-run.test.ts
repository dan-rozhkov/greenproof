import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CodeOutcome, ReadCodeOptions } from '../src/code-reader.js';
import { awaitWithin, startCodeReading } from '../src/code-run.js';
import { loadExploreConfig, type ExploreConfig } from '../src/config.js';
import type { ModelClient } from '../src/model.js';

const client: ModelClient = { generate: async () => ({}) as never, charge: () => undefined, exhausted: () => false, spentUsd: 0, spentTokens: 0, costKnown: false, warnings: [] };
const cfgOf = (code?: Record<string, unknown>): ExploreConfig => loadExploreConfig({ areas: { cart: { entry: '/cart' } }, ...(code ? { code } : {}) });
const EVIDENCE = { facts: [{ id: 'F1', about: 'a', says: 's', file: 'docs/a.md', line: 1, quote: 'q', kind: 'doc' as const }], suspicions: [] };
const DONE: CodeOutcome = { outcome: 'done', evidence: EVIDENCE, dropped: [], seconds: 1, toolCalls: 3, blocked: 0, costUsd: 0.01, tokens: 100 };

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'code-run-'));
  await mkdir(join(dir, 'docs'), { recursive: true });
  await writeFile(join(dir, 'docs/a.md'), 'q\n');
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

const start = (over: Partial<Parameters<typeof startCodeReading>[0]> = {}) =>
  startCodeReading({ dir, area: 'cart', areaCfg: { entry: '/cart' }, cfg: cfgOf(), client, secrets: [], exclude: [join(dir, 'greenproof')], ...over });

describe('startCodeReading', () => {
  it('is off by config: the reader is not called', async () => {
    const read = vi.fn(async () => DONE);
    const r = start({ cfg: cfgOf({ reader: 'off' }), read });
    expect((await r.result).outcome).toBe('off');
    expect(await r.index).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });

  it('is off in model replay mode without an injected reader', async () => {
    vi.stubEnv('GREENPROOF_MODEL_MODE', 'replay');
    const r = start();
    const out = await r.result;
    expect(out.outcome).toBe('off');
    expect(out.error).toBeUndefined();
  });

  it('is off in model record mode without an injected reader; an injected one still runs', async () => {
    vi.stubEnv('GREENPROOF_MODEL_MODE', 'record');
    const out = await start().result;
    expect(out.outcome).toBe('off');
    expect(out.error).toBeUndefined();
    const read = vi.fn(async () => DONE);
    expect((await start({ read }).result).outcome).toBe('done');
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('passes the reader its own caps from the config', async () => {
    let seen: ReadCodeOptions | undefined;
    await start({ cfg: cfgOf({ max_usd: 0.5, max_tokens: 1000 }), read: async (o) => ((seen = o), DONE) }).result;
    expect(seen).toMatchObject({ maxUsd: 0.5, maxTokens: 1000 });
  });

  it('an empty repository is off with a progress line', async () => {
    const empty = await mkdtemp(join(tmpdir(), 'code-run-empty-'));
    const lines: string[] = [];
    const read = vi.fn(async () => DONE);
    try {
      const out = await start({ dir: empty, read, onProgress: (l) => lines.push(l) }).result;
      expect(out.outcome).toBe('off');
      expect(lines).toContain('Код: репозиторий пуст, чтение пропущено');
      expect(read).not.toHaveBeenCalled();
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  });

  it('a done read is cached; the second start with the same repo is cached and does not read', async () => {
    const read = vi.fn(async (_o: ReadCodeOptions) => DONE);
    const first = await start({ read }).result;
    expect(first.outcome).toBe('done');
    expect(read).toHaveBeenCalledTimes(1);
    const saved = JSON.parse(await readFile(join(dir, 'greenproof/code/cart.json'), 'utf8'));
    expect(saved.evidence.facts).toHaveLength(1);
    const second = await start({ read }).result;
    expect(second.outcome).toBe('cached');
    expect(second.evidence).toEqual(EVIDENCE);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('a failed read is not cached', async () => {
    const read = vi.fn(async () => ({ ...DONE, outcome: 'failed' as const, evidence: undefined, error: 'x' }));
    await start({ read }).result;
    await expect(readFile(join(dir, 'greenproof/code/cart.json'), 'utf8')).rejects.toThrow();
  });

  it('a rejecting reader becomes outcome failed', async () => {
    const out = await start({ read: async () => Promise.reject(new Error('boom')) }).result;
    expect(out.outcome).toBe('failed');
    expect(out.error).toBe('boom');
  });

  it('abort() aborts the signal the reader got; the outer signal is linked too', async () => {
    let seen: AbortSignal | undefined;
    const outer = new AbortController();
    const read = (o: ReadCodeOptions): Promise<CodeOutcome> => {
      seen = o.signal;
      return new Promise((res) => o.signal?.addEventListener('abort', () => res({ ...DONE, outcome: 'aborted', evidence: undefined })));
    };
    const r = start({ read, signal: outer.signal });
    await r.index;
    await vi.waitFor(() => expect(seen).toBeDefined());
    outer.abort();
    expect((await r.result).outcome).toBe('aborted');
    expect(seen!.aborted).toBe(true);
    r.abort();
  });
});

describe('awaitWithin', () => {
  it('returns the value, or late when still pending', async () => {
    expect(await awaitWithin(Promise.resolve(5), 1000)).toBe(5);
    expect(await awaitWithin(new Promise<number>(() => undefined), 20)).toBe('late');
  });
  it('an abort makes it late at once', async () => {
    const ac = new AbortController();
    const p = awaitWithin(new Promise<number>(() => undefined), 60_000, ac.signal);
    ac.abort();
    expect(await p).toBe('late');
  });
});
