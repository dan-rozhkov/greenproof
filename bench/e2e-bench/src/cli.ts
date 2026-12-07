// e2e-bench CLI: smoke, run, suspect, judge, score. Usage: node bench/e2e-bench/src/cli.ts <command> [flags] (see README.md).
// Exit codes: 0 ok, 1 some attempts stayed invalid after retries, 2 bad arguments or Docker is not running.
import { spawn as nodeSpawn } from 'node:child_process';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { ModelClient } from '@greenproof/explore';
import { runHunt as realRunHunt, runRegress as realRunRegress, attemptKey, type AttemptDeps, type AttemptRecord } from './attempt.ts';
import type { SpawnFn, Variant } from './host.ts';
import { OverrideLine, createJudgeModel as realCreateJudgeModel, judgeAll as realJudgeAll, readJsonl } from './judge.ts';
import { appendRecord, doneKeys, readAllRecords, readRecords } from './ledger.ts';
import { renderSummary, score } from './score.ts';
import {
  extractCaseTest as realExtractCaseTest,
  fetchBench as realFetchBench,
  loadBenchCases as realLoadBenchCases,
  loadManifest,
  type BenchCase,
  type ManifestCase,
} from './source.ts';
import { main as smokeMain } from './smoke.ts';
import { runSuspect } from './suspect.ts';
import type { Level, Mode } from './workdir.ts';

const here = dirname(fileURLToPath(import.meta.url));

/** Everything the CLI touches outside its own process; tests replace it with fakes. */
export type CliDeps = {
  benchDir?: string;
  env?: NodeJS.ProcessEnv;
  spawn?: SpawnFn;
  out?: (line: string) => void;
  err?: (line: string) => void;
  fetchBench?: (dir: string) => Promise<string>;
  loadBenchCases?: (root: string) => Promise<BenchCase[]>;
  extractCaseTest?: (root: string, c: BenchCase) => string;
  runHunt?: typeof realRunHunt;
  runRegress?: typeof realRunRegress;
  createJudgeModel?: (env: NodeJS.ProcessEnv) => ModelClient;
  judgeAll?: typeof realJudgeAll;
  smoke?: (args: string[]) => Promise<void>;
  /** Clock for the progress lines. */
  now?: () => number;
};

const USAGE = `usage: cli.ts <command> [flags]
  smoke   [--ids a,b] [--variants clean,buggy] [--out file]
  run     --mode hunt|regress --level blind|hinted [--split dev|heldout] [--ids a,b] [--variants buggy,clean,decoy] [--repeats 3] [--retries 2]
  judge
  suspect [--split dev|heldout] [--ids a,b] [--repeats 3]   (code reader only, buggy release, judged at once)
  score   --mode hunt|regress --level blind|hinted [--split dev|heldout] [--model name]`;

class UsageError extends Error {}

const VARIANTS: readonly Variant[] = ['buggy', 'clean', 'decoy'];

function oneOf<T extends string>(flag: string, value: string | undefined, allowed: readonly T[], required: boolean): T | undefined {
  if (value === undefined) {
    if (required) throw new UsageError(`--${flag} is required (${allowed.join('|')})`);
    return undefined;
  }
  if (!(allowed as readonly string[]).includes(value)) throw new UsageError(`unknown --${flag} "${value}": expected ${allowed.join('|')}`);
  return value as T;
}

function posInt(flag: string, value: string | undefined, dflt: number, min: number): number {
  if (value === undefined) return dflt;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min) throw new UsageError(`--${flag} must be an integer >= ${min}, got "${value}"`);
  return n;
}

/** Comma list without blanks and duplicates. */
const list = (v: string | undefined): string[] | undefined => {
  const xs = v?.split(',').map((s) => s.trim()).filter(Boolean);
  return xs ? [...new Set(xs)] : undefined;
};

