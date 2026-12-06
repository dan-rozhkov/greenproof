import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { parse, stringify } from 'yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { replayEnv, type AttemptRecord, runExplore, runHunt, runRegress, workdirName, type AttemptDeps } from '../src/attempt.ts';
import type { SpawnFn } from '../src/host.ts';
import { appendRecord, doneKeys, latestValid, readRecords } from '../src/ledger.ts';
import type { ManifestCase } from '../src/source.ts';
import { acceptAllDrafts, writeWorkdir } from '../src/workdir.ts';

const c: ManifestCase = {
  id: 'x-case',
  app: 'xapp',
  entry: '/books',
  login: { form: { url: '/login', user: 'u', password: 'p' } },
  split: 'dev',
  status: 'ok',
};

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmp0(), 'attempt-'));
});
afterEach(() => undefined);
function tmp0(): string {
  return tmpdir();
}

const report = (replay: boolean, findings: number) => ({
  kind: 'oracle',
  replay,
  laws: [{ id: 'L1' }, { id: 'L2' }],
  blindLaws: [{ lawId: 'L2', reason: 'no-observes' }],
  model: { spentUsd: 0.12 },
  findings: Array.from({ length: findings }, (_, i) => ({ id: `F${i}`, law: 'L1', expected: 'e', actual: 'a', status: 'new' })),
});

type ExploreCall = { dir: string; args: string[]; env: NodeJS.ProcessEnv | undefined; cfg: string; laws?: string; stale: boolean };

/** Fake spawn for `node greenproof.js explore …`: first non-replay run exits 4 and writes draft laws, later runs exit 0. */
type FakeOpts = {
  exits?: number[];
  log: string[];
  /** Replaces stdout of every run. */
  stdout?: string;
  stderr?: string;
  /** The child never exits on its own; SIGTERM is ignored, SIGKILL closes it. */
  hang?: boolean;
  /** Written to out/explore/case/oracle-report.json. */
  reportFile?: unknown;
};

function fakeSpawn(opts: FakeOpts) {
  const calls: ExploreCall[] = [];
  const signals: string[] = [];
  let n = 0;
  const spawn: SpawnFn = (_cmd, args, o) => {
    opts.log.push('explore');
    const lawsPath = join(o.cwd, 'greenproof/laws/case.yml');
    calls.push({
      dir: o.cwd,
      args,
      env: o.env,
      cfg: readFileSync(join(o.cwd, 'greenproof.yml'), 'utf8'),
      stale: existsSync(join(o.cwd, 'STALE')),
      ...(existsSync(lawsPath) ? { laws: readFileSync(lawsPath, 'utf8') } : {}),
    });
    const replay = args.includes('--replay');
    const exit = opts.exits?.[n] ?? (replay ? 0 : n === 0 ? 4 : 0);
    n++;
    if (!replay && n === 1) {
      mkdirSync(join(o.cwd, 'greenproof/laws'), { recursive: true });
      writeFileSync(join(o.cwd, 'greenproof/laws/case.yml'), stringify({ area: 'case', laws: [{ id: 'L1', status: 'draft' }, { id: 'L2', status: 'rejected' }] }));
    }
    mkdirSync(join(o.cwd, 'out'), { recursive: true });
    writeFileSync(join(o.cwd, 'out/report.json'), '{}');
    writeFileSync(join(o.cwd, 'out/report.html'), '<html>');
    const proc = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill(sig?: string): boolean };
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.kill = (sig?: string) => {
      signals.push(sig ?? 'SIGTERM');
      if (sig === 'SIGKILL') queueMicrotask(() => proc.emit('close', null));
      return true;
    };
    if (opts.reportFile !== undefined) {
      mkdirSync(join(o.cwd, 'out/explore/case'), { recursive: true });
      writeFileSync(join(o.cwd, 'out/explore/case/oracle-report.json'), JSON.stringify(opts.reportFile));
    }
    queueMicrotask(() => {
      proc.stdout.write(opts.stdout ?? JSON.stringify(report(replay, exit === 0 && !replay ? 1 : 0), null, 2) + '\n');
      if (opts.stderr) proc.stderr.write(opts.stderr);
      if (!opts.hang) setTimeout(() => proc.emit('close', exit), 1);
    });
    return proc;
  };
  return { spawn, calls, signals };
}

