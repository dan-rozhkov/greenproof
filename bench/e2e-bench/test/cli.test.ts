import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AttemptRecord } from '../src/attempt.ts';
import { main, type CliDeps } from '../src/cli.ts';
import type { SpawnFn, Variant } from '../src/host.ts';
import { appendRecord } from '../src/ledger.ts';

const manifest = `
- id: a-case
  app: a
  entry: /a
  login: { form: { url: /login, user: u, password: p } }
  split: dev
  status: ok
- id: b-case
  app: b
  entry: /b
  login: { form: { url: /login, user: u, password: p } }
  split: heldout
  status: ok
- id: c-case
  app: c
  entry: /c
  login: { form: { url: /login, user: u, password: p } }
  split: dev
  status: unbootable
  note: no arm64 image
`;

const spawnExiting = (code: number): SpawnFn => () => {
  const p = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true });
  setImmediate(() => p.emit('close', code));
  return p as unknown as ReturnType<SpawnFn>;
};

let benchDir: string;
let outLines: string[];
let errLines: string[];
beforeEach(() => {
  benchDir = mkdtempSync(join(tmpdir(), 'cli-'));
  writeFileSync(join(benchDir, 'cases.yml'), manifest);
  outLines = [];
  errLines = [];
});

const rec = (caseId: string, variant: Variant, repeat: number, valid = true, level: 'blind' | 'hinted' = 'blind', mode: 'hunt' | 'regress' = 'hunt'): AttemptRecord => ({
  key: `${caseId}|${variant}|${level}|${mode}|m1|${repeat}`,
  caseId,
  variant,
  level,
  mode,
  repeat,
  model: 'm1',
  valid,
  exit: 0,
  findings: [],
  laws: 1,
  blindLaws: 0,
  spentUsd: 0.1,
  durationMs: 1,
  finishedAt: '2026-01-01T00:00:00Z',
});

const base = (extra: CliDeps = {}): CliDeps => ({
  benchDir,
  env: { GREENPROOF_LLM_MODEL: 'm1' },
  spawn: spawnExiting(0),
  out: (l) => outLines.push(l),
  err: (l) => errLines.push(l),
  fetchBench: async () => '/fake/root',
  ...extra,
});

