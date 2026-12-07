import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildFileIndex, type FileIndex } from '../src/code-tools.js';
import {
  codeCacheKey,
  codeCachePath,
  loadCodeCache,
  quoteContext,
  saveCodeCache,
  submitSchema,
  validateEvidence,
  type CodeEvidence,
} from '../src/code-evidence.js';

const run = promisify(execFile);
let dir: string;
let index: FileIndex;

const TEST_LINES = Array.from({ length: 20 }, (_, i) => `// line ${i + 1}`);
TEST_LINES[9] = 'assert  parse("1.5")   ==  90;';

async function put(root: string, rel: string, content: string): Promise<void> {
  await mkdir(join(root, rel, '..'), { recursive: true });
  await writeFile(join(root, rel), content);
}

function fact(file: string, quote: string, extra: Record<string, unknown> = {}) {
  return { about: 'duration', says: 'rule', file, line: 1, quote, kind: 'test' as const, ...extra };
}
function susp(truth: string[], confidence = 0.5, title = 't') {
  return { title, where: 'src/a.php:1', truth, steps: 's', confidence };
}
function raw(facts: ReturnType<typeof fact>[], suspicions: ReturnType<typeof susp>[] = []) {
  return submitSchema.parse({ facts, suspicions });
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'code-evidence-'));
  await put(dir, 'tests/Utils/DurationTest.php', TEST_LINES.join('\n'));
  await put(dir, 'tests/Utils/CrlfTest.php', 'a\r\nassert  parse("1.5")   ==  90;\r\nb\r\n');
  await put(dir, 'src/Utils/Duration.php', 'function parse() { return 90; }');
  await put(dir, '.env', 'API_KEY=abc');
  index = await buildFileIndex({ root: dir });
});
afterAll(() => rm(dir, { recursive: true, force: true }));

describe('validateEvidence', () => {
  it('keeps a verbatim fact, with the kind computed from the path', async () => {
    const { evidence, dropped } = await validateEvidence(raw([fact('tests/Utils/DurationTest.php', TEST_LINES[9]!, { kind: 'doc' })]), index);
    expect(dropped).toEqual([]);
    expect(evidence.facts).toHaveLength(1);
    expect(evidence.facts[0]).toMatchObject({ id: 'F1', kind: 'test', file: 'tests/Utils/DurationTest.php' });
  });

  it('replaces a wrong line with the real 1-based line of the quote', async () => {
    const { evidence } = await validateEvidence(raw([fact('tests/Utils/DurationTest.php', TEST_LINES[9]!, { line: 999 })]), index);
    expect(evidence.facts[0]!.line).toBe(10);
  });

  it('matches across CRLF line ends and doubled spaces', async () => {
    const { evidence } = await validateEvidence(raw([fact('tests/Utils/CrlfTest.php', 'assert parse("1.5") == 90;')]), index);
    expect(evidence.facts).toHaveLength(1);
    const multi = await validateEvidence(raw([fact('tests/Utils/CrlfTest.php', 'a\nassert parse("1.5") == 90;')]), index);
    expect(multi.evidence.facts).toHaveLength(1);
  });

  it('drops implementation, missing quotes and unknown files with reasons', async () => {
    const { evidence, dropped } = await validateEvidence(
      raw([
        fact('src/Utils/Duration.php', 'return 90;'),
        fact('tests/Utils/DurationTest.php', 'not there at all'),
        fact('.env', 'API_KEY=abc'),
        fact('nope.txt', 'x'),
      ]),
      index,
    );
    expect(evidence.facts).toEqual([]);
    expect(dropped.map((d) => d.reason)).toEqual(['implementation', 'not-in-file', 'unknown-file', 'unknown-file']);
    expect(dropped[0]!.item).toContain('F1');
  });

  it('keeps a suspicion on a kept fact and marks one on a dropped fact unproven', async () => {
    const { evidence } = await validateEvidence(
      raw(
        [fact('tests/Utils/DurationTest.php', TEST_LINES[9]!), fact('nope.txt', 'x')],
        [susp(['F1'], 0.9, 'proven'), susp(['F2'], 0.8, 'unproven'), susp([], 0.7, 'bare')],
      ),
      index,
    );
    const by = Object.fromEntries(evidence.suspicions.map((s) => [s.title, s]));
    expect(by.proven!.unproven).toBeUndefined();
    expect(by.proven!.truth).toEqual(['F1']);
    expect(by.unproven!.unproven).toBe(true);
    expect(by.unproven!.truth).toEqual([]);
    expect(by.bare!.unproven).toBe(true);
  });

  it('caps facts at 40 and suspicions at 8 by confidence', async () => {
    const facts = Array.from({ length: 45 }, () => fact('tests/Utils/DurationTest.php', TEST_LINES[9]!));
    const suspicions = Array.from({ length: 10 }, (_, i) => susp(['F1'], i / 10, `s${i}`));
    const { evidence, dropped } = await validateEvidence(raw(facts, suspicions), index);
    expect(evidence.facts).toHaveLength(40);
    expect(evidence.suspicions).toHaveLength(8);
    expect(evidence.suspicions[0]!.title).toBe('s9');
    expect(evidence.suspicions.map((s) => s.title)).not.toContain('s0');
    expect(dropped.filter((d) => d.reason === 'cap')).toHaveLength(7);
  });
});