function deps(log: string[], spawn: SpawnFn, extra: Partial<AttemptDeps> = {}): AttemptDeps {
  let port = 18080;
  return {
    workRoot: join(tmp, 'work'),
    model: 'm/test',
    repoRoot: '/repo',
    env: { PATH: '/bin', GREENPROOF_LLM_MODEL: 'm/test', GREENPROOF_LLM_API_KEY: 'k', OPENROUTER_API_KEY: 'o' },
    spawn,
    startCase: async (_r, _c, v) => {
      log.push(`start:${v}`);
      const url = `http://127.0.0.1:${port++}`;
      return { url, stop: async () => void log.push(`stop:${v}`) };
    },
    readOracle: async () => {
      log.push('oracle');
      return { reached: false, oracleHolds: true };
    },
    ...extra,
  };
}

describe('runHunt', () => {
  it('runs start, explore(4), accept, explore(0), oracle, stop and records findings', async () => {
    const log: string[] = [];
    const f = fakeSpawn({ log });
    const r = await runHunt('/bench', c, 'buggy', 'blind', 1, deps(log, f.spawn));
    expect(log).toEqual(['start:buggy', 'explore', 'explore', 'oracle', 'stop:buggy']);
    expect(r.valid).toBe(true);
    expect(r.exit).toBe(0);
    expect(r.findings).toEqual([{ id: 'F0', law: 'L1', expected: 'e', actual: 'a', status: 'new' }]);
    expect(r.laws).toBe(2);
    expect(r.blindLaws).toBe(1);
    expect(r.spentUsd).toBe(0.12);
    expect(r.benchOracle).toEqual({ reached: false, oracleHolds: true });
    expect(r.benchOracleNote).toBe('last-entry-only');
    expect(r.key).toBe('x-case|buggy|blind|hunt|m/test|1');
    // laws were accepted between the runs; the second run is not a replay
    const laws = parse(f.calls[1]!.laws!) as { laws: Array<{ status: string }> };
    expect(laws.laws.map((l) => l.status)).toEqual(['accepted', 'rejected']);
    expect(f.calls[1]!.args).not.toContain('--replay');
  });

  it('keeps the greenproof folder, config, reports and explore logs afterwards, in a folder without "|"', async () => {
    const log: string[] = [];
    const f = fakeSpawn({ log });
    const d = deps(log, f.spawn);
    const r = await runHunt('/bench', c, 'clean', 'blind', 2, d);
    const folders = readdirSync(d.workRoot);
    expect(folders).toEqual([workdirName(r.key)]);
    expect(folders[0]).not.toMatch(/[|/]/);
    const dir = join(d.workRoot, folders[0]!);
    expect(readdirSync(dir).sort()).toEqual(['greenproof', 'greenproof.yml', 'out']);
    expect(readdirSync(join(dir, 'out'))).toEqual(expect.arrayContaining(['logs', 'report.json']));
    expect(readFileSync(join(dir, 'out/logs/explore.log'), 'utf8')).toMatch(/===== .* explore case /);
  });

  it('points explore.repo at the app repository of the hunted variant', async () => {
    const log: string[] = [];
    const f = fakeSpawn({ log });
    const asked: string[] = [];
    const d = deps(log, f.spawn, { appRepo: async (_c, v) => (asked.push(v), `/cache/apps/xapp-${v}`) });
    const r = await runHunt('/bench', c, 'decoy', 'blind', 1, d);
    expect(asked).toEqual(['decoy']);
    const cfg = parse(readFileSync(join(d.workRoot, workdirName(r.key), 'greenproof.yml'), 'utf8')) as { explore: { repo?: string } };
    expect(cfg.explore.repo).toBe('/cache/apps/xapp-decoy');
  });

  it('marks the attempt invalid on explore exit 2 and still stops the host', async () => {
    const log: string[] = [];
    const f = fakeSpawn({ log, exits: [2] });
    const r = await runHunt('/bench', c, 'buggy', 'blind', 1, deps(log, f.spawn));
    expect(r.valid).toBe(false);
    expect(r.exit).toBe(2);
    expect(log).toEqual(['start:buggy', 'explore', 'stop:buggy']);
  });

  it('marks the attempt invalid when the app fails to boot', async () => {
    const log: string[] = [];
    const f = fakeSpawn({ log });
    const r = await runHunt('/bench', c, 'buggy', 'blind', 1, deps(log, f.spawn, { startCase: async () => { throw new Error('boom'); } }));
    expect(r.valid).toBe(false);
    expect(r.invalidReason).toMatch(/boot: boom/);
  });
});

