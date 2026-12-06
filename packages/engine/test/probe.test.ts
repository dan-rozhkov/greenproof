import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { runProbe } from '../src/pipeline/probe.js';
import { copySuite } from './suite-copy.js';
// @ts-expect-error plain ESM without types
import { startSplitDemo } from '../../../fixtures/demo-split/server.mjs';


let demo: { front: string; api: string; stop(): Promise<void> };
let work: string;
beforeAll(async () => {
  demo = await startSplitDemo();
  work = await mkdtemp(join(tmpdir(), 'greenproof-probe-'));
  vi.stubEnv('FRONT_PORT', new URL(demo.front).port);
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await demo?.stop();
  if (work) await rm(work, { recursive: true, force: true });
});

describe('runProbe', () => {
  it('suite-split: фронт и API — хосты приложения, у API есть json, правила выведены', { timeout: 180_000 }, async () => {
    const dir = await copySuite('suite-split', join(work, 'suite-a'));
    const config = await loadConfig(dir);
    const r = await runProbe({ dir, config, workDir: join(work, 'a') });
    const front = r.hosts.find((h) => h.host.endsWith(`:${new URL(demo.front).port}`));
    const api = r.hosts.find((h) => h.host.endsWith(`:${new URL(demo.api).port}`));
    expect(front).toMatchObject({ app: true });
    expect(front!.requests).toBeGreaterThan(0);
    expect(api).toMatchObject({ app: true });
    expect(api!.json).toBeGreaterThan(0);
    expect(r.rules).toBeGreaterThan(0);
    expect(r.paths).toBeGreaterThan(0);
    expect(r.test?.status).toBe('passed');
    expect(r.testsTotal).toBe(2);
    expect(r.command).toContain('playwright test');
  });

  it('--test: берёт первый тест файла; несуществующий файл — ошибка', { timeout: 180_000 }, async () => {
    const dir = await copySuite('suite-split', join(work, 'suite-b'));
    const config = await loadConfig(dir);
    const r = await runProbe({ dir, config, workDir: join(work, 'b'), test: 'tests/plan.spec.ts' });
    expect(r.test?.id).toMatch(/plan\.spec\.ts::/);
    await expect(runProbe({ dir, config, workDir: join(work, 'c'), test: 'tests/nope.spec.ts' })).rejects.toThrow(/nope\.spec\.ts/);
  });

  it('трафик мимо прокси (base_url без origins): хостов приложения нет', { timeout: 180_000 }, async () => {
    const copy = join(work, 'bypass');
    await copySuite('suite-split', copy);
    await writeFile(join(copy, 'greenproof.yml'), (await readFile(join(copy, 'greenproof.yml'), 'utf8')).replace('app:\n', 'app:\n  origins: []\n') + 'proxy:\n  mode: base_url\n');
    const config = await loadConfig(copy);
    const r = await runProbe({ dir: copy, config, workDir: join(work, 'd') });
    expect(r.hosts.filter((h) => h.app)).toHaveLength(0);
    expect(r.rules).toBe(0);
  });
});