describe('quoteContext', () => {
  it('returns the quote lines with 6 lines around, clamped', async () => {
    const ctx = (await quoteContext(index, 'tests/Utils/DurationTest.php', TEST_LINES[9]!))!;
    expect(ctx.split('\n')).toEqual(TEST_LINES.slice(3, 16));
    const head = (await quoteContext(index, 'tests/Utils/DurationTest.php', '// line 2'))!;
    expect(head.split('\n')).toEqual(TEST_LINES.slice(0, 8));
  });
  it('maps lines correctly after astral characters', async () => {
    await put(dir, 'tests/EmojiTest.php', ['\u{1F600}\u{1F600}\u{1F600} one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'].join('\n'));
    const idx = await buildFileIndex({ root: dir });
    const ctx = (await quoteContext(idx, 'tests/EmojiTest.php', 'ten', 2))!;
    expect(ctx.split('\n')).toEqual(['eight', 'nine', 'ten']);
  });
  it('is undefined for an unknown file or quote', async () => {
    expect(await quoteContext(index, 'nope.txt', 'x')).toBeUndefined();
    expect(await quoteContext(index, 'tests/Utils/DurationTest.php', 'nothing')).toBeUndefined();
  });
});

describe('code cache', () => {
  it('key changes with tracked and untracked files, is stable otherwise', async () => {
    const repo = await mkdtemp(join(tmpdir(), 'code-key-'));
    try {
      await put(repo, 'a.txt', 'one');
      await run('git', ['init', '-q'], { cwd: repo });
      await run('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'], { cwd: repo });
      await run('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'i'], { cwd: repo });
      const idx = await buildFileIndex({ root: repo });
      const k = () => codeCacheKey({ modelId: 'm', baseUrl: 'u', effort: 'low', entry: '/x', hints: 'h', index: idx });
      const k1 = await k();
      expect(await k()).toBe(k1);
      const seen = new Set([k1]);
      const changed = async (): Promise<void> => {
        const key = await k();
        expect(seen.has(key)).toBe(false);
        seen.add(key);
      };
      // same-size rewrites differ by mtime only
      let t = 1_700_000_000;
      const edit = async (rel: string, content: string): Promise<void> => {
        await put(repo, rel, content);
        await utimes(join(repo, rel), t, t);
        t += 100;
        const i = await buildFileIndex({ root: repo });
        idx.files = i.files;
      };
      await edit('a.txt', 'two!');
      await changed();
      await edit('a.txt', 'tw0!');
      await changed();
      await edit('b.txt', 'new');
      await changed();
      await edit('b.txt', 'nex');
      await changed();
      expect(await codeCacheKey({ modelId: 'other', baseUrl: 'u', effort: 'low', entry: '/x', hints: 'h', index: idx })).not.toBe(await k());
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it('a write under greenproof/ keeps the key; a tracked source edit, base URL and effort change it', async () => {
    const repo = await mkdtemp(join(tmpdir(), 'code-key-gp-'));
    try {
      await put(repo, 'src/a.ts', 'export const a = 1;\n');
      await run('git', ['init', '-q'], { cwd: repo });
      await run('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'], { cwd: repo });
      await run('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'i'], { cwd: repo });
      const key = async (over: { baseUrl?: string; effort?: string } = {}) => {
        const idx = await buildFileIndex({ root: repo, exclude: [join(repo, 'greenproof')] });
        return codeCacheKey({ modelId: 'm', baseUrl: over.baseUrl ?? 'u', effort: over.effort ?? 'low', entry: '/x', index: idx });
      };
      const k1 = await key();
      // greenproof's own output (laws, findings) is untracked and dirty in git, yet keeps the key
      await put(repo, 'greenproof/laws/cart.yaml', 'laws: []\n');
      await put(repo, 'greenproof/findings/cart.json', '{}\n');
      expect(await key()).toBe(k1);
      expect(await key({ baseUrl: 'v' })).not.toBe(k1);
      expect(await key({ effort: 'high' })).not.toBe(k1);
      await put(repo, 'src/a.ts', 'export const a = 22;\n');
      expect(await key()).not.toBe(k1);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it('key works outside a git work tree', async () => {
    const k1 = await codeCacheKey({ modelId: 'm', baseUrl: 'u', effort: 'low', entry: '/x', index });
    expect(k1).toMatch(/^[0-9a-f]{64}$/);
    expect(await codeCacheKey({ modelId: 'm', baseUrl: 'u', effort: 'low', entry: '/x', index })).toBe(k1);
  });

  it('round-trips, and a different key or a corrupt file gives undefined', async () => {
    const evidence: CodeEvidence = {
      facts: [{ id: 'F1', about: 'a', says: 's', file: 'f', line: 1, quote: 'q', kind: 'test' }],
      suspicions: [],
    };
    const v = { evidence, dropped: [{ item: 'F2', reason: 'cap' as const }] };
    await saveCodeCache(dir, 'area1', 'k1', v);
    expect(await loadCodeCache(dir, 'area1', 'k1')).toEqual(v);
    expect(await loadCodeCache(dir, 'area1', 'k2')).toBeUndefined();
    expect(await loadCodeCache(dir, 'missing', 'k1')).toBeUndefined();
    await writeFile(codeCachePath(dir, 'area1'), '{ not json');
    expect(await loadCodeCache(dir, 'area1', 'k1')).toBeUndefined();
    expect(() => codeCachePath(dir, '../x')).toThrow();
  });
});
