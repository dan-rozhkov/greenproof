// One explore attempt on an e2e-bench case: hunt (model builds and accepts laws) and regress (replay on other variants).
import { createHash, randomUUID } from 'node:crypto';
import { appendFile, cp, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { OracleReport } from '@greenproof/explore';
import { readOracle as realReadOracle, startCase as realStartCase, type OracleResult, type SpawnFn, type Variant } from './host.ts';
import { ensureAppRepo } from './apprepo.ts';
import type { ManifestCase } from './source.ts';
import { AREA, acceptAllDrafts, setBaseUrl, writeWorkdir, type Level, type Mode } from './workdir.ts';
import { spawn as nodeSpawn } from 'node:child_process';

export type { Level, Mode } from './workdir.ts';

const here = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(here, '../../..');
const defaultAppRepo = (c: ManifestCase, v: Variant): Promise<string | undefined> => ensureAppRepo(resolve(here, '../.cache'), c, v);

export type AttemptRecord = {
  key: string;
  caseId: string;
  variant: Variant;
  level: Level;
  mode: Mode;
  repeat: number;
  model: string;
  valid: boolean;
  invalidReason?: string;
  exit: number;
  findings: Array<{ id: string; law: string; expected: string; actual: string; status: string }>;
  /** e2e-bench's own oracle looks at the last created entry only: informational, never used for the verdict. */
  benchOracle?: { reached: boolean; oracleHolds: boolean };
  benchOracleNote?: 'last-entry-only';
  /** Regress only: all three records of one runRegress call share it, so retries never mix law sets. */
  unitId?: string;
  laws: number;
  blindLaws: number;
  spentUsd: number;
  durationMs: number;
  finishedAt: string;
};

export const attemptKey = (caseId: string, variant: Variant, level: Level, mode: Mode, model: string, repeat: number): string =>
  `${caseId}|${variant}|${level}|${mode}|${model}|${repeat}`;

/** Folder name from a key: '|' and other unsafe characters replaced, short hash keeps distinct keys distinct. */
export function workdirName(key: string): string {
  const hash = createHash('sha1').update(key).digest('hex').slice(0, 8);
  return `${key.replace(/[^A-Za-z0-9._-]+/g, '_')}-${hash}`;
}

export type AttemptDeps = {
  /** Where `results/work/<key>/` folders live. */
  workRoot: string;
  startCase?: typeof realStartCase;
  readOracle?: (root: string) => Promise<OracleResult>;
  spawn?: SpawnFn;
  /** Text for `hints` at level 'hinted' (the case test literals). */
  hints?: string;
  model?: string;
  repoRoot?: string;
  cli?: string;
  env?: NodeJS.ProcessEnv;
  /** Path of the app's own repository for the variant (`explore.repo`); default: shallow clone into `.cache/apps/`. */
  appRepo?: (c: ManifestCase, v: Variant) => Promise<string | undefined>;
  /** Per `explore` run; default 45 min. */
  exploreTimeoutMs?: number;
  killGraceMs?: number;
};

const defaultSpawn: SpawnFn = (cmd, args, opts) =>
  nodeSpawn(cmd, args, { cwd: opts.cwd, ...(opts.env ? { env: opts.env } : {}), stdio: ['ignore', 'pipe', 'pipe'] });

/** The model is not used in replay: no LLM credentials may reach the child process. */
export function replayEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (k.startsWith('GREENPROOF_LLM_') || k === 'OPENROUTER_API_KEY') continue;
    out[k] = v;
  }
  return out;
}

export const EXPLORE_TIMEOUT_MS = 45 * 60_000;
const STDERR_LINES = 40;

export type ExploreResult = { exit: number; report?: OracleReport; stderrTail?: string; timedOut?: boolean };

function parseReport(text: string): OracleReport | undefined {
  const t = text.trim();
  for (const cand of [t, t.split('\n').at(-1) ?? '']) {
    try {
      const j = JSON.parse(cand) as OracleReport;
      if (j && typeof j === 'object' && j.kind === 'oracle') return j;
    } catch {
      // try the next candidate
    }
  }
  return undefined;
}

