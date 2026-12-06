// One explore attempt on an e2e-bench case: hunt (model builds and accepts laws) and regress (replay on other variants).
import { createHash } from 'node:crypto';
import { cp, mkdir, readdir, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { OracleReport } from '@greenproof/explore';
import { readOracle as realReadOracle, startCase as realStartCase, type OracleResult, type SpawnFn, type Variant } from './host.ts';
import type { ManifestCase } from './source.ts';
import { AREA, acceptAllDrafts, setBaseUrl, writeWorkdir, type Level, type Mode } from './workdir.ts';
import { spawn as nodeSpawn } from 'node:child_process';

export type { Level, Mode } from './workdir.ts';

const here = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(here, '../../..');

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

export async function runExplore(
  dir: string,
  opts: { replay?: boolean; cli?: string; spawn?: SpawnFn; env?: NodeJS.ProcessEnv } = {},
): Promise<{ exit: number; report?: OracleReport }> {
  const spawn = opts.spawn ?? defaultSpawn;
  const cli = opts.cli ?? join(REPO_ROOT, 'apps/cli/bin/greenproof.js');
  const baseEnv = opts.env ?? process.env;
  const env = opts.replay ? replayEnv(baseEnv) : baseEnv;
  const args = [cli, 'explore', AREA, dir, '--json', '--out', join(dir, 'out'), ...(opts.replay ? ['--replay'] : [])];
  return new Promise((res) => {
    let out = '';
    let p;
    try {
      p = spawn('node', args, { cwd: dir, env });
    } catch {
      res({ exit: 2 });
      return;
    }
    p.stdout?.on('data', (d) => (out += d));
    p.on('error', () => res({ exit: 2 }));
    p.on('close', (code) => {
      const exit = code ?? 2;
      let report: OracleReport | undefined;
      const text = out.trim();
      for (const cand of [text, text.split('\n').at(-1) ?? '']) {
        try {
          const j = JSON.parse(cand) as OracleReport;
          if (j && typeof j === 'object' && j.kind === 'oracle') {
            report = j;
            break;
          }
        } catch {
          // try the next candidate
        }
      }
      res(report ? { exit, report } : { exit });
    });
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

/** Removes everything in a workdir except out/report.json. */
export async function cleanWorkdir(dir: string): Promise<void> {
  for (const e of await readdir(dir).catch(() => [] as string[])) {
    if (e !== 'out') await rm(join(dir, e), { recursive: true, force: true });
  }
  const out = join(dir, 'out');
  for (const e of await readdir(out).catch(() => [] as string[])) {
    if (e !== 'report.json') await rm(join(out, e), { recursive: true, force: true });
  }
}

/** Hunt on one variant. The workdir is left in place (the caller cleans it). */
async function hunt(x: Ctx, v: Variant, mode: Mode, dir: string): Promise<AttemptRecord> {
  const t0 = Date.now();
  const start = x.deps.startCase ?? realStartCase;
  const invalid = (reason: string, exit = 2, report?: OracleReport) =>
    toRecord(x, v, mode, t0, { exit, valid: false, invalidReason: reason, ...(report ? { report } : {}) });
  let host: Awaited<ReturnType<typeof realStartCase>>;
  try {
    host = await start(x.root, x.c, v, x.deps.spawn ? { spawn: x.deps.spawn } : {});
  } catch (e) {
    return invalid(`boot: ${oneLine(e)}`);
  }
  try {
    await writeWorkdir(dir, {
      c: x.c,
      url: host.url,
      level: x.level,
      ...(x.deps.hints !== undefined ? { hints: x.deps.hints } : {}),
      repoRoot: x.deps.repoRoot ?? REPO_ROOT,
    });
    const ex = { ...(x.deps.cli ? { cli: x.deps.cli } : {}), ...(x.deps.spawn ? { spawn: x.deps.spawn } : {}), ...(x.deps.env ? { env: x.deps.env } : {}) };
    let r = await runExplore(dir, ex);
    if (r.exit !== 4 && r.exit !== 0) return invalid(`explore exit ${r.exit}`, r.exit, r.report);
    if (r.exit === 4) {
      await acceptAllDrafts(dir);
      r = await runExplore(dir, ex);
      if (r.exit !== 0) return invalid(`explore after accept: exit ${r.exit}`, r.exit, r.report);
    }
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
        await mkdir(dir, { recursive: true });
        await cp(join(cleanDir, 'greenproof.yml'), join(dir, 'greenproof.yml'));
        await cp(join(cleanDir, 'greenproof'), join(dir, 'greenproof'), { recursive: true });
        await setBaseUrl(dir, host.url);
        const r = await runExplore(dir, {
          replay: true,
          ...(deps.cli ? { cli: deps.cli } : {}),
          ...(deps.spawn ? { spawn: deps.spawn } : {}),
          ...(deps.env ? { env: deps.env } : {}),
        });
        if (r.exit !== 0) {
          records.push(toRecord(x, v, 'regress', t0, { exit: r.exit, valid: false, invalidReason: `replay exit ${r.exit}`, ...(r.report ? { report: r.report } : {}) }));
        } else {
          const bench = await readBenchOracle(x);
          records.push(toRecord(x, v, 'regress', t0, { exit: 0, ...(r.report ? { report: r.report } : {}), ...(bench ? { benchOracle: bench } : {}) }));
        }
      } catch (e) {
        records.push(toRecord(x, v, 'regress', t0, { exit: 2, valid: false, invalidReason: `attempt: ${oneLine(e)}` }));
      } finally {
        await host.stop().catch(() => undefined);
      }
    }
    return records;
  } finally {
    for (const d of dirs) await cleanWorkdir(d);
  }
}