describe('cli', () => {
  it('rejects an unknown --mode with code 2 and a clear message', async () => {
    const code = await main(['run', '--mode', 'bogus', '--level', 'blind'], base());
    expect(code).toBe(2);
    expect(errLines.join('\n')).toMatch(/unknown --mode "bogus": expected hunt\|regress/);
  });

  it('rejects an unknown --level, a missing --level and an unknown flag with code 2', async () => {
    expect(await main(['run', '--mode', 'hunt', '--level', 'x'], base())).toBe(2);
    expect(await main(['run', '--mode', 'hunt'], base())).toBe(2);
    expect(await main(['run', '--mode', 'hunt', '--level', 'blind', '--nope'], base())).toBe(2);
    expect(await main(['score', '--mode', 'hunt', '--level', 'blind', '--split', 'all'], base())).toBe(2);
    expect(await main(['wat'], base())).toBe(2);
  });

  it('run and smoke exit 2 with "Docker is not running" when `docker info` fails', async () => {
    const d = base({ spawn: spawnExiting(1), runHunt: async () => { throw new Error('must not run'); } });
    expect(await main(['run', '--mode', 'hunt', '--level', 'blind'], d)).toBe(2);
    expect(errLines.join('\n')).toContain('Docker is not running');
    errLines.length = 0;
    expect(await main(['smoke'], { ...d, smoke: async () => { throw new Error('must not run'); } })).toBe(2);
    expect(errLines.join('\n')).toContain('Docker is not running');
  });

  it('run skips unbootable cases and keys already done, runs the rest one at a time, appends each record', async () => {
    const attempts = join(benchDir, 'results/attempts.jsonl');
    mkdirSync(join(benchDir, 'results'));
    appendRecord(attempts, rec('a-case', 'buggy', 1));
    appendRecord(attempts, rec('a-case', 'clean', 1, false)); // invalid: run again
    const calls: string[] = [];
    let active = 0;
    const code = await main(['run', '--mode', 'hunt', '--level', 'blind', '--repeats', '1', '--variants', 'buggy,clean'], base({
      runHunt: async (_root, c, v, _level, repeat) => {
        expect(++active).toBe(1);
        calls.push(`${c.id}/${v}/${repeat}`);
        await new Promise((r) => setImmediate(r));
        active--;
        return rec(c.id, v, repeat);
      },
    }));
    expect(code).toBe(0);
    expect(calls).toEqual(['a-case/clean/1', 'b-case/buggy/1', 'b-case/clean/1']);
    const lines = readFileSync(attempts, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(5);
    expect(outLines.filter((l) => l.startsWith('['))).toHaveLength(3);
    expect(outLines.join('\n')).toMatch(/\[1\/3\] a-case clean #1 ok/);
  });

  it('retries an invalid attempt up to --retries and exits 1 if it stays invalid', async () => {
    let n = 0;
    const code = await main(['run', '--mode', 'hunt', '--level', 'blind', '--repeats', '1', '--variants', 'buggy', '--ids', 'a-case', '--retries', '1'], base({
      runHunt: async (_r, c, v, _l, repeat) => {
        n++;
        return rec(c.id, v, repeat, false);
      },
    }));
    expect(n).toBe(2);
    expect(code).toBe(1);
  });

  it('hinted level passes the test text of the matching bench case as hints', async () => {
    const seen: Array<string | undefined> = [];
    const code = await main(['run', '--mode', 'hunt', '--level', 'hinted', '--repeats', '1', '--variants', 'clean', '--ids', 'a-case'], base({
      loadBenchCases: async () => [{ id: 'a-case', app: 'a', title: 't', bug: 'b', decoy: 'd', context: 'c' }],
      extractCaseTest: () => 'act: click; assert: total',
      runHunt: async (_r, c, v, level, repeat, deps) => {
        seen.push(deps.hints);
        return rec(c.id, v, repeat, true, level);
      },
    }));
    expect(code).toBe(0);
    expect(seen).toEqual(['act: click; assert: total']);
  });

  it('regress runs one unit per case and repeat', async () => {
    let n = 0;
    await main(['run', '--mode', 'regress', '--level', 'blind', '--repeats', '2', '--split', 'dev'], base({
      runRegress: async (_r, c, _l, repeat) => {
        n++;
        return (['clean', 'buggy', 'decoy'] as const).map((v) => ({ ...rec(c.id, v, repeat, true, 'blind', 'regress'), unitId: `u${n}` }));
      },
    }));
    expect(n).toBe(2); // only a-case is dev and bootable
  });

  it('score prints the summary and writes it to results/', async () => {
    const code = await main(['score', '--mode', 'hunt', '--level', 'blind', '--split', 'dev'], base());
    expect(code).toBe(0);
    const file = join(benchDir, 'results/summary-blind-hunt-dev-m1.md');
    expect(existsSync(file)).toBe(true);
    expect(outLines.join('\n')).toContain(readFileSync(file, 'utf8').trim());
  });

  it('judge reports the spend from judgeAll', async () => {
    const code = await main(['judge'], base({
      createJudgeModel: () => ({}) as never,
      loadBenchCases: async () => [],
      judgeAll: async () => ({ judgements: [], spentUsd: 0.42 }),
    }));
    expect(code).toBe(0);
    expect(outLines.join('\n')).toContain('$0.42');
  });

  it('regress retries never mix law sets: only a complete unit from one call counts, the unit is retried', async () => {
    const ok = (v: Variant, unitId: string, valid = true): AttemptRecord => ({ ...rec('a-case', v, 1, valid, 'blind', 'regress'), unitId });
    const tries = [
      [ok('clean', 'u1'), ok('buggy', 'u1', false), ok('decoy', 'u1')],
      [ok('clean', 'u2'), ok('buggy', 'u2'), ok('decoy', 'u2', false)],
    ];
    let n = 0;
    const code = await main(['run', '--mode', 'regress', '--level', 'blind', '--repeats', '1', '--ids', 'a-case', '--retries', '1'], base({
      runRegress: async () => tries[n++]!,
    }));
    expect(n).toBe(2);
    expect(code).toBe(1);
    expect(outLines.join('\n')).toMatch(/a-case regress #1 INVALID/);
  });

  it('regress unit status uses the merged ledger: a later complete unit makes it ok', async () => {
    const mk = (id: string, bad?: Variant): AttemptRecord[] =>
      (['clean', 'buggy', 'decoy'] as const).map((v) => ({ ...rec('a-case', v, 1, v !== bad, 'blind', 'regress'), unitId: id }));
    const tries = [mk('u1', 'buggy'), mk('u2')];
    let n = 0;
    const code = await main(['run', '--mode', 'regress', '--level', 'blind', '--repeats', '1', '--ids', 'a-case'], base({ runRegress: async () => tries[n++]! }));
    expect(code).toBe(0);
    expect(outLines.join('\n')).toMatch(/a-case regress #1 ok/);
  });

  it('hinted with a missing bench case exits 2 before any attempt', async () => {
    const code = await main(['run', '--mode', 'hunt', '--level', 'hinted', '--ids', 'a-case'], base({
      loadBenchCases: async () => [],
      runHunt: async () => { throw new Error('must not run'); },
    }));
    expect(code).toBe(2);
    expect(errLines.join('\n')).toContain('a-case');
  });

  it('validates --ids and --variants, dedupes them, and checks smoke flags before Docker', async () => {
    const d = base({ spawn: spawnExiting(1) });
    expect(await main(['run', '--mode', 'hunt', '--level', 'blind', '--ids', 'nope'], d)).toBe(2);
    expect(errLines.join('\n')).toContain('unknown case id');
    expect(await main(['smoke', '--ids', 'nope'], d)).toBe(2);
    expect(errLines.at(-1)).toContain('unknown case id');
    expect(await main(['smoke', '--bogus'], d)).toBe(2);
    expect(errLines.at(-1)).not.toContain('Docker');
    const seen: string[] = [];
    await main(['run', '--mode', 'hunt', '--level', 'blind', '--repeats', '1', '--ids', 'a-case,a-case', '--variants', 'clean,clean'], base({
      runHunt: async (_r, c, v, _l, repeat) => { seen.push(`${c.id}/${v}`); return rec(c.id, v, repeat); },
    }));
    expect(seen).toEqual(['a-case/clean']);
  });

  it('score cost includes invalid and superseded attempts, verdicts do not', async () => {
    const attempts = join(benchDir, 'results/attempts.jsonl');
    mkdirSync(join(benchDir, 'results'));
    appendRecord(attempts, { ...rec('a-case', 'clean', 1, false), spentUsd: 1 });
    appendRecord(attempts, { ...rec('a-case', 'clean', 1, true), spentUsd: 2 });
    await main(['score', '--mode', 'hunt', '--level', 'blind'], base());
    expect(outLines.join('\n')).toContain('Cost, all attempts: $3.00; counted attempts: $2.00');
  });
});