/** Runs `explore` once. The oracle report is read from out/explore/<area>/oracle-report.json, with stdout as the fallback. */
export async function runExplore(
  dir: string,
  opts: { replay?: boolean; cli?: string; spawn?: SpawnFn; env?: NodeJS.ProcessEnv; timeoutMs?: number; killGraceMs?: number } = {},
): Promise<ExploreResult> {
  const spawn = opts.spawn ?? defaultSpawn;
  const cli = opts.cli ?? join(REPO_ROOT, 'apps/cli/bin/greenproof.js');
  const baseEnv = opts.env ?? process.env;
  // Hunt runs print elapsed time on progress lines so explore.log shows where the time goes.
  const env = opts.replay ? replayEnv(baseEnv) : { ...baseEnv, GREENPROOF_PROGRESS_TIMES: '1' };
  const timeoutMs = opts.timeoutMs ?? EXPLORE_TIMEOUT_MS;
  const grace = opts.killGraceMs ?? 10_000;
  const reportFile = join(dir, 'out', 'explore', AREA, 'oracle-report.json');
  // A report left by an earlier run in this folder must not be mistaken for this run's.
  await rm(reportFile, { force: true });
  const args = [cli, 'explore', AREA, dir, '--json', '--out', join(dir, 'out'), ...(opts.replay ? ['--replay'] : [])];
  return new Promise((resolveRun) => {
    let out = '';
    const errLines: string[] = [];
    let errBuf = '';
    let errText = '';
    let done = false;
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    const tail = (): string | undefined => {
      const all = errBuf ? [...errLines, errBuf] : errLines;
      return all.length > 0 ? all.slice(-STDERR_LINES).join('\n') : undefined;
    };
    const finish = (r: ExploreResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      const st = tail();
      // Full stdout and stderr of every explore run stay in out/logs for later analysis.
      void saveLogs(dir, args, out, errText).finally(() => resolveRun({ ...r, ...(st ? { stderrTail: st } : {}) }));
    };
    let p: ReturnType<SpawnFn>;
    try {
      p = spawn('node', args, { cwd: dir, env });
    } catch {
      finish({ exit: 2 });
      return;
    }
    p.stdout?.on('data', (d) => (out += d));
    // stderr is a pipe: always drain it, keep only the last lines.
    p.stderr?.on('data', (d) => {
      errText += d;
      errBuf += d;
      let i: number;
      while ((i = errBuf.indexOf('\n')) >= 0) {
        errLines.push(errBuf.slice(0, i));
        errBuf = errBuf.slice(i + 1);
        if (errLines.length > STDERR_LINES) errLines.shift();
      }
    });
    p.on('error', () => finish({ exit: 2 }));
    p.on('close', (code) => {
      void (async () => {
        if (timedOut) return finish({ exit: 2, timedOut: true });
        let report: OracleReport | undefined;
        try {
          report = parseReport(await readFile(reportFile, 'utf8'));
        } catch {
          // no file: fall back to stdout
        }
        report ??= parseReport(out);
        finish({ exit: code ?? 2, ...(report ? { report } : {}) });
      })();
    });
    timer = setTimeout(() => {
      timedOut = true;
      p.kill('SIGTERM');
      killTimer = setTimeout(() => {
        p.kill('SIGKILL');
        finish({ exit: 2, timedOut: true });
      }, grace);
    }, timeoutMs);
  });
}

type Ctx = { root: string; c: ManifestCase; level: Level; repeat: number; deps: AttemptDeps };

const modelOf = (deps: AttemptDeps): string => deps.model ?? (deps.env ?? process.env).GREENPROOF_LLM_MODEL ?? 'unknown';

function toRecord(x: Ctx, v: Variant, mode: Mode, t0: number, r: Partial<AttemptRecord> & { exit: number; report?: OracleReport }): AttemptRecord {
  const model = modelOf(x.deps);
  const rep = r.report;
  return {
    key: attemptKey(x.c.id, v, x.level, mode, model, x.repeat),
    caseId: x.c.id,
    variant: v,
    level: x.level,
    mode,
    repeat: x.repeat,
    model,
    valid: r.valid ?? true,
    ...(r.invalidReason ? { invalidReason: r.invalidReason } : {}),
    exit: r.exit,
    findings: (rep?.findings ?? []).map((f) => ({ id: f.id, law: f.law, expected: f.expected, actual: f.actual, status: f.status })),
    ...(r.benchOracle ? { benchOracle: r.benchOracle, benchOracleNote: 'last-entry-only' as const } : {}),
    laws: rep?.laws.length ?? 0,
    blindLaws: rep?.blindLaws.length ?? 0,
    spentUsd: rep?.model.spentUsd ?? 0,
    durationMs: Date.now() - t0,
    finishedAt: new Date().toISOString(),
  };
}

