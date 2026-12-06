import { cp, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { runProbe } from '../src/pipeline/probe.js';
// @ts-expect-error plain ESM without types
import { startSplitDemo } from '../../../fixtures/demo-split/server.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const suite = join(root, 'fixtures/suite-split');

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
    const config = await loadConfig(suite);
    const r = await runProbe({ dir: suite, config, workDir: join(work, 'a') });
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
    const config = await loadConfig(suite);
    const r = await runProbe({ dir: suite, config, workDir: join(work, 'b'), test: 'tests/plan.spec.ts' });
    expect(r.test?.id).toMatch(/plan\.spec\.ts::/);
    await expect(runProbe({ dir: suite, config, workDir: join(work, 'c'), test: 'tests/nope.spec.ts' })).rejects.toThrow(/nope\.spec\.ts/);
  });

  it('трафик мимо прокси (base_url без origins): хостов приложения нет', { timeout: 180_000 }, async () => {
    const copy = join(work, 'bypass');
    await cp(suite, copy, { recursive: true, filter: (s) => !/node_modules|reports|test-results/.test(s) });
    await symlink(join(root, 'node_modules'), join(copy, 'node_modules'));
    await writeFile(join(copy, 'greenproof.yml'), (await readFile(join(suite, 'greenproof.yml'), 'utf8')).replace('app:\n', 'app:\n  origins: []\n') + 'proxy:\n  mode: base_url\n');
    const config = await loadConfig(copy);
    const r = await runProbe({ dir: copy, config, workDir: join(work, 'd') });
    expect(r.hosts.filter((h) => h.app)).toHaveLength(0);
    expect(r.rules).toBe(0);
  });
});