describe('review fixes', () => {
  it('exit 1 with an oracle report is valid and counted as is', async () => {
    const log: string[] = [];
    const f = fakeSpawn({ log, exits: [4, 1] });
    const r = await runHunt('/bench', c, 'buggy', 'blind', 1, deps(log, f.spawn));
    expect(r.valid).toBe(true);
    expect(r.exit).toBe(1);
  });

  it('a run without an oracle report is invalid ("no oracle report")', async () => {
    const log: string[] = [];
    const f = fakeSpawn({ log, exits: [4, 0], stdout: JSON.stringify({ kind: 'laws', laws: [] }) });
    const r = await runHunt('/bench', c, 'buggy', 'blind', 1, deps(log, f.spawn));
    expect(r.valid).toBe(false);
    expect(r.invalidReason).toBe('no oracle report');
    expect(log).toContain('stop:buggy');
  });

  it('prefers out/explore/case/oracle-report.json over stdout', async () => {
    const log: string[] = [];
    const file = { ...report(false, 3) };
    const f = fakeSpawn({ log, exits: [0], reportFile: file, stdout: 'not json at all' });
    const r = await runHunt('/bench', c, 'buggy', 'blind', 1, deps(log, f.spawn));
    expect(r.valid).toBe(true);
    expect(r.findings).toHaveLength(3);
  });

  it('puts a stderr tail into invalidReason and keeps only the last lines', async () => {
    const log: string[] = [];
    const lines = Array.from({ length: 200 }, (_, i) => `line ${i}`).join('\n') + '\n';
    const f = fakeSpawn({ log, exits: [2], stderr: lines });
    const r = await runHunt('/bench', c, 'buggy', 'blind', 1, deps(log, f.spawn));
    expect(r.valid).toBe(false);
    expect(r.invalidReason).toContain('line 199');
    expect(r.invalidReason).not.toContain('line 100');
  });

  it('kills a hung explore (SIGTERM, then SIGKILL), reports a timeout and stops the host', async () => {
    const log: string[] = [];
    const f = fakeSpawn({ log, hang: true });
    const r = await runHunt('/bench', c, 'buggy', 'blind', 1, deps(log, f.spawn, { exploreTimeoutMs: 20, killGraceMs: 10 }));
    expect(r.valid).toBe(false);
    expect(r.invalidReason).toBe('explore timeout');
    expect(f.signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(log.at(-1)).toBe('stop:buggy');
  });

  it('removes a stale workdir before a hunt', async () => {
    const log: string[] = [];
    const f = fakeSpawn({ log });
    const d = deps(log, f.spawn);
    const key = 'x-case|buggy|blind|hunt|m/test|1';
    const dir = join(d.workRoot, workdirName(key));
    mkdirSync(join(dir, 'greenproof/laws'), { recursive: true });
    writeFileSync(join(dir, 'greenproof/laws/case.yml'), stringify({ area: 'case', laws: [{ id: 'OLD', status: 'accepted' }] }));
    writeFileSync(join(dir, 'STALE'), 'x');
    await runHunt('/bench', c, 'buggy', 'blind', 1, d);
    expect(f.calls[0]!.stale).toBe(false);
    expect(f.calls[0]!.laws).toBeUndefined();
  });

  it('removes a stale replay workdir before the regress copy', async () => {
    const log: string[] = [];
    const f = fakeSpawn({ log });
    const d = deps(log, f.spawn);
    const dir = join(d.workRoot, workdirName('x-case|buggy|blind|regress|m/test|1'));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'STALE'), 'x');
    await runRegress('/bench', c, 'blind', 1, d);
    const replay = f.calls.find((x) => x.args.includes('--replay') && x.dir === dir)!;
    expect(replay.stale).toBe(false);
  });

  it("hinted level without hint text throws", async () => {
    await expect(writeWorkdir(join(tmp, 'nh'), { c, url: 'http://h:1', level: 'hinted', repoRoot: '/repo' })).rejects.toThrow(/hinted/);
  });
});