const oneLine = (e: unknown): string => String((e as Error)?.message ?? e).split('\n').slice(0, 3).join(' | ').slice(0, 400);

async function readBenchOracle(x: Ctx): Promise<{ reached: boolean; oracleHolds: boolean } | undefined> {
  try {
    const o = await (x.deps.readOracle ?? ((r) => realReadOracle(r, x.deps.spawn)))(x.root);
    return { reached: o.reached, oracleHolds: o.oracleHolds };
  } catch {
    return undefined;
  }
}


const withTail = (reason: string, tail?: string): string =>
  tail ? `${reason} | stderr: ${tail.split('\n').filter(Boolean).slice(-5).join(' | ').slice(0, 400)}` : reason;

const exploreOpts = (deps: AttemptDeps) => ({
  ...(deps.cli ? { cli: deps.cli } : {}),
  ...(deps.spawn ? { spawn: deps.spawn } : {}),
  ...(deps.env ? { env: deps.env } : {}),
  ...(deps.exploreTimeoutMs !== undefined ? { timeoutMs: deps.exploreTimeoutMs } : {}),
  ...(deps.killGraceMs !== undefined ? { killGraceMs: deps.killGraceMs } : {}),
});

/**
 * Why a run does not count, or undefined if it does. Only exit 2 (CLI error), a timeout and a missing
 * oracle report make an attempt invalid; exit 1 or 5 with a report counts as is. Exit 4 means laws await review.
 */
function exploreProblem(r: ExploreResult, what: string, allowLaws = false): string | undefined {
  if (r.timedOut) return 'explore timeout';
  if (r.exit === 2) return `${what}: exit 2`;
  if (allowLaws && r.exit === 4) return undefined;
  if (!r.report) return 'no oracle report';
  return undefined;
}

/** Appends one explore run's full stdout and stderr to out/logs/explore.log. Never throws. */
async function saveLogs(dir: string, args: string[], stdout: string, stderr: string): Promise<void> {
  try {
    const logs = join(dir, 'out', 'logs');
    await mkdir(logs, { recursive: true });
    const head = `===== ${new Date().toISOString()} explore ${args.slice(2).join(' ')}`;
    await appendFile(join(logs, 'explore.log'), `${head}\n----- stderr\n${stderr}\n----- stdout\n${stdout}\n`);
  } catch {
    // logs are a diagnostic aid only
  }
}

/** What an attempt leaves for analysis: the greenproof folder (laws, oracle, stories, findings), its config and out (reports, logs). */
const KEPT = new Set(['greenproof', 'greenproof.yml', 'out']);

/** Removes everything else from a workdir after an attempt. */
export async function cleanWorkdir(dir: string): Promise<void> {
  for (const e of await readdir(dir).catch(() => [] as string[])) {
    if (!KEPT.has(e)) await rm(join(dir, e), { recursive: true, force: true });
  }
}

/** Hunt on one variant. The workdir is left in place (the caller cleans it). */
async function hunt(x: Ctx, v: Variant, mode: Mode, dir: string): Promise<AttemptRecord> {
  const t0 = Date.now();
  const start = x.deps.startCase ?? realStartCase;
  const invalid = (reason: string, exit = 2, report?: OracleReport, stderrTail?: string) =>
    toRecord(x, v, mode, t0, { exit, valid: false, invalidReason: withTail(reason, stderrTail), ...(report ? { report } : {}) });
  let host: Awaited<ReturnType<typeof realStartCase>>;
  try {
    host = await start(x.root, x.c, v, x.deps.spawn ? { spawn: x.deps.spawn } : {});
  } catch (e) {
    return invalid(`boot: ${oneLine(e)}`);
  }
  try {
    // A leftover folder from an interrupted attempt must not leak laws, stories or findings into this one.
    await rm(dir, { recursive: true, force: true });
    const appRepo = await (x.deps.appRepo ?? defaultAppRepo)(x.c, v);
    await writeWorkdir(dir, {
      c: x.c,
      url: host.url,
      level: x.level,
      ...(x.deps.hints !== undefined ? { hints: x.deps.hints } : {}),
      repoRoot: x.deps.repoRoot ?? REPO_ROOT,
      ...(appRepo !== undefined ? { appRepo } : {}),
    });
    const ex = exploreOpts(x.deps);
    let r = await runExplore(dir, ex);
    let bad = exploreProblem(r, 'explore', true);
    if (!bad && r.exit === 4) {
      await acceptAllDrafts(dir);
      r = await runExplore(dir, ex);
      bad = exploreProblem(r, 'explore after accept');
    }
    if (bad) return invalid(bad, r.exit, r.report, r.stderrTail);
    const bench = await readBenchOracle(x);
    return toRecord(x, v, mode, t0, { exit: r.exit, ...(r.report ? { report: r.report } : {}), ...(bench ? { benchOracle: bench } : {}) });
  } catch (e) {
    return invalid(`attempt: ${oneLine(e)}`);
  } finally {
    await host.stop().catch(() => undefined);
  }
}