const checkIds = (ids: string[] | undefined, manifest: ManifestCase[]): void => {
  const unknown = (ids ?? []).filter((i) => !manifest.some((m) => m.id === i));
  if (unknown.length > 0) throw new UsageError(`unknown case id(s): ${unknown.join(', ')}`);
};

/** `docker info` exits 0 only when the daemon answers. */
function dockerRunning(spawn: SpawnFn, cwd: string): Promise<boolean> {
  return new Promise((done) => {
    let p: ReturnType<SpawnFn>;
    try {
      p = spawn('docker', ['info'], { cwd });
    } catch {
      done(false);
      return;
    }
    p.stdout?.on('data', () => undefined);
    p.stderr?.on('data', () => undefined);
    p.on('error', () => done(false));
    p.on('close', (code) => done(code === 0));
  });
}

const defaultSpawn: SpawnFn = (cmd, args, opts) =>
  nodeSpawn(cmd, args, { cwd: opts.cwd, ...(opts.env ? { env: opts.env } : {}), stdio: ['ignore', 'pipe', 'pipe'] });

const fmtDuration = (ms: number): string => {
  const s = Math.round(ms / 1000);
  return s >= 60 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s` : `${s}s`;
};

export async function main(argv: string[], deps: CliDeps = {}): Promise<number> {
  const out = deps.out ?? ((l: string) => console.log(l));
  const err = deps.err ?? ((l: string) => console.error(l));
  const env = deps.env ?? process.env;
  const benchDir = deps.benchDir ?? resolve(here, '..');
  const spawn = deps.spawn ?? defaultSpawn;
  const [command, ...rest] = argv;
  const resultsDir = join(benchDir, 'results');
  const attemptsPath = join(resultsDir, 'attempts.jsonl');
  const judgementsPath = join(resultsDir, 'judgements.jsonl');
  const overridesPath = join(resultsDir, 'overrides.jsonl');
  const fetchRoot = (): Promise<string> =>
    deps.fetchBench ? deps.fetchBench(join(benchDir, '.cache/e2e-bench')) : realFetchBench(join(benchDir, '.cache/e2e-bench'));

  try {
    switch (command) {
      case 'smoke': {
        const { values } = parseArgs({ args: rest, options: { ids: { type: 'string' }, variants: { type: 'string' }, out: { type: 'string' } }, strict: true });
        for (const v of list(values.variants) ?? []) oneOf('variants', v, VARIANTS, true);
        checkIds(list(values.ids), loadManifest(join(benchDir, 'cases.yml')));
        if (!(await dockerRunning(spawn, benchDir))) throw new UsageError('Docker is not running (`docker info` failed)');
        await (deps.smoke ?? smokeMain)(rest);
        return 0;
      }
      case 'run': {
        const { values } = parseArgs({
          args: rest,
          options: {
            mode: { type: 'string' },
            level: { type: 'string' },
            split: { type: 'string' },
            ids: { type: 'string' },
            variants: { type: 'string' },
            repeats: { type: 'string' },
            retries: { type: 'string' },
          },
          strict: true,
        });
        const mode = oneOf<Mode>('mode', values.mode, ['hunt', 'regress'], true)!;
        const level = oneOf<Level>('level', values.level, ['blind', 'hinted'], true)!;
        const split = oneOf('split', values.split, ['dev', 'heldout'] as const, false);
        const variants = (list(values.variants) ?? [...VARIANTS]).map((v) => oneOf('variants', v, VARIANTS, true)!);
        const repeats = posInt('repeats', values.repeats, 3, 1);
        const retries = posInt('retries', values.retries, 2, 0);
        const ids = list(values.ids);
        const manifest = loadManifest(join(benchDir, 'cases.yml'));
        checkIds(ids, manifest);
        if (!(await dockerRunning(spawn, benchDir))) throw new UsageError('Docker is not running (`docker info` failed)');
        const model = env.GREENPROOF_LLM_MODEL ?? 'unknown';
        const root = await fetchRoot();
        // Unbootable cases are skipped: the final report says "N of 23".
        const cases = manifest.filter((m) => m.status !== 'unbootable' && (!split || m.split === split) && (!ids || ids.includes(m.id)));

        // Hints for every selected case up front: a missing bench case must not surface hours into the run.
        const hints = new Map<string, string>();
        if (level === 'hinted') {
          const benchCases = await (deps.loadBenchCases ?? realLoadBenchCases)(root);
          const missing = cases.filter((c) => !benchCases.some((b) => b.id === c.id)).map((c) => c.id);
          if (missing.length > 0) throw new UsageError(`no e2e-bench case for ${missing.join(', ')}: cannot build hints (use --level blind or fix cases.yml)`);
          for (const c of cases) hints.set(c.id, (deps.extractCaseTest ?? realExtractCaseTest)(root, benchCases.find((b) => b.id === c.id)!));
        }

        // Resume (Review Focus 3): keys with a valid record are not run again.
        const done0 = doneKeys(attemptsPath);
        type Unit = { c: ManifestCase; variant?: Variant; repeat: number };
        const keysOf = (u: Unit): string[] =>
          (u.variant ? [u.variant] : [...VARIANTS]).map((v) => attemptKey(u.c.id, v, level, u.variant ? 'hunt' : 'regress', model, u.repeat));
        const units: Unit[] = [];
        for (let repeat = 1; repeat <= repeats; repeat++) {
          for (const c of cases) {
            if (mode === 'hunt') for (const variant of variants) units.push({ c, variant, repeat });
            else units.push({ c, repeat });
          }
        }
        const todo = units.filter((u) => !keysOf(u).every((k) => done0.has(k)));
        out(`# ${mode}/${level} model=${model}: ${todo.length} to run, ${units.length - todo.length} already done, ${manifest.length - cases.length} cases skipped (filter or unbootable)`);

        const now = deps.now ?? Date.now;
        const hunt = deps.runHunt ?? realRunHunt;
        const regress = deps.runRegress ?? realRunRegress;
        let failed = 0;
        let n = 0;
        // Strictly one attempt at a time: the bench host owns fixed ports.
        for (const u of todo) {
          n++;
          const h = hints.get(u.c.id);
          const attemptDeps: AttemptDeps = {
            workRoot: join(resultsDir, 'work'),
            model,
            env,
            ...(deps.spawn ? { spawn: deps.spawn } : {}),
            ...(h !== undefined ? { hints: h } : {}),
          };
          let recs: AttemptRecord[] = [];
          let cost = 0;
          let ok = false;
          const t0 = now();
          for (let attempt = 0; attempt <= retries && !ok; attempt++) {
            recs = mode === 'hunt' ? [await hunt(root, u.c, u.variant!, level, u.repeat, attemptDeps)] : await regress(root, u.c, level, u.repeat, attemptDeps);
            for (const r of recs) appendRecord(attemptsPath, r); // written as soon as the attempt is done
            cost += recs.reduce((a, r) => a + r.spentUsd, 0);
            // Status comes from the merged ledger: a regress unit is done only when one call produced all three valid records.
            const done = doneKeys(attemptsPath);
            ok = keysOf(u).every((k) => done.has(k));
            if (!ok) {
              const why = recs.filter((r) => !r.valid).map((r) => r.invalidReason ?? 'unknown').join('; ') || 'incomplete unit';
              out(`  invalid: ${why}${attempt < retries ? ' (retrying)' : ''}`);
            }
          }
          if (!ok) failed++;
          const found = recs.map((r) => `${r.variant}:${r.findings.length}`).join(' ');
          out(`[${n}/${todo.length}] ${u.c.id} ${u.variant ?? 'regress'} #${u.repeat} ${ok ? 'ok' : 'INVALID'} findings ${found} ${fmtDuration(now() - t0)} $${cost.toFixed(2)}`);
        }
        return failed > 0 ? 1 : 0;
      }
      case 'suspect': {
        const { values } = parseArgs({ args: rest, options: { split: { type: 'string' }, ids: { type: 'string' }, repeats: { type: 'string' } }, strict: true });
        const split = oneOf('split', values.split, ['dev', 'heldout'] as const, false);
        const repeats = posInt('repeats', values.repeats, 3, 1);
        const ids = list(values.ids);
        const manifest = loadManifest(join(benchDir, 'cases.yml'));
        checkIds(ids, manifest);
        const cases = manifest.filter((m) => (!split || m.split === split) && (!ids || ids.includes(m.id)));
        const judge = (deps.createJudgeModel ?? ((e) => realCreateJudgeModel(e)))(env);
        const bench = await (deps.loadBenchCases ?? realLoadBenchCases)(await fetchRoot());
        await runSuspect({ cases, bench, repeats, cacheDir: join(benchDir, '.cache'), journal: join(resultsDir, 'suspects.jsonl'), judge, model: env.GREENPROOF_CODE_MODEL || env.GREENPROOF_LLM_MODEL || 'unknown', out });
        return 0;
      }
      case 'judge': {
        parseArgs({ args: rest, options: {}, strict: true });
        const records = readAllRecords(attemptsPath);
        const model = (deps.createJudgeModel ?? ((e) => realCreateJudgeModel(e)))(env);
        const root = await fetchRoot();
        const cases = await (deps.loadBenchCases ?? realLoadBenchCases)(root);
        const { judgements, spentUsd } = await (deps.judgeAll ?? realJudgeAll)(records, cases, model, judgementsPath, overridesPath);
        const bad = judgements.filter((j) => j.match === 'error').length;
        out(`judged ${judgements.length} findings (${bad} errors: re-run judge), judge spend $${spentUsd.toFixed(2)}`);
        return 0;
      }
      case 'score': {
        const { values } = parseArgs({
          args: rest,
          options: { mode: { type: 'string' }, level: { type: 'string' }, split: { type: 'string' }, model: { type: 'string' } },
          strict: true,
        });
        const mode = oneOf<Mode>('mode', values.mode, ['hunt', 'regress'], true)!;
        const level = oneOf<Level>('level', values.level, ['blind', 'hinted'], true)!;
        const split = oneOf('split', values.split, ['dev', 'heldout'] as const, false);
        const model = values.model ?? env.GREENPROOF_LLM_MODEL;
        if (!model) throw new UsageError('--model is required when GREENPROOF_LLM_MODEL is not set');
        const manifest = loadManifest(join(benchDir, 'cases.yml'));
        // Same validated readers as judge.ts; overrides are human verdicts and win either way.
        const judgements = [...readJsonl(judgementsPath), ...readJsonl(overridesPath, OverrideLine).map((j) => ({ ...j, source: 'human' as const }))];
        // Verdicts use the deduped ledger; cost uses every attempt ever made, superseded and invalid included.
        const summary = renderSummary(
          score(readRecords(attemptsPath), judgements, manifest, { level, mode, model, ...(split ? { split } : {}) }, readAllRecords(attemptsPath)),
        );
        const file = join(resultsDir, `summary-${level}-${mode}-${split ?? 'all'}-${model.replace(/[^A-Za-z0-9._-]+/g, '_')}.md`);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, `${summary}\n`);
        out(summary);
        return 0;
      }
      default:
        throw new UsageError(command ? `unknown command "${command}"` : 'no command given');
    }
  } catch (e) {
    if (e instanceof UsageError || (e as { code?: string } | null)?.code?.startsWith('ERR_PARSE_ARGS')) {
      err(`${(e as Error).message}\n${USAGE}`);
      return 2;
    }
    err(`error: ${(e as Error)?.message ?? String(e)}`);
    return 1;
  }
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]))) process.exitCode = await main(process.argv.slice(2));