describe('runRegress', () => {
  it('gives 3 records; buggy and decoy replay without LLM credentials', async () => {
    const log: string[] = [];
    const f = fakeSpawn({ log });
    const recs = await runRegress('/bench', c, 'blind', 1, deps(log, f.spawn));
    expect(recs.map((r) => [r.variant, r.mode, r.valid])).toEqual([
      ['clean', 'regress', true],
      ['buggy', 'regress', true],
      ['decoy', 'regress', true],
    ]);
    expect(log).toEqual(['start:clean', 'explore', 'explore', 'oracle', 'stop:clean', 'start:buggy', 'explore', 'oracle', 'stop:buggy', 'start:decoy', 'explore', 'oracle', 'stop:decoy']);
    const replays = f.calls.filter((x) => x.args.includes('--replay'));
    expect(replays).toHaveLength(2);
    for (const x of replays) {
      expect(Object.keys(x.env ?? {}).filter((k) => k.startsWith('GREENPROOF_LLM_') || k === 'OPENROUTER_API_KEY')).toEqual([]);
      expect(x.env?.PATH).toBe('/bin');
    }
    // the model run keeps its credentials
    expect(f.calls[0]!.env?.GREENPROOF_LLM_API_KEY).toBe('k');
    // the hunt turns on elapsed-time progress lines; the replay does not
    expect(f.calls[0]!.env?.GREENPROOF_PROGRESS_TIMES).toBe('1');
    for (const x of replays) expect(x.env?.GREENPROOF_PROGRESS_TIMES).toBeUndefined();
    // replay points at the new variant's url
    const buggyCfg = parse(replays[0]!.cfg) as { app: { base_url: string } };
    expect(buggyCfg.app.base_url).toBe('http://127.0.0.1:18081');
  });

  it('skips replay when the clean hunt is invalid', async () => {
    const log: string[] = [];
    const f = fakeSpawn({ log, exits: [2] });
    const recs = await runRegress('/bench', c, 'blind', 1, deps(log, f.spawn));
    expect(recs.map((r) => r.valid)).toEqual([false, false, false]);
    expect(log).not.toContain('start:buggy');
  });
});

describe('replayEnv / runExplore', () => {
  it('strips GREENPROOF_LLM_* and OPENROUTER_API_KEY', () => {
    expect(replayEnv({ A: '1', GREENPROOF_LLM_MODEL: 'x', GREENPROOF_LLM_BASE_URL: 'y', OPENROUTER_API_KEY: 'z' })).toEqual({ A: '1' });
  });

  it('passes --replay and parses the report from stdout', async () => {
    const log: string[] = [];
    const f = fakeSpawn({ log });
    mkdirSync(join(tmp, 'w'), { recursive: true });
    writeFileSync(join(tmp, 'w/greenproof.yml'), 'app: {}\n');
    const r = await runExplore(join(tmp, 'w'), { replay: true, cli: '/cli.js', spawn: f.spawn });
    expect(f.calls[0]!.args).toEqual(['/cli.js', 'explore', 'case', join(tmp, 'w'), '--json', '--out', join(tmp, 'w/out'), '--replay']);
    expect(r.report?.kind).toBe('oracle');
  });
});