const dirFor = (x: Ctx, v: Variant, mode: Mode): string =>
  join(x.deps.workRoot, workdirName(attemptKey(x.c.id, v, x.level, mode, modelOf(x.deps), x.repeat)));

export async function runHunt(root: string, c: ManifestCase, v: Variant, level: Level, repeat: number, deps: AttemptDeps): Promise<AttemptRecord> {
  const x: Ctx = { root, c, level, repeat, deps };
  const dir = dirFor(x, v, 'hunt');
  try {
    return await hunt(x, v, 'hunt', dir);
  } finally {
    await cleanWorkdir(dir);
  }
}

export async function runRegress(root: string, c: ManifestCase, level: Level, repeat: number, deps: AttemptDeps): Promise<AttemptRecord[]> {
  const x: Ctx = { root, c, level, repeat, deps };
  const cleanDir = dirFor(x, 'clean', 'regress');
  const start = deps.startCase ?? realStartCase;
  const records: AttemptRecord[] = [];
  const dirs = [cleanDir];
  try {
    const clean = await hunt(x, 'clean', 'regress', cleanDir);
    records.push(clean);
    for (const v of ['buggy', 'decoy'] as const) {
      const t0 = Date.now();
      if (!clean.valid) {
        records.push(toRecord(x, v, 'regress', t0, { exit: 2, valid: false, invalidReason: 'no laws: hunt on clean is invalid' }));
        continue;
      }
      const dir = dirFor(x, v, 'regress');
      dirs.push(dir);
      let host: Awaited<ReturnType<typeof realStartCase>>;
      try {
        host = await start(root, c, v, deps.spawn ? { spawn: deps.spawn } : {});
      } catch (e) {
        records.push(toRecord(x, v, 'regress', t0, { exit: 2, valid: false, invalidReason: `boot: ${oneLine(e)}` }));
        continue;
      }
      try {
        await rm(dir, { recursive: true, force: true });
        await mkdir(dir, { recursive: true });
        await cp(join(cleanDir, 'greenproof.yml'), join(dir, 'greenproof.yml'));
        await cp(join(cleanDir, 'greenproof'), join(dir, 'greenproof'), { recursive: true });
        await setBaseUrl(dir, host.url);
        const r = await runExplore(dir, { replay: true, ...exploreOpts(deps) });
        const bad = exploreProblem(r, 'replay');
        if (bad) {
          records.push(
            toRecord(x, v, 'regress', t0, {
              exit: r.exit,
              valid: false,
              invalidReason: withTail(bad, r.stderrTail),
              ...(r.report ? { report: r.report } : {}),
            }),
          );
        } else {
          const bench = await readBenchOracle(x);
          records.push(toRecord(x, v, 'regress', t0, { exit: r.exit, ...(r.report ? { report: r.report } : {}), ...(bench ? { benchOracle: bench } : {}) }));
        }
      } catch (e) {
        records.push(toRecord(x, v, 'regress', t0, { exit: 2, valid: false, invalidReason: `attempt: ${oneLine(e)}` }));
      } finally {
        await host.stop().catch(() => undefined);
      }
    }
    const unitId = randomUUID();
    return records.map((r) => ({ ...r, unitId }));
  } finally {
    for (const d of dirs) await cleanWorkdir(d);
  }
}
