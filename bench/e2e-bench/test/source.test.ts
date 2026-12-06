import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BENCH_COMMIT,
  extractCaseTest,
  fetchBench,
  loadBenchCases,
  loadManifest,
  splitOf,
} from '../src/source.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const fixtures = join(here, 'fixtures');
const manifestPath = join(here, '..', 'cases.yml');

describe('loadBenchCases', () => {
  it('читает REAL_WORLD_CASES из файла случаев', async () => {
    const cases = await loadBenchCases(fixtures);
    expect(cases).toHaveLength(2);
    expect(cases[0]).toMatchObject({ id: 'demo-first', bug: expect.any(String), decoy: expect.any(String) });
  });
});

describe('extractCaseTest', () => {
  it('отдаёт только литералы agent.* нужного теста, без test.setup', async () => {
    const [first, second] = await loadBenchCases(fixtures);
    const out = extractCaseTest(fixtures, first!);
    expect(out.split('\n')).toEqual([
      `agent.act: Open the "Alpha" item and press 'Save'.`,
      'agent.extract: Names of all items.',
      'agent.assert: The list shows alpha and nothing else.',
    ]);
    expect(out).not.toContain('fake-secret-pass');
    expect(out).not.toContain('beta');
    expect(extractCaseTest(fixtures, second!)).toBe('agent.act: Delete the beta item.');
  });
});

describe('splitOf', () => {
  const manifest = loadManifest(manifestPath);
  const ids = manifest.map((c) => c.id);

  it('детерминирован и опирается на sha256 с солью', () => {
    expect(splitOf(ids[0]!, ids)).toBe(splitOf(ids[0]!, [...ids].reverse()));
    const hash = (id: string) => createHash('sha256').update(`greenproof-e2e-bench-v1:${id}`).digest('hex');
    const dev = [...ids].sort((a, b) => hash(a).localeCompare(hash(b))).slice(0, 8);
    expect(ids.filter((id) => splitOf(id, ids) === 'dev').sort()).toEqual(dev.sort());
  });

  it('из 23 случаев ровно 8 dev', () => {
    expect(ids.filter((id) => splitOf(id, ids) === 'dev')).toHaveLength(8);
  });
});

describe('loadManifest', () => {
  it('23 записи, id уникальны, entry начинается с /, split согласован', () => {
    const manifest = loadManifest(manifestPath);
    const ids = manifest.map((c) => c.id);
    expect(manifest).toHaveLength(23);
    expect(new Set(ids).size).toBe(23);
    for (const c of manifest) {
      expect(c.entry.startsWith('/')).toBe(true);
      expect(c.split).toBe(splitOf(c.id, ids));
    }
  });
});

describe('fetchBench', () => {
  it('бросает ошибку, если HEAD не BENCH_COMMIT', async () => {
    const exec = async (_cmd: string, args: string[]) => (args.includes('rev-parse') ? 'deadbeef\n' : '');
    await expect(fetchBench(join(fixtures, 'no-such-clone'), exec)).rejects.toThrow(/HEAD/);
  });

  it('клонирует, делает checkout BENCH_COMMIT и возвращает путь', async () => {
    const calls: string[][] = [];
    const exec = async (_cmd: string, args: string[]) => {
      calls.push(args);
      return args.includes('rev-parse') ? `${BENCH_COMMIT}\n` : '';
    };
    const dir = join(fixtures, 'no-such-clone');
    expect(await fetchBench(dir, exec)).toBe(dir);
    expect(calls.some((a) => a[0] === 'clone')).toBe(true);
    expect(calls.some((a) => a.includes('checkout') && a.includes(BENCH_COMMIT))).toBe(true);
  });
});