describe('workdir', () => {
  it('acceptAllDrafts turns drafts into accepted and leaves rejected alone', async () => {
    const dir = join(tmp, 'a');
    mkdirSync(join(dir, 'greenproof/laws'), { recursive: true });
    writeFileSync(
      join(dir, 'greenproof/laws/case.yml'),
      stringify({ area: 'case', laws: [{ id: 'L1', status: 'draft' }, { id: 'L2', status: 'rejected' }, { id: 'L3', status: 'accepted' }, { id: 'L4', status: 'draft' }] }),
    );
    expect(await acceptAllDrafts(dir)).toBe(2);
    const f = parse(readFileSync(join(dir, 'greenproof/laws/case.yml'), 'utf8')) as { laws: Array<{ status: string }> };
    expect(f.laws.map((l) => l.status)).toEqual(['accepted', 'rejected', 'accepted', 'accepted']);
    expect(await acceptAllDrafts(join(tmp, 'none'))).toBe(0);
  });

  const read = (dir: string) => parse(readFileSync(join(dir, 'greenproof.yml'), 'utf8')) as {
    app: { base_url: string };
    run: { command: string };
    explore: { areas: { case: { entry: string; hints?: string } }; login: Record<string, unknown>; budget: { model_usd: number } };
  };

  it('blind level writes no hints', async () => {
    const dir = join(tmp, 'b');
    await writeWorkdir(dir, { c, url: 'http://h:1', level: 'blind', hints: 'secret test text', repoRoot: '/repo' });
    const cfg = read(dir);
    expect(cfg.explore.areas.case).toEqual({ entry: '/books' });
    expect(cfg.app.base_url).toBe('http://h:1');
    expect(cfg.run.command).toBe('true');
    expect(cfg.explore.budget.model_usd).toBe(1);
    expect(cfg.explore.login).toEqual({ form: { url: '/login', user: 'u', password: 'p' } });
  });

  it('writes explore.repo when the app repository is given, at any level', async () => {
    const dir = join(tmp, 'r');
    await writeWorkdir(dir, { c, url: 'http://h:1', level: 'blind', repoRoot: '/repo', appRepo: '/cache/apps/xapp-1.0' });
    expect((read(dir).explore as unknown as { repo?: string }).repo).toBe('/cache/apps/xapp-1.0');
    const none = join(tmp, 'r0');
    await writeWorkdir(none, { c, url: 'http://h:1', level: 'blind', repoRoot: '/repo' });
    expect('repo' in read(none).explore).toBe(false);
  });

  it('hinted level writes hints', async () => {
    const dir = join(tmp, 'h');
    await writeWorkdir(dir, { c, url: 'http://h:1', level: 'hinted', hints: 'agent.act("x")', repoRoot: '/repo' });
    expect(read(dir).explore.areas.case.hints).toBe('agent.act("x")');
  });

  it("splits an entry with '#' and keeps the full path in hints for hinted only", async () => {
    const ghost = { ...c, entry: '/ghost/#/posts?tag=spring-launch' };
    const b = join(tmp, 'gb');
    const h = join(tmp, 'gh');
    await writeWorkdir(b, { c: ghost, url: 'http://h:1', level: 'blind', hints: 'x', repoRoot: '/repo' });
    await writeWorkdir(h, { c: ghost, url: 'http://h:1', level: 'hinted', hints: 'x', repoRoot: '/repo' });
    expect(read(b).explore.areas.case).toEqual({ entry: '/ghost/' });
    const hinted = read(h).explore.areas.case;
    expect(hinted.entry).toBe('/ghost/');
    expect(hinted.hints).toContain('/ghost/#/posts?tag=spring-launch');
    expect(hinted.hints).toContain('x');
    expect(hinted.entry).toMatch(/^\/(?!\/)[^\s#]*$/);
  });

  it('makes storage_state_command paths absolute (relative to the repo root)', async () => {
    const dir = join(tmp, 's');
    const g: ManifestCase = {
      ...c,
      login: {
        storage_state_command: 'node bench/e2e-bench/logins/login.ts ghost bench/e2e-bench/results/state/ghost.json',
        storage_state: 'bench/e2e-bench/results/state/ghost.json',
      },
    };
    await writeWorkdir(dir, { c: g, url: 'http://h:1', level: 'blind', repoRoot: '/repo' });
    expect(read(dir).explore.login).toEqual({
      storage_state_command: 'node /repo/bench/e2e-bench/logins/login.ts ghost /repo/bench/e2e-bench/results/state/ghost.json',
      storage_state: '/repo/bench/e2e-bench/results/state/ghost.json',
    });
  });
});

describe('ledger dedupe', () => {
  const rec = (key: string, valid: boolean, spentUsd = 0): AttemptRecord => ({
    key, caseId: 'a', variant: 'clean', level: 'blind', mode: 'regress', repeat: 1, model: 'm', valid, exit: 0,
    findings: [], laws: 0, blindLaws: 0, spentUsd, durationMs: 1, finishedAt: 'now',
  });

  it('latestValid: the last valid record per key wins, an invalid one never replaces a valid one', () => {
    const out = latestValid([rec('k', true, 1), rec('k', false), rec('k', true, 2), rec('j', false, 5), rec('j', false, 6)]);
    expect(out.map((r) => [r.key, r.valid, r.spentUsd])).toEqual([['k', true, 2], ['j', false, 6]]);
  });

  it('regress units: the latest complete unit wins; with none complete nothing of the latest counts', () => {
    const u = (id: string, bad: string[] = [], spent = 0): AttemptRecord[] =>
      ['clean', 'buggy', 'decoy'].map((v) => ({ ...rec(`a|${v}`, !bad.includes(v), spent), variant: v as AttemptRecord['variant'], unitId: id }));
    const mixed = latestValid([...u('u1', ['buggy']), ...u('u2', ['decoy'])]);
    expect(mixed).toHaveLength(3);
    expect(mixed.every((r) => !r.valid)).toBe(true);
    const ok = latestValid([...u('u1', ['buggy']), ...u('u2', [], 7), ...u('u3', ['clean'])]);
    expect(ok.map((r) => [r.unitId, r.valid])).toEqual([['u2', true], ['u2', true], ['u2', true]]);
  });

  it('readRecords dedupes and skips unreadable lines with a warning', () => {
    const p = join(tmp, 'dup.jsonl');
    appendRecord(p, rec('k', true, 1));
    writeFileSync(p, readFileSync(p, 'utf8') + '{broken\n');
    appendRecord(p, rec('k', true, 2));
    const warn = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const rs = readRecords(p);
    expect(rs).toHaveLength(1);
    expect(rs[0]!.spentUsd).toBe(2);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(':2:'));
    warn.mockRestore();
    expect([...doneKeys(p)]).toEqual(['k']);
  });
});

describe('ledger', () => {
  const base: Omit<AttemptRecord, 'key' | 'valid'> = { caseId: 'a', variant: 'buggy', level: 'blind', mode: 'hunt', repeat: 1, model: 'm', exit: 0, findings: [], laws: 0, blindLaws: 0, spentUsd: 0, durationMs: 1, finishedAt: 'now' };

  it('doneKeys skips invalid records; read/append round-trips', () => {
    const p = join(tmp, 'results/attempts.jsonl');
    expect(readRecords(p)).toEqual([]);
    appendRecord(p, { ...base, key: 'k1', valid: true });
    appendRecord(p, { ...base, key: 'k2', valid: false, invalidReason: 'x' });
    expect(readRecords(p)).toHaveLength(2);
    expect([...doneKeys(p)]).toEqual(['k1']);
    expect(existsSync(p)).toBe(true);
  });
});
