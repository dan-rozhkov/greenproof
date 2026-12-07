import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { LanguageModel } from 'ai';
import { proxyAppOptions, type GreenproofConfig } from '@greenproof/engine';
import { newScreens, proposeGoals, proposeStories, writeOracle, type Screen } from './agent.js';
import { baselineStories } from './baseline.js';
import { AREA_NAME_RE, type ExploreConfig } from './config.js';
import { collectContext, type AreaContext } from './context.js';
import {
  confirmByRepeat,
  findingKey,
  findingsPath,
  loadFindings,
  mergeFindings,
  saveFindings,
  visibleFindings,
  type Finding,
  type FindingsFile,
} from './findings.js';
import { activeLaws, isRelation, lawsPath, loadLaws, mergeDraft, saveLaws, type Law, type RelationInput } from './laws.js';
import { ModelAuthError, ModelBudgetError, ModelConfigError, type ModelClient } from './model.js';
import type { NetEntry, Observation, Step } from './observe.js';
import { ORACLE_STEP_FORMAT, OracleError, checkStory, compileOracle, oraclePath, type CompiledOracle, type Violation } from './oracle.js';
import { OracleReportSchema, stepSchema, type OracleReport, type ReportFinding } from './oracle-report.js';
import { playStory, type PlayOptions, type PlayResult, type Story } from './player.js';
import type { recordGoal } from './recorder.js';
import { relationViolations, withRelations } from './relation-check.js';
import { MAX_PROBES_PER_RUN, MAX_RELATIONS, probeSeqSeed, probeStories, saveIndex } from './relation.js';
import { awaitWithin, codeExcludes, type CodeReading } from './code-run.js';
import type { CodeOutcome } from './code-reader.js';
import { CODE_DEFAULTS } from './config.js';
import { draftRelations, inputKeys, type PlayedRec } from './relations-draft.js';
import { FINAL_SELF_CHECK_BUDGET_MS, selfCheck, type BlindReason, type SelfCheckRow } from './selfcheck.js';
import { checkSuite, type CheckSuiteOptions, type SuiteVerdict } from './suitecheck.js';
import { walkArea, type WalkResult } from './walk.js';

export interface ExploreRunOptions {
  dir: string;
  area: string;
  areaCfg: ExploreConfig['areas'][string];
  cfg: ExploreConfig;
  config: GreenproofConfig;
  baseUrl: string;
  laws: Law[];
  model?: ModelClient;
  secrets: string[];
  signal?: AbortSignal;
  egressProxy?: string;
  /** Уже сделанный обход и контекст (CLI делает их до законов): иначе строятся здесь. */
  walk?: WalkResult;
  context?: AreaContext;
  /** Каталог для временных файлов движка (по умолчанию создаётся и удаляется). */
  workDir?: string;
  /** Report output directory (`--out`); spec search skips it when it lies inside the repository. */
  outDir?: string;
  proxyPort?: number;
  /** Секунды на шаг проигрывателя (по умолчанию 60). */
  stepTimeoutMs?: number;
  /** Модель браузерного агента для `explore.stories: agent` (тесты); иначе строится из `explore.model` на общем бюджете. */
  agentModel?: LanguageModel;
  onProgress?: (line: string) => void;
  /** Проигрыватель историй; по умолчанию браузерный `playStory`. Тесты оркестрации подменяют его записью, чтобы не поднимать браузер. */
  play?: (o: PlayOptions) => Promise<PlayResult>;
  /** Проверка набора по находке; по умолчанию `checkSuite` (запускает набор клиента). Подменяется в тестах. */
  suite?: (o: CheckSuiteOptions) => Promise<SuiteVerdict>;
  /** The code reader, started by the CLI before the walk (`startCodeReading`). `runExplore` never starts one itself. */
  code?: CodeReading;
}

/** Целей в одном раунде не больше этого (и не больше остатка budget.stories). */
export const MAX_GOALS_PER_ROUND = 4;

export class ReplayError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReplayError';
  }
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const idNum = (id: string): number => Number(id.replace(/\D/g, '')) || 0;

// ---- корпус историй --------------------------------------------------------

export function storiesDir(dir: string, area: string): string {
  if (!AREA_NAME_RE.test(area)) throw new Error(`Недопустимое имя области "${area}": латиница, цифры, _ и -`);
  return join(dir, 'greenproof', 'stories', area);
}

function validStory(x: unknown, file: string): Story {
  const s = x as Story;
  if (!s || typeof s.id !== 'string' || !AREA_NAME_RE.test(s.id) || !Array.isArray(s.laws) || !Array.isArray(s.steps) || !s.steps.every((st) => stepSchema.safeParse(st).success)) {
    throw new Error(`Некорректная история ${file}`);
  }
  return s;
}

export async function loadStories(dir: string, area: string): Promise<Story[]> {
  const d = storiesDir(dir, area);
  let names: string[];
  try {
    names = (await readdir(d)).filter((n) => n.endsWith('.json'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  const out: Story[] = [];
  for (const n of names) {
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(join(d, n), 'utf8'));
    } catch (e) {
      throw new Error(`Некорректная история ${join(d, n)}: ${(e as Error).message}`);
    }
    out.push(validStory(raw, join(d, n)));
  }
  return out.sort((a, b) => idNum(a.id) - idNum(b.id) || cmp(a.id, b.id));
}

export async function saveStory(dir: string, area: string, story: Story): Promise<void> {
  const file = join(storiesDir(dir, area), `${story.id}.json`);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(story, null, 2)}\n`);
}

/** Историй не больше `limit`: сначала с находками, затем те, что покрывают больше ещё не покрытых законов. */
export function selectStories(stories: Story[], limit: number): Story[] {
  if (stories.length <= limit) return stories;
  const chosen: Story[] = stories.filter((s) => s.finding !== undefined).slice(0, limit);
  const covered = new Set(chosen.flatMap((s) => s.laws));
  const rest = stories.filter((s) => !chosen.includes(s));
  while (chosen.length < limit && rest.length > 0) {
    let best = 0;
    let bestGain = -1;
    rest.forEach((s, i) => {
      const gain = s.laws.filter((l) => !covered.has(l)).length;
      if (gain > bestGain) {
        best = i;
        bestGain = gain;
      }
    });
    const [s] = rest.splice(best, 1);
    chosen.push(s!);
    s!.laws.forEach((l) => covered.add(l));
  }
  return chosen.sort((a, b) => idNum(a.id) - idNum(b.id));
}

async function replaceCorpus(dir: string, area: string, keep: Story[]): Promise<void> {
  const existing = await loadStories(dir, area);
  const keepIds = new Set(keep.map((s) => s.id));
  for (const s of existing) if (!keepIds.has(s.id)) await rm(join(storiesDir(dir, area), `${s.id}.json`), { force: true });
  for (const s of keep) await saveStory(dir, area, s);
}

// ---- общее -----------------------------------------------------------------

/** Обход как запись для оракула: по странице на шаг `goto`, `net` — все собранные ответы. */
export function walkObservations(walk: WalkResult): { steps: Step[]; observations: Observation[] } {
  const net: NetEntry[] = walk.responses.map((r) => ({ method: r.method, path: r.path, status: r.status, ...(r.json !== undefined ? { json: r.json } : {}) }));
  return {
    steps: walk.pages.map((p) => ({ kind: 'goto', path: p.path })),
    observations: walk.pages.map((p) => ({ path: p.path, aria: p.aria, net })),
  };
}

interface Ctx extends ExploreRunOptions {
  workDir: string;
  startedMs: number;
  oracle: CompiledOracle;
  /** Законы, по находкам которых идёт сверка: принятые, кроме слепых по построению; окончательно зрячие определяются позже. */
  sighted: Set<string>;
  degraded: Set<OracleReport['degraded'][number]>;
  partial: boolean;
}

const playOpts = (c: Ctx, story: Story) => ({
  story,
  baseUrl: c.baseUrl,
  entry: c.areaCfg.entry,
  ...(c.cfg.login ? { login: c.cfg.login } : {}),
  ...(c.cfg.reset ? { reset: c.cfg.reset } : {}),
  forbid: c.cfg.forbid,
  secrets: c.secrets,
  env: c.config.env,
  insecureTls: c.config.app.insecure_tls,
  ...(c.config.run.inherit_env ? { inheritEnv: true } : {}),
  appOrigins: c.config.app.origins,
  timeoutMs: c.stepTimeoutMs ?? 60_000,
  dir: c.dir,
  ...(c.egressProxy ? { egressProxy: c.egressProxy } : {}),
  ...(c.proxyPort !== undefined ? { proxyPort: c.proxyPort } : {}),
});

interface Played {
  play: PlayResult;
  violations: (Violation & { step: number })[];
  /** Исполненная часть истории: на ней же гоняется самопроверка. */
  recorded: { steps: Step[]; observations: Observation[] };
  error?: string;
}

/** Проигрывает историю и сверяет с оракулом; шаги после первого неисполненного оракулу не показываются (модель не знает, что они не прошли). */
async function playAndCheck(c: Ctx, story: Story): Promise<Played> {
  if (c.signal?.aborted) throw new Error('aborted');
  const play = await (c.play ?? playStory)(playOpts(c, story));
  const cut = play.skipped.length > 0 ? Math.min(...play.skipped.map((s) => s.index)) : story.steps.length;
  const res = checkStory(c.oracle, story.steps.slice(0, cut), play.observations.slice(0, cut));
  return {
    play,
    recorded: { steps: story.steps.slice(0, cut), observations: play.observations.slice(0, cut) },
    violations: res.violations.filter((v) => c.sighted.has(v.law)),
    ...(res.error !== undefined ? { error: res.error } : {}),
  };
}

const toFinding = (story: Story, v: Violation & { step: number }, provisional = false): Finding => ({
  id: 'F0',
  law: v.law,
  story: story.id,
  step: v.step,
  expected: v.expected,
  actual: v.actual,
  facts: v.facts,
  evidence: v.evidence,
  status: 'new',
  ...(provisional ? { provisional: true as const } : {}),
});

function modelSection(c: ExploreRunOptions): OracleReport['model'] {
  const m = c.model;
  return {
    id: c.cfg.model.id ?? '',
    spentUsd: m?.spentUsd ?? 0,
    budgetUsd: c.cfg.budget.model_usd,
    called: !!m && (m.spentTokens ?? 0) > 0,
    costKnown: m?.costKnown ?? false,
    spentTokens: m?.spentTokens ?? 0,
    budgetTokens: c.cfg.budget.model_tokens,
    warnings: [...(m?.warnings ?? [])],
  };
}

async function withWorkDir<T>(o: ExploreRunOptions, fn: (workDir: string) => Promise<T>): Promise<T> {
  if (o.workDir) return fn(o.workDir);
  const wd = await mkdtemp(join(tmpdir(), 'greenproof-oracle-'));
  try {
    return await fn(wd);
  } finally {
    await rm(wd, { recursive: true, force: true });
  }
}

async function ensureWalk(o: ExploreRunOptions): Promise<WalkResult> {
  return (
    o.walk ??
    walkArea({
      dir: o.dir,
      baseUrl: o.baseUrl,
      entry: o.areaCfg.entry,
      ...(o.cfg.login ? { login: o.cfg.login } : {}),
      forbid: o.cfg.forbid,
      secrets: o.secrets,
      env: o.config.env,
      insecureTls: o.config.app.insecure_tls,
      ...(o.config.run.inherit_env ? { inheritEnv: true } : {}),
      app: proxyAppOptions(o.config.app.origins),
      timeoutMs: o.stepTimeoutMs ?? 60_000,
      ...(o.egressProxy ? { egressProxy: o.egressProxy } : {}),
    })
  );
}

const acceptedLaws = (laws: Law[]): Law[] => laws.filter((l) => l.status === 'accepted');

/** Модуль не установлен (необязательная зависимость `@sideform/browser-agent` или её зависимости). */
const isMissingModule = (e: unknown): boolean => (e as { code?: string })?.code === 'ERR_MODULE_NOT_FOUND';

/**
 * Запись агентом: модель и `recordGoal`. Модули агента (`@sideform/browser-agent`, `ai`) грузятся здесь динамически,
 * только для `explore.stories: agent`: `run`, `check` и `explore --replay` их не загружают.
 * Модель внедрённая, иначе на провайдере области с общим бюджетом. В режиме кассет (`GREENPROOF_MODEL_MODE=replay`)
 * без внедрённой модели, без настроенного провайдера или без установленного агента записи нет: истории пишет модель области.
 */
async function agentFor(o: ExploreRunOptions, client: ModelClient): Promise<{ model: LanguageModel; record: typeof recordGoal } | undefined> {
  if (!o.agentModel && process.env.GREENPROOF_MODEL_MODE === 'replay') return undefined;
  try {
    const { recordGoal: record } = await import('./recorder.js');
    if (o.agentModel) return { model: o.agentModel, record };
    const { createAgentModel } = await import('./agent-model.js');
    return { model: createAgentModel({ model: o.cfg.model, client, secrets: o.secrets }), record };
  } catch (e) {
    if (e instanceof ModelConfigError || isMissingModule(e)) return undefined;
    throw e;
  }
}

/**
 * Самопроверка на записи обхода и на исполненных частях историй: закон зрячий, если оракул заметил согласованную порчу хотя бы на одной записи.
 * Зрячим может стать только закон из `eligible` (тех, чьи находки собирались при проигрывании): иначе отчёт назвал бы закон зрячим,
 * хотя его нарушения были отброшены. Общий срок — `budgetMs`; не успели — `exhausted`, оставшиеся законы остаются слепыми.
 */
export function finalSelfCheck(
  oracle: CompiledOracle,
  laws: Law[],
  walkRows: SelfCheckRow[],
  recordings: { steps: Step[]; observations: Observation[] }[],
  eligible: Set<string>,
  budgetMs: number = FINAL_SELF_CHECK_BUDGET_MS,
): { rows: SelfCheckRow[]; exhausted: boolean } {
  const rows = new Map(walkRows.map((r) => [r.lawId, r]));
  const deadline = Date.now() + budgetMs;
  let exhausted = false;
  for (const rec of recordings) {
    if (rec.observations.length === 0) continue;
    const pending = laws.filter((l) => eligible.has(l.id) && !rows.get(l.id)?.sighted);
    if (pending.length === 0) break;
    if (Date.now() >= deadline) { exhausted = true; break; }
    for (const r of selfCheck(oracle, pending, rec, { deadline })) {
      const cur = rows.get(r.lawId);
      if (r.sighted) rows.set(r.lawId, r);
      // a relation blind on the walk for lack of its input, whose input a story had: the story's reason is the telling one
      else if (cur?.reason === 'no-input-story' && r.reason !== 'no-input-story') rows.set(r.lawId, r);
    }
  }
  if (Date.now() >= deadline && laws.some((l) => eligible.has(l.id) && !rows.get(l.id)?.sighted)) exhausted = true;
  return { rows: laws.map((l) => rows.get(l.id)!), exhausted };
}

/** Blind reasons by how much they tell: a check that ran on the law's input beats "no input story". */
const BLIND_RANK: Record<BlindReason, number> = { 'no-input-story': 0, 'oracle-error': 1, 'no-consistent-detected': 2, 'no-observes': 3 };
const betterBlind = (a: BlindReason | undefined, b: BlindReason | undefined): BlindReason | undefined =>
  a === undefined ? b : b === undefined ? a : BLIND_RANK[b] > BLIND_RANK[a] ? b : a;

/**
 * Self-check of relation laws on played recordings: a relation is sighted when the oracle notices its input corruption on
 * at least one recording. An unsighted relation carries the most telling reason seen: `no-consistent-detected` once any
 * recording had its input, `no-input-story` only when none had. Shared deadline `budgetMs` as in finalSelfCheck: relations
 * left unchecked when it passes are blind with `oracle-error` (unless a recording already gave a better reason).
 */
export function relationSelfCheck(
  oracle: CompiledOracle,
  relations: Law[],
  recordings: { steps: Step[]; observations: Observation[] }[],
  budgetMs: number = FINAL_SELF_CHECK_BUDGET_MS,
): { rows: Map<string, SelfCheckRow>; exhausted: boolean } {
  const rows = new Map<string, SelfCheckRow>(relations.map((l) => [l.id, { lawId: l.id, sighted: false, reason: 'no-input-story' }]));
  const deadline = Date.now() + budgetMs;
  let exhausted = false;
  for (const rec of recordings) {
    if (rec.observations.length === 0) continue;
    const pending = relations.filter((l) => !rows.get(l.id)!.sighted);
    if (pending.length === 0) break;
    if (Date.now() >= deadline) { exhausted = true; break; }
    for (const r of selfCheck(oracle, pending, rec, { deadline })) {
      const cur = rows.get(r.lawId)!;
      rows.set(r.lawId, r.sighted ? r : { lawId: r.lawId, sighted: false, reason: betterBlind(cur.reason, r.reason)! });
    }
  }
  if (exhausted) {
    for (const [id, r] of rows) if (!r.sighted && r.reason === 'no-input-story') rows.set(id, { lawId: id, sighted: false, reason: 'oracle-error' });
  }
  return { rows, exhausted };
}

const SELF_CHECK_EXHAUSTED = `Предупреждение: самопроверка по историям не уложилась в ${FINAL_SELF_CHECK_BUDGET_MS / 1000} с; непроверенные законы остались слепыми`;

function blindFrom(rows: SelfCheckRow[]): { lawId: string; reason: string }[] {
  return rows.filter((r) => !r.sighted).map((r) => ({ lawId: r.lawId, reason: r.reason ?? 'no-consistent-detected' }));
}

/** Повтор находки с чистого стенда: история проигрывается заново (с reset), нужно то же нарушение. */
async function confirm(c: Ctx, story: Story, f: Finding): Promise<boolean> {
  const v = { law: f.law, expected: f.expected, actual: f.actual, facts: f.facts, evidence: f.evidence };
  return confirmByRepeat(async () => (await playAndCheck(c, story)).violations, v, 2);
}

async function suiteFor(c: Ctx, f: Finding, i: number): Promise<SuiteVerdict> {
  const area = c.area;
  try {
    return await (c.suite ?? checkSuite)({
      dir: c.dir,
      config: c.config,
      area,
      finding: f,
      workDir: join(c.workDir, `suite-${i}`),
      ...(c.signal ? { signal: c.signal } : {}),
      ...(c.proxyPort !== undefined ? { proxyPort: c.proxyPort } : {}),
      ...(c.egressProxy ? { egressProxy: c.egressProxy } : {}),
    });
  } catch (e) {
    if (c.signal?.aborted) throw e;
    return { kind: 'unverifiable', reason: 'sensitivity-unavailable' };
  }
}

interface Candidate { story: Story; finding: Finding }

/** Result of a relations call settled into a value: a background call must never reject unobserved. */
type RelOutcome = { ok: true; result: Awaited<ReturnType<typeof draftRelations>>; truncated: boolean } | { ok: false; error: unknown };

/** Result of the oracle refresh settled into a value: the background call must never reject unobserved. */
type RefreshOutcome = { ok: true; res: Awaited<ReturnType<typeof writeOracle>> } | { ok: false; error: unknown };

/** Находки, которые нельзя показывать: ложные тревоги человека. */
const hidden = (file: FindingsFile | null, f: Finding): boolean =>
  !!file?.findings.some((x) => x.status === 'false_alarm' && findingKey(x) === findingKey(f));

const sortFindings = (a: { law: string; id: string }, b: { law: string; id: string }): number => idNum(a.law) - idNum(b.law) || idNum(a.id) - idNum(b.id) || cmp(a.id, b.id);

// ---- отпечаток оракула -----------------------------------------------------

const FINGERPRINT_PREFIX = '// greenproof-fingerprint: ';
const SCREENS_PREFIX = '// greenproof-screens: ';
/** Marker of older oracle files (relations were once sent to the model): still stripped on read, never written. */
const RELATIONS_PREFIX = '// greenproof-relations: ';

/** Хеш экранов, по которым оракул обновлён: отсортированные aria, склеенные переводом строки. */
export function screensHash(screens: { aria: string }[]): string {
  return createHash('sha256').update(screens.map((x) => x.aria).sort(cmp).join('\n')).digest('hex');
}

/** Фатальны только ошибки доступа (ключ, права); ModelConfigError (400/422, длина контекста) — подкласс, но фатальной не считается. */
export const isFatalModelError = (e: unknown): boolean => e instanceof ModelAuthError && !(e instanceof ModelConfigError);
const firstLine = (e: unknown): string => String((e as Error)?.message ?? e).split('\n')[0]!.slice(0, 300);

/**
 * Fingerprint of the oracle's input: step format version, the fact laws the model oracle sees and false alarms with
 * reasons. Relation laws are checked by code and do not enter it: editing them never forces an oracle rewrite.
 */
export function oracleFingerprint(laws: Law[], falseAlarms: { law: string; expected: string; actual: string; reason?: string }[]): string {
  const data = {
    stepFormat: ORACLE_STEP_FORMAT,
    laws: laws
      .filter((l) => !isRelation(l))
      .map((l) => ({ id: l.id, status: l.status, kind: l.kind ?? 'fact', text: l.text, observes: l.observes, input: l.input ?? null, rule: l.rule ?? null, output: l.output ?? null, examples: l.examples ?? null }))
      .sort((a, b) => cmp(a.id, b.id)),
    falseAlarms: falseAlarms.map((f) => [f.law, f.expected, f.actual, f.reason ?? '']).sort((a, b) => cmp(JSON.stringify(a), JSON.stringify(b))),
  };
  return createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 16);
}

/** Oracle file → fingerprint from the first line, optional screens and relations markers, and the source without them (the model sees only the source). */
function splitFingerprint(file: string): { fingerprint?: string; screens?: string; source: string } {
  const nl = file.indexOf('\n');
  const first = nl < 0 ? file : file.slice(0, nl);
  if (!first.startsWith(FINGERPRINT_PREFIX)) return { source: file };
  const fingerprint = first.slice(FINGERPRINT_PREFIX.length).trim();
  let rest = nl < 0 ? '' : file.slice(nl + 1);
  const marks: { screens?: string } = {};
  for (;;) {
    const prefix = rest.startsWith(SCREENS_PREFIX) ? SCREENS_PREFIX : rest.startsWith(RELATIONS_PREFIX) ? RELATIONS_PREFIX : undefined;
    if (!prefix) break;
    const n2 = rest.indexOf('\n');
    const value = rest.slice(prefix.length, n2 < 0 ? undefined : n2).trim();
    if (value && prefix === SCREENS_PREFIX) marks.screens = value;
    rest = n2 < 0 ? '' : rest.slice(n2 + 1);
  }
  return { fingerprint, ...marks, source: rest };
}

/** The recording has a fill/select followed by a save (a POST/PUT/PATCH below 400): material for relation laws. */
function hasInputSave(rec: { steps: Step[]; observations: Observation[] }): boolean {
  const first = rec.steps.findIndex((s) => s.kind === 'fill' || s.kind === 'select');
  return first >= 0 && saveIndex(rec.steps, rec.observations, first) !== undefined;
}

/** Keeps findings of rejected laws in the file (human data, stable ids) but clears `provisional` once the law is accepted. */
function clearAccepted(findings: Finding[], laws: Law[]): Finding[] {
  const shown = new Map(visibleFindings(findings, laws).map((f) => [f.id, f]));
  return findings.map((f) => shown.get(f.id) ?? f);
}

// ---- runExplore ------------------------------------------------------------

export async function runExplore(opts: ExploreRunOptions): Promise<OracleReport> {
  // the reader is background work of this run: it never outlives it
  const stop = (): void => opts.code?.abort();
  opts.signal?.addEventListener('abort', stop, { once: true });
  try {
    return await runExploreInner(opts);
  } finally {
    opts.signal?.removeEventListener('abort', stop);
    stop();
  }
}

async function runExploreInner(opts: ExploreRunOptions): Promise<OracleReport> {
  const model = opts.model;
  if (!model) throw new Error('runExplore требует модель: она пишет оракул и истории');
  const started = new Date();
  const progress = opts.onProgress ?? (() => undefined);
  return withWorkDir(opts, async (workDir) => {
    const o = { ...opts, workDir };
    // laws the oracle sees: accepted ones and draft relations (provisional: their findings are marked)
    let laws = activeLaws(o.laws);
    let allLaws = o.laws;
    const provisional = new Set(laws.filter((l) => l.status === 'draft').map((l) => l.id));
    const degraded = new Set<OracleReport['degraded'][number]>();
    let partial = false;
    if (!o.cfg.reset) degraded.add('no-reset');

    const walk = await ensureWalk(o);
    const context = o.context ?? (await collectContext({ dir: o.dir, area: o.area, areaCfg: o.areaCfg, walk, ...(o.cfg.login ? { login: o.cfg.login } : {}) }));
    context.repoRoot ??= resolve(o.dir, o.cfg.repo ?? '.');
    // greenproof's own output (laws, oracles, stories, findings, reports) is not the app's specification
    const excludes = codeExcludes({ dir: o.dir, ...(o.outDir ? { outDir: o.outDir } : {}), cfg: o.cfg });
    context.specExclude ??= excludes.exclude;
    if (excludes.stateFile) context.specStateFile ??= excludes.stateFile;
    if (context.truncated.length > 0) degraded.add('context-truncated');
    const recorded = walkObservations(walk);

    const findingsFile = findingsPath(o.dir, o.area);
    const existingFindings = await loadFindings(findingsFile, o.area);
    const oracleFile = oraclePath(o.dir, o.area);
    let currentSource: string | undefined;
    let currentFingerprint: string | undefined;
    let currentScreens: string | undefined;
    try {
      ({ source: currentSource, fingerprint: currentFingerprint, screens: currentScreens } = splitFingerprint(await readFile(oracleFile, 'utf8')));
    } catch {
      currentSource = undefined;
    }
    const falseAlarms = (existingFindings?.findings ?? [])
      .filter((f) => f.status === 'false_alarm')
      .map((f) => ({ law: f.law, expected: f.expected, actual: f.actual, ...(f.reason ? { reason: f.reason } : {}) }));

    const fingerprint = oracleFingerprint(laws, falseAlarms);

    const base = (): Pick<OracleReport, 'schemaVersion' | 'kind' | 'area' | 'replay' | 'startedAt' | 'finishedAt' | 'durationMs' | 'laws' | 'context'> => {
      const finished = new Date();
      return {
        schemaVersion: 1,
        kind: 'oracle',
        area: o.area,
        replay: false,
        startedAt: started.toISOString(),
        finishedAt: finished.toISOString(),
        durationMs: finished.getTime() - started.getTime(),
        laws: allLaws,
        context: { truncated: context.truncated },
      };
    };
    const emptyStories = { total: 0, played: 0, notExecuted: [], oracleErrors: [] };

    // ---- code reader (background, started by the CLI): consulted by the relations call and by round 2
    const codeWaitMs = (o.cfg.code?.wait_seconds ?? CODE_DEFAULTS.wait_seconds) * 1000;
    let codeDeadline: number | undefined;
    let codeOutcome: CodeOutcome | undefined;
    let codeSeen = false;
    void o.code?.result.then((r) => {
      codeOutcome = r;
    });
    /** Reports the reader's outcome once: progress line and degraded flag. */
    const observeCode = (r: CodeOutcome): void => {
      if (codeSeen) return;
      codeSeen = true;
      codeOutcome = r;
      if (r.outcome === 'done' || r.outcome === 'cached') {
        const ev = r.evidence;
        progress(`Код: фактов ${ev?.facts.length ?? 0}, подозрений ${ev?.suspicions.length ?? 0} (${Math.round(r.seconds)} с, $${r.costUsd.toFixed(2)})${r.outcome === 'cached' ? ' из кэша' : ''}`);
      } else if (r.outcome === 'off' && r.error) {
        degraded.add('code-reading');
        progress(`Предупреждение: чтение исходников недоступно (${r.error})`);
      } else if (r.outcome === 'failed' || r.outcome === 'timeout' || r.outcome === 'budget' || r.outcome === 'no-answer') {
        degraded.add('code-reading');
        progress(`Предупреждение: чтение исходников не удалось (${r.outcome}${r.error ? `: ${r.error}` : ''})`);
      }
    };
    /** The reader's result, waiting at most until the common deadline (counted from the first call); undefined when it is not ready. */
    const awaitCode = async (): Promise<CodeOutcome | undefined> => {
      if (!o.code) return undefined;
      codeDeadline ??= Date.now() + codeWaitMs;
      const r = await awaitWithin(o.code.result, codeDeadline - Date.now(), o.signal);
      if (r === 'late') return undefined;
      observeCode(r);
      return r;
    };
    const codeSection = (): OracleReport['code'] => {
      if (!o.code) return undefined;
      const r = codeOutcome;
      if (r) observeCode(r);
      if (!r) return { outcome: 'late', seconds: 0, toolCalls: 0, blocked: 0, costUsd: 0, tokens: 0, facts: 0, suspicions: 0, dropped: 0 };
      return { outcome: r.outcome, seconds: r.seconds, toolCalls: r.toolCalls, blocked: r.blocked, costUsd: r.costUsd, tokens: r.tokens, facts: r.evidence?.facts.length ?? 0, suspicions: r.evidence?.suspicions.length ?? 0, dropped: r.dropped.length };
    };
    const finish = (extra: Partial<OracleReport> & Pick<OracleReport, 'oracle' | 'blindLaws'>): OracleReport => {
      const code = codeSection();
      return OracleReportSchema.parse({
        ...base(),
        model: modelSection(o),
        partial,
        stories: emptyStories,
        findings: [],
        fixedFindings: [],
        counts: { known: 0, fixed: 0, regressed: 0 },
        ...extra,
        degraded: [...degraded],
        ...(code ? { code } : {}),
      });
    };

    // 3. оракул
    progress('Оракул: модель области');
    let source = '';
    let built = false;
    let attempts = 0;
    let reused = false;
    let refreshed = false;
    try {
      // the oracle is rewritten only when its input changed: the active laws (see oracleFingerprint) or false alarms
      const upToDate = currentSource !== undefined && currentFingerprint === fingerprint;
      if (upToDate) {
        try {
          const probe = await compileOracle(currentSource!);
          if (checkStory(probe, recorded.steps, recorded.observations).error === undefined) {
            source = currentSource!;
            built = true;
            reused = true;
          }
        } catch {
          /* прежний оракул не годится — пишем заново */
        }
      }
      if (!built) {
        const res = await writeOracle(context, laws, recorded.observations, model, o.area, {
          ...(currentSource ? { current: currentSource } : {}),
          ...(falseAlarms.length ? { falseAlarms } : {}),
        });
        ({ source, attempts, built } = res);
      }
    } catch (e) {
      if (!(e instanceof ModelBudgetError)) throw e;
      partial = true;
      degraded.add('model-budget');
    }
    if (!built) {
      if (!partial) degraded.add('oracle-not-built');
      return finish({
        oracle: { built: false, attempts, reused, refreshed: false },
        blindLaws: laws.map((l) => ({ lawId: l.id, reason: 'oracle-error' })),
      });
    }
    const saveOracle = async (src: string, screensHex?: string): Promise<void> => {
      await mkdir(dirname(oracleFile), { recursive: true });
      const body = splitFingerprint(src).source;
      // the fingerprint of the fact laws the oracle was written for
      const head = `${FINGERPRINT_PREFIX}${oracleFingerprint(laws, falseAlarms)}\n${screensHex ? `${SCREENS_PREFIX}${screensHex}\n` : ''}`;
      await writeFile(oracleFile, `${head}${body.endsWith('\n') ? body : `${body}\n`}`);
    };
    if (!reused) await saveOracle(source);
    const oracle = withRelations(await compileOracle(source), laws);

    // 4. самопроверка
    let rows = selfCheck(oracle, laws, recorded);
    // законы, которые не удалось проверить на обходе по причине «нет согласованной порчи», ещё могут стать зрячими на историях
    const sightedOf = (r: SelfCheckRow[]): Set<string> => new Set(r.filter((x) => x.reason !== 'no-observes' && x.reason !== 'oracle-error').map((x) => x.lawId));
    let sighted = sightedOf(rows);
    progress(`Самопроверка на обходе: зрячих ${rows.filter((r) => r.sighted).length} из ${laws.length}`);
    const c: Ctx = { ...o, workDir, startedMs: Date.now(), oracle, sighted, degraded, partial };

    // расхождение на самом обходе: находка-кандидат, оракул не правится
    const candidates: Candidate[] = [];
    const seen = new Set<string>();
    let walkStory: Story = { id: 'walk', laws: [...sighted].sort(cmp), steps: recorded.steps };
    const addCandidate = (story: Story, v: Violation & { step: number }): void => {
      const f = toFinding(story, v, provisional.has(v.law));
      if (!seen.has(findingKey(f))) {
        seen.add(findingKey(f));
        candidates.push({ story, finding: f });
      }
    };
    const walkCheck = checkStory(oracle, recorded.steps, recorded.observations);
    for (const v of walkCheck.violations.filter((x) => sighted.has(x.law))) addCandidate(walkStory, v);

    // 5. истории
    const limit = o.cfg.budget.stories;
    let sightedLaws = laws.filter((l) => sighted.has(l.id));
    const corpus = await loadStories(o.dir, o.area);
    const sameSteps = (a: Story, b: Story): boolean => JSON.stringify(a.steps) === JSON.stringify(b.steps);
    let nextId = Math.max(0, ...corpus.map((s) => idNum(s.id))) + 1;
    const stories: Story[] = [];
    /** Предложенные истории → новые id продолжают корпус; совпадающие по шагам с корпусом или уже взятыми не дублируются. */
    const adopt = (proposed: Story[]): Story[] => {
      const out: Story[] = [];
      for (const s of proposed) {
        if (stories.some((x) => sameSteps(x, s))) continue;
        const dup = corpus.find((x) => sameSteps(x, s));
        const story = dup ? { ...dup, laws: [...new Set([...dup.laws, ...s.laws])].sort(cmp) } : { ...s, id: `S${nextId++}` };
        stories.push(story);
        out.push(story);
      }
      return out;
    };

    /**
     * Базовые истории без модели: после историй модели того же раунда, не больше max(4, 25% лимита) и не больше остатка бюджета.
     * Без `reset` не играются: они нажимают все кнопки подряд и меняют стенд, после чего повтор находок (в том числе обхода) уже не воспроизводится.
     */
    const adoptBaseline = (screens: Screen[] | undefined, room: number): Story[] => {
      const cap = Math.min(room, Math.max(4, Math.floor(limit * 0.25)));
      if (cap <= 0 || sighted.size === 0 || !o.cfg.reset) return [];
      const lawIds = [...sighted].sort(cmp);
      const drafts = baselineStories(walk, o.areaCfg.entry, screens, o.cfg.forbid, cap).map((d) => ({ id: '', laws: lawIds, ...d }));
      const adopted = adopt(drafts);
      if (adopted.length > 0) progress(`Базовые истории: ${adopted.length}`);
      return adopted;
    };

    // 6. проигрывание и сверка
    const played: { story: Story; res: Played }[] = [];
    const notExecuted: OracleReport['stories']['notExecuted'] = [];
    const oracleErrors: OracleReport['stories']['oracleErrors'] = [];
    /** false — бюджет браузера исчерпан, остаток историй не проигран. */
    const playAll = async (batch: Story[]): Promise<boolean> => {
      for (const story of batch) {
        if ((Date.now() - c.startedMs) / 60_000 >= o.cfg.budget.browser_minutes) {
          c.partial = true;
          c.degraded.add('browser-budget');
          return false;
        }
        progress(`История ${story.id}: ${story.steps.length} шагов`);
        const res = await playAndCheck(c, story);
        played.push({ story, res });
        if (res.play.skipped.length > 0) notExecuted.push({ id: story.id, skipped: res.play.skipped });
        if (res.error !== undefined) oracleErrors.push({ id: story.id, error: res.error });
        for (const v of res.violations) addCandidate(story, v);
      }
      return true;
    };

    const playedRecs = (): PlayedRec[] => played.map((p) => ({ story: p.story, recorded: p.res.recorded }));
    /** Relation self-check on the played recordings, cached per oracle (and per played count / relation set). */
    const relCache = new WeakMap<CompiledOracle, { key: string; rows: Map<string, SelfCheckRow> }>();
    const relationRowsOnPlayed = (oracle: CompiledOracle): Map<string, SelfCheckRow> => {
      const rels = laws.filter(isRelation);
      const key = `${played.length}|${rels.map((l) => l.id).join(',')}`;
      const hit = relCache.get(oracle);
      if (hit?.key === key) return hit.rows;
      const { rows: r, exhausted } = relationSelfCheck(oracle, rels, played.map((p) => p.res.recorded));
      if (exhausted) progress(SELF_CHECK_EXHAUSTED);
      relCache.set(oracle, { key, rows: r });
      return r;
    };

    /** Swaps in the refreshed oracle: self-check, candidates and oracle errors are recomputed on the recorded walk and stories (no replay). */
    const adoptOracle = (adopted: CompiledOracle): void => {
      const next = withRelations(adopted, laws);
      c.oracle = next;
      // facts: as on the walk; relations: sighted only when sighted on at least one played recording, otherwise blind with
      // the most telling reason of the walk and the played recordings (input seen but corruption missed: no-consistent-detected)
      const relRows = relationRowsOnPlayed(next);
      const relSighted = new Set([...relRows.values()].filter((r) => r.sighted).map((r) => r.lawId));
      rows = selfCheck(next, laws, recorded).map((r) => {
        const rel = relRows.get(r.lawId);
        if (!rel || r.sighted) return r;
        return rel.sighted ? rel : { lawId: r.lawId, sighted: false, reason: betterBlind(r.reason, rel.reason)! };
      });
      const relIds = new Set(laws.filter(isRelation).map((l) => l.id));
      sighted = new Set([...sightedOf(rows.filter((r) => !relIds.has(r.lawId))), ...relSighted]);
      c.sighted = sighted;
      walkStory = { id: 'walk', laws: [...sighted].sort(cmp), steps: recorded.steps };
      candidates.length = 0;
      seen.clear();
      oracleErrors.length = 0;
      for (const v of checkStory(next, recorded.steps, recorded.observations).violations.filter((x) => sighted.has(x.law))) addCandidate(walkStory, v);
      for (const { story, res } of played) {
        const r = checkStory(next, res.recorded.steps, res.recorded.observations);
        if (r.error !== undefined) oracleErrors.push({ id: story.id, error: r.error });
        for (const v of r.violations.filter((x) => sighted.has(x.law))) addCandidate(story, v);
      }
      progress(`Самопроверка после обновления оракула: зрячих ${rows.filter((r) => r.sighted).length} из ${laws.length}`);
    };

    /** Сбой повтора слабого ответа не фатален: остаются истории первого ответа; исчерпанный бюджет модели помечается. */
    const retryFailed = (round: 1 | 2) => (e: unknown): void => {
      if (e instanceof ModelBudgetError) {
        if (round === 1) c.partial = true;
        c.degraded.add('model-budget');
      }
      progress(`Предупреждение: повтор слабого ответа модели не удался (${firstLine(e)})`);
    };
    // истории пишет пошаговый агент (по целям модели области) или сама модель области шагами
    const agent = o.cfg.stories === 'agent' ? await agentFor(o, model) : undefined;
    const agentModel = agent?.model;
    if (o.cfg.stories === 'agent' && !agentModel) {
      c.degraded.add('agent-unavailable');
      progress('Предупреждение: модель агента недоступна, истории пишет модель области');
    }
    let goalNo = 0;
    /** Цели по очереди записывает агент; записанные истории идут через `adopt`. `budget` — бюджет модели кончился: следующие цели не записываются. */
    const recordGoals = async (goals: { goal: string; laws: string[] }[], onStory?: (story: Story) => Promise<void>): Promise<{ adopted: Story[]; budget: boolean }> => {
      const adopted: Story[] = [];
      for (const g of goals) {
        if (c.signal?.aborted) throw new Error('aborted');
        if ((Date.now() - c.startedMs) / 60_000 >= o.cfg.budget.browser_minutes) {
          c.partial = true;
          c.degraded.add('browser-budget');
          break;
        }
        const id = `G${++goalNo}`;
        progress(`Цель ${id}: ${g.goal}`);
        const r = await agent!.record(g.goal, {
          baseUrl: o.baseUrl,
          entry: o.areaCfg.entry,
          ...(o.cfg.login ? { login: o.cfg.login } : {}),
          ...(o.cfg.reset ? { reset: o.cfg.reset } : {}),
          forbid: o.cfg.forbid,
          secrets: o.secrets,
          agentModel: agentModel!,
          ...(c.signal ? { signal: c.signal } : {}),
          insecureTls: o.config.app.insecure_tls,
          dir: o.dir,
          env: o.config.env,
          ...(o.config.run.inherit_env ? { inheritEnv: true } : {}),
          ...(o.egressProxy ? { egressProxy: o.egressProxy } : {}),
          timeoutMs: o.stepTimeoutMs ?? 60_000,
        });
        if ('steps' in r) {
          const [story] = adopt([{ id: '', laws: [...g.laws].sort(cmp), steps: r.steps, ...(r.agent ? { agent: r.agent } : {}) }]);
          if (story) {
            adopted.push(story);
            progress(`История ${story.id}: записана (${r.steps.length} шагов)${r.cut ? `, обрыв: ${r.cut}` : ''}`);
            await onStory?.(story);
          } else {
            progress(`Цель ${id} не записана: такая история уже взята`);
          }
        } else {
          progress(`Цель ${id} не записана: ${r.dropped}`);
        }
        if (r.budget) return { adopted, budget: true };
      }
      return { adopted, budget: false };
    };

    let round1: Story[];
    /** false: the browser budget ran out while playing stories one by one. */
    let round1Ok = true;
    /** The relations call: started in the background during round 1, or at once after it. Settles, never rejects. */
    let relJob: { promise: Promise<RelOutcome>; keys: Set<string> } | undefined;
    const relationsAllowed = (): boolean => !c.signal?.aborted && !c.degraded.has('model-budget') && !model.exhausted();
    const startRelations = (): NonNullable<typeof relJob> => {
      progress('Отношения: модель предлагает');
      const recs = playedRecs();
      const truncatedBefore = context.truncated.length;
      const promise = (async () => {
        const r = await awaitCode();
        if (o.code && !r) progress('Код: не дождались, отношения по поиску спецификаций');
        // evidence without facts is no spec: the relations fall back to the spec search
        const evidence = r?.evidence && r.evidence.facts.length > 0 ? r.evidence : undefined;
        const index = evidence ? await o.code!.index : undefined;
        return draftRelations(context, allLaws, recs, model, o.area, o.secrets, evidence && index ? { evidence, index } : undefined);
      })().then(
        (result): RelOutcome => ({ ok: true, result, truncated: context.truncated.length > truncatedBefore }),
        (error: unknown): RelOutcome => ({ ok: false, error }),
      );
      return { promise, keys: inputKeys(recs) };
    };
    if (agentModel) {
      let goals: { goal: string; laws: string[] }[] = [];
      const n = Math.min(MAX_GOALS_PER_ROUND, limit);
      if (sighted.size > 0 && n > 0) {
        try {
          progress('Цели: модель предлагает');
          goals = await proposeGoals(sightedLaws, context, walk, model, o.area, n);
        } catch (e) {
          if (!(e instanceof ModelBudgetError)) throw e;
          c.partial = true;
          c.degraded.add('model-budget');
        }
      }
      let rec: { adopted: Story[]; budget: boolean };
      try {
        // each story is played right after it is recorded; the relations call starts as soon as one has an input and a save
        rec = await recordGoals(goals, async (story) => {
          if (!(await playAll([story]))) round1Ok = false;
          const last = played[played.length - 1];
          if (!relJob && last?.story === story && hasInputSave(last.res.recorded) && relationsAllowed()) relJob = startRelations();
        });
      } catch (e) {
        // never leave the background call dangling: it settles without rejecting
        await relJob?.promise;
        throw e;
      }
      if (rec.budget) {
        c.partial = true;
        c.degraded.add('model-budget');
      }
      round1 = rec.adopted;
    } else {
      let proposed: Story[] = [];
      if (sighted.size > 0) {
        try {
          progress('Истории: модель предлагает');
          proposed = await proposeStories(sightedLaws, source, walk, model, o.area, limit + 1, { ...(context.hints ? { hints: context.hints } : {}), signal: c.signal, onRetryError: retryFailed(1) });
        } catch (e) {
          if (!(e instanceof ModelBudgetError)) throw e;
          c.partial = true;
          c.degraded.add('model-budget');
        }
      }
      if (proposed.length > limit) {
        c.partial = true;
        c.degraded.add('stories-budget');
        proposed = proposed.slice(0, limit);
      }
      round1 = adopt(proposed);
    }
    let budgetOk = round1Ok;
    // on any exit before the relations call is settled (abort, play error) the call is awaited, never left running
    try {
      const baseline = adoptBaseline(undefined, limit - stories.length);
      round1.push(...baseline);
      // agent mode played the recorded goals already; model mode plays the whole round here
      budgetOk = round1Ok && (await playAll(agentModel ? baseline : round1));

      // 6a. Relation laws: model calls over the played stories (whoever recorded them); drafts take part in this run as provisional laws
      const applyDrafts = async ({ drafts, dropped, skipped }: Awaited<ReturnType<typeof draftRelations>>): Promise<void> => {
        if (skipped) progress('Отношения: нет спецификаций и тестов для полей');
        let kept = 0;
        if (drafts.length > 0) {
          const file = lawsPath(o.dir, o.area);
          const prev = (await loadLaws(file, o.area)) ?? { area: o.area, laws: allLaws };
          const merged = mergeDraft(prev, o.area, drafts, 'relation');
          // mergeDraft replaces earlier drafts of the same kind; draft relations stay active until a human decides, so they are kept
          const ids = new Set(merged.laws.map((l) => l.id));
          const earlier = prev.laws.filter((l) => l.status === 'draft' && isRelation(l) && !ids.has(l.id));
          const next = { area: merged.area, laws: [...merged.laws, ...earlier].sort((a, b) => idNum(a.id) - idNum(b.id)) };
          await saveLaws(file, next);
          const before = new Set(prev.laws.map((l) => l.id));
          const fresh = next.laws.filter((l) => !before.has(l.id));
          kept = fresh.length;
          const known = new Set(allLaws.map((l) => l.id));
          allLaws = [...allLaws, ...fresh.filter((l) => !known.has(l.id))];
          // at most MAX_RELATIONS draft relations stay active (activeLaws): the oldest ones beyond the cap leave this run
          const wasActive = new Set(laws.map((l) => l.id));
          laws = activeLaws([...laws, ...fresh]);
          const active = new Set(laws.map((l) => l.id));
          const retired = [...wasActive].filter((id) => !active.has(id));
          if (retired.length > 0) {
            rows = rows.filter((r) => active.has(r.lawId));
            for (const id of retired) sighted.delete(id);
            sightedLaws = laws.filter((l) => sighted.has(l.id));
            progress(`Отношения: черновых отношений больше ${MAX_RELATIONS}, в этом прогоне не участвуют старые: ${retired.join(', ')}`);
          }
          const freshActive = fresh.filter((l) => active.has(l.id));
          for (const l of freshActive) provisional.add(l.id);
          // the code check sees them from now on: probes and self-check use the re-wrapped oracle
          c.oracle = withRelations(c.oracle, laws);
          rows.push(...selfCheck(c.oracle, freshActive, recorded));
          // stories played in round 1 were checked before these relations existed: check them now (blind relations are filtered by the final self-check)
          for (const l of freshActive) for (const { story, res } of played) for (const v of relationViolations(l, res.recorded)) addCandidate(story, v);
        }
        if (!skipped) progress(`Отношения: ${kept} (отброшено ${dropped.length + drafts.length - kept})`);
      };
      /** Awaits a relations call and applies its result; fatal errors and abort are rethrown, the rest only degrade the report. */
      const settleRelations = async (job: NonNullable<typeof relJob>): Promise<void> => {
        const out = await job.promise;
        try {
          if (!out.ok) throw out.error;
          if (c.signal?.aborted) throw new Error('aborted');
          if (out.truncated) c.degraded.add('context-truncated');
          await applyDrafts(out.result);
        } catch (e) {
          if (c.signal?.aborted || isFatalModelError(e)) throw e;
          if (e instanceof ModelBudgetError) {
            c.degraded.add('model-budget');
          } else {
            c.degraded.add('relations');
            progress(`Предупреждение: законы-отношения не получены (${firstLine(e)})`);
          }
        }
      };
      if (relJob) {
        const first = relJob;
        await settleRelations(first);
        // a later goal brought input fields the first call did not see: one more call over all played stories
        const later = inputKeys(playedRecs());
        if (!c.degraded.has('relations') && relationsAllowed() && [...later].some((k) => !first.keys.has(k))) await settleRelations((relJob = startRelations()));
      } else if (relationsAllowed() && played.some((p) => hasInputSave(p.res.recorded))) {
        await settleRelations((relJob = startRelations()));
      }
    } catch (e) {
      await relJob?.promise;
      throw e;
    }

    // 6b. Round 2: screens that appeared only after actions (absent from the walk snapshots) and probes of relation laws.
    // The round is optional: round 1 is complete, so a round-2 failure makes the report degraded, not partial.
    const remaining = limit - stories.length;
    const browserLeft = (): boolean => (Date.now() - c.startedMs) / 60_000 < o.cfg.budget.browser_minutes;
    let screens: Screen[] = [];
    /** The oracle is fit for probes (refreshed, or already current). */
    let refreshedOk = false;
    /** Model calls of round 2 are allowed (goals / stories). */
    let modelRound2 = false;
    /** The oracle refresh over new screens, started in the background; settles, never rejects. */
    let refreshJob: { promise: Promise<RefreshOutcome>; hash: string } | undefined;
    /** Awaits the refresh and adopts the new oracle; fatal errors and abort are rethrown, the rest only degrade the report (round 2 already ran with the round-1 oracle). */
    const settleRefresh = async (job: NonNullable<typeof refreshJob>): Promise<void> => {
      const out = await job.promise;
      try {
        if (!out.ok) throw out.error;
        if (c.signal?.aborted) throw new Error('aborted');
        const res = out.res;
        if (!res.built) {
          c.degraded.add('oracle-round2');
          progress('Предупреждение: оракул не обновлён (не собрался за 3 попытки); оракул первого раунда');
          return;
        }
        const next = await compileOracle(res.source);
        // the "fewer sighted" refusal counts facts on the walk only: relations are blind on the walk by construction
        const facts = laws.filter((l) => !isRelation(l));
        const factIds = new Set(facts.map((l) => l.id));
        const nextSighted = selfCheck(next, facts, recorded).filter((x) => x.sighted).length;
        const prevSighted = rows.filter((x) => x.sighted && factIds.has(x.lawId)).length;
        if (nextSighted < prevSighted) {
          c.degraded.add('oracle-round2');
          progress(`Предупреждение: обновлённый оракул отвергнут (зрячих законов на обходе ${nextSighted} вместо ${prevSighted}); оракул первого раунда`);
          return;
        }
        source = res.source;
        await saveOracle(source, job.hash);
        adoptOracle(next);
        sightedLaws = laws.filter((l) => sighted.has(l.id));
        refreshed = true;
        reused = false;
      } catch (e) {
        if (c.signal?.aborted || isFatalModelError(e)) throw e;
        if (e instanceof ModelBudgetError) {
          c.degraded.add('model-budget');
        } else {
          c.degraded.add('oracle-round2');
          progress(`Предупреждение: оракул не обновлён (${firstLine(e)}); оракул первого раунда`);
        }
      }
    };
    /** Round-2 goals were proposed with the reader's suspicions. */
    let suspicionsUsed = false;
    /** Round-2 goals were proposed at all (agent mode). */
    let goals2Proposed = false;
    /** Agent mode: the reader brought suspicions (waits for it within the common deadline). They alone justify round 2. */
    const codeSuspicions = async (): Promise<boolean> => !!agentModel && !!o.code && ((await awaitCode())?.evidence?.suspicions.length ?? 0) > 0;
    try {
      if (sighted.size > 0 && budgetOk && !c.signal?.aborted && remaining > 0 && !c.degraded.has('model-budget')) {
        screens = newScreens(walk, played.map((p) => ({ story: p.story, recorded: p.res.recorded })), o.secrets);
        // the model oracle refreshes on new screens only: relations are checked by code, so they never force a rewrite;
        // the reader's suspicions alone also open round 2 (their goals), with the current oracle
        if (screens.length > 0 || laws.some(isRelation) || (await codeSuspicions())) {
          if (!browserLeft()) {
            c.partial = true;
            c.degraded.add('browser-budget');
            budgetOk = false;
          } else {
            modelRound2 = true;
            const hash = screensHash(screens);
            if (screens.length === 0) {
              // only relations or suspicions: relations are checked by code, probes and goals run with the current oracle
              refreshedOk = true;
            } else if (reused && currentScreens === hash) {
              // the oracle file was already refreshed for these screens: no rewrite, round 2 uses the current oracle
              progress('Оракул, раунд 2: уже учитывает эти экраны, обновление пропущено');
              refreshedOk = true;
            } else {
              // the refresh runs in the background: probes and round 2 use the round-1 oracle meanwhile
              progress(`Оракул, раунд 2: обновление по новым экранам (${screens.length})`);
              const promise = writeOracle(context, laws, recorded.observations, model, o.area, {
                current: source,
                screens,
                purposePrefix: 'oracle2',
                validate: played.map((p) => ({ steps: p.res.recorded.steps, observations: p.res.recorded.observations })),
                ...(falseAlarms.length ? { falseAlarms } : {}),
              }).then(
                (res): RefreshOutcome => ({ ok: true, res }),
                (error: unknown): RefreshOutcome => ({ ok: false, error }),
              );
              refreshJob = { promise, hash };
              refreshedOk = true;
            }
          }
        }
      } else if (budgetOk && !c.signal?.aborted && remaining > 0 && laws.some(isRelation) && browserLeft()) {
        // the model is out (or round 2 is gated off): probes need no model, they run with the current oracle
        refreshedOk = true;
      }

      if (refreshedOk && sighted.size > 0) {
        // probes: the recorded story with the input value substituted, no model
        const noProbes: { law: string; input: RelationInput; values: string[] }[] = [];
        const sources = playedRecs().filter((p) => !p.story.probe);
        let room = Math.min(MAX_PROBES_PER_RUN, limit - stories.length);
        // the suffix counter continues past probes already in the corpus: a stand without reset keeps the records unique
        let seq = probeSeqSeed(corpus);
        const nextSeq = (): number => ++seq;
        const probes: Story[] = [];
        for (const law of laws.filter(isRelation)) {
          // relations are checked by code, so they are sighted on the played recordings whether or not the oracle was refreshed yet
          const seen = relationRowsOnPlayed(c.oracle).get(law.id)?.sighted === true;
          if (seen) sighted.add(law.id);
          const built = seen && room > 0 ? probeStories(law, sources, { reset: !!o.cfg.reset, nextId: () => '', max: room, nextSeq }) : [];
          const adopted = adopt(built);
          room -= adopted.length;
          probes.push(...adopted);
          if (adopted.length === 0 && law.input) {
            const values = [...new Set((law.probes ?? []).flatMap((p) => [...(p.same ?? []), ...(p.values ?? [])]))];
            noProbes.push({ law: law.id, input: law.input, values });
            // the agent may still bring the field in a round-2 goal: its violations are kept until the final self-check
            sighted.add(law.id);
          }
        }
        if (probes.length > 0) {
          progress(`Пробы: ${probes.length}`);
          budgetOk = await playAll(probes);
        }
        sightedLaws = laws.filter((l) => sighted.has(l.id));
        const remaining2 = limit - stories.length;
        if (modelRound2 && budgetOk && remaining2 > 0 && (screens.length > 0 || noProbes.length > 0 || (await codeSuspicions()))) {
          /** A failed round-2 proposal is not fatal: the report covers round 1. */
          const round2Failed = (e: unknown): void => {
            if (c.signal?.aborted || isFatalModelError(e)) throw e;
            if (e instanceof ModelBudgetError) {
              c.degraded.add('model-budget');
            } else {
              c.degraded.add('stories-round2');
              progress(`Предупреждение: второй раунд историй пропущен (${firstLine(e)}); отчёт по историям первого раунда`);
            }
          };
          let round2: Story[] = [];
          if (agentModel) {
            let goals2: { goal: string; laws: string[] }[] = [];
            try {
              const suspicions = (await awaitCode())?.evidence?.suspicions;
              progress(`Цели, раунд 2: модель предлагает (новых экранов ${screens.length})`);
              goals2 = await proposeGoals(sightedLaws.filter((l) => !(isRelation(l) && played.some((p) => p.story.probe?.law === l.id))), context, walk, model, o.area, Math.min(MAX_GOALS_PER_ROUND, remaining2), { screens, round: 2, ...(noProbes.length ? { probes: noProbes } : {}), ...(suspicions?.length ? { suspicions } : {}) });
              goals2Proposed = true;
              if (suspicions?.length) suspicionsUsed = true;
            } catch (e) {
              round2Failed(e);
            }
            const rec = await recordGoals(goals2);
            if (rec.budget) c.degraded.add('model-budget');
            round2 = rec.adopted;
          } else if (screens.length > 0) {
            let proposed2: Story[] = [];
            try {
              progress(`Истории, раунд 2: модель предлагает (новых экранов ${screens.length})`);
              proposed2 = await proposeStories(sightedLaws, source, walk, model, o.area, remaining2 + 1, { screens, round: 2, ...(context.hints ? { hints: context.hints } : {}), signal: c.signal, onRetryError: retryFailed(2) });
            } catch (e) {
              round2Failed(e);
            }
            if (proposed2.length > remaining2) {
              c.degraded.add('stories-budget');
              proposed2 = proposed2.slice(0, remaining2);
            }
            round2 = adopt(proposed2);
          }
          if (screens.length > 0) round2.push(...adoptBaseline(screens, remaining2 - round2.length));
          budgetOk = await playAll(round2);
        }
      }

      // the refresh settles here, after probes and round 2 ran with the round-1 oracle
      if (refreshJob) await settleRefresh(refreshJob);
      // suspicions that reached no round-2 goal (budget, model mode, no round 2): say so, they are not silently lost
      if (!suspicionsUsed && !goals2Proposed && (codeOutcome?.evidence?.suspicions.length ?? 0) > 0) progress('Код: подозрения не проверены (второго раунда нет)');
    } catch (e) {
      // never leave the background refresh dangling: it settles without rejecting
      await refreshJob?.promise;
      throw e;
    }

    // окончательная зрячесть: по обходу и по исполненным историям; слепые законы находок не дают
    const { rows: finalRows, exhausted } = finalSelfCheck(c.oracle, laws, rows, played.map((p) => p.res.recorded), c.sighted);
    if (exhausted) progress(SELF_CHECK_EXHAUSTED);
    const finalSighted = new Set(finalRows.filter((r) => r.sighted).map((r) => r.lawId));
    const blindLaws = blindFrom(finalRows);

    // 7. повтор, 8. проверка набора
    const reportFindings: ReportFinding[] = [];
    const confirmed: { cand: Candidate; suite: SuiteVerdict }[] = [];
    let i = 0;
    for (const cand of candidates) {
      if (!finalSighted.has(cand.finding.law) || hidden(existingFindings, cand.finding)) continue;
      progress(`Повтор находки: закон ${cand.finding.law}`);
      const ok = await confirm(c, cand.story, cand.finding);
      if (!ok) {
        reportFindings.push({ ...cand.finding, steps: cand.story.steps, repeat: 'doubtful' });
        continue;
      }
      progress(`Проверка набора: закон ${cand.finding.law}`);
      confirmed.push({ cand, suite: await suiteFor(c, cand.finding, i++) });
    }

    // 9. находки, корпус, отчёт
    const reopened = new Set(confirmed.map((x) => findingKey(x.cand.finding)));
    const base0: FindingsFile | null = existingFindings
      ? { area: existingFindings.area, findings: existingFindings.findings.map((f) => (f.status === 'fixed' && reopened.has(findingKey(f)) ? { ...f, status: 'new' as const } : f)) }
      : null;
    const mergedRaw = mergeFindings(base0, o.area, confirmed.map((x) => x.cand.finding));
    const merged: FindingsFile = { area: mergedRaw.area, findings: clearAccepted(mergedRaw.findings, allLaws) };
    // a law accepted since the last run: its findings lose `provisional` in the file too
    const cleared = merged.findings.some((f, n) => f !== mergedRaw.findings[n]);
    if (confirmed.length > 0 || existingFindings === null || cleared) await saveFindings(findingsFile, merged);
    const idByKey = new Map(merged.findings.map((f) => [findingKey(f), f]));
    for (const { cand, suite } of confirmed) {
      const m = idByKey.get(findingKey(cand.finding))!;
      cand.story.finding = m.id;
      reportFindings.push({ ...m, steps: cand.story.steps, repeat: 'confirmed', suite });
    }
    const corpusOut = new Map<string, Story>(corpus.map((s) => [s.id, s]));
    for (const { story } of played) corpusOut.set(story.id, story);
    for (const { cand } of confirmed) if (cand.story.id === 'walk') corpusOut.set('walk', cand.story);
    const keep = selectStories([...corpusOut.values()], limit);
    if (keep.length < corpusOut.size) {
      c.partial = true;
      c.degraded.add('stories-budget');
    }
    await replaceCorpus(o.dir, o.area, keep);

    return finish({
      partial: c.partial,
      degraded: [...c.degraded],
      oracle: { built, attempts, reused, refreshed },
      blindLaws,
      stories: { total: stories.length, played: played.length, notExecuted, oracleErrors },
      findings: visibleFindings(reportFindings, allLaws).sort((a, b) => cmp(a.repeat, b.repeat) || sortFindings(a, b)),
    } as Partial<OracleReport> & Pick<OracleReport, 'oracle' | 'blindLaws'>);
  });
}

// ---- runReplay -------------------------------------------------------------

/** Повтор без модели: корпус историй через сохранённый оракул; известные, починенные и регрессии. */
export async function runReplay(opts: ExploreRunOptions): Promise<OracleReport> {
  const started = new Date();
  const progress = opts.onProgress ?? (() => undefined);
  return withWorkDir(opts, async (workDir) => {
    const o = { ...opts, workDir, model: undefined as ModelClient | undefined };
    const laws = acceptedLaws(o.laws);
    const degraded = new Set<OracleReport['degraded'][number]>();
    if (!o.cfg.reset) degraded.add('no-reset');

    let source: string;
    try {
      source = await readFile(oraclePath(o.dir, o.area), 'utf8');
    } catch {
      throw new ReplayError(`Нет оракула ${oraclePath(o.dir, o.area)}: сначала запустите greenproof explore ${o.area}`);
    }
    let oracle: CompiledOracle;
    try {
      oracle = withRelations(await compileOracle(source), laws);
    } catch (e) {
      throw new ReplayError(`Оракул ${oraclePath(o.dir, o.area)} не загрузился: ${(e as Error).message}`);
    }
    const corpus = await loadStories(o.dir, o.area);
    if (corpus.length === 0) throw new ReplayError(`Нет сохранённых историй в ${storiesDir(o.dir, o.area)}: сначала запустите greenproof explore ${o.area}`);

    // зрячесть законов — по свежему обходу и сохранённому оракулу
    const walk = await ensureWalk(o);
    const recorded = walkObservations(walk);
    const rows = selfCheck(oracle, laws, recorded);
    const sighted = new Set(rows.filter((r) => r.reason !== 'no-observes' && r.reason !== 'oracle-error').map((r) => r.lawId));
    const c: Ctx = { ...o, workDir, startedMs: Date.now(), oracle, sighted, degraded, partial: false };

    // replay checks accepted laws only: a story without a single accepted law (e.g. a probe of a draft relation) is skipped
    const acceptedIds = new Set(laws.map((l) => l.id));
    const replayable = corpus.filter((s) => s.laws.some((id) => acceptedIds.has(id)));
    if (replayable.length < corpus.length) progress(`Пропущено историй без принятых законов: ${corpus.length - replayable.length}`);
    const limit = o.cfg.budget.stories;
    const stories = selectStories(replayable, limit);
    if (stories.length < replayable.length) {
      c.partial = true;
      degraded.add('stories-budget');
    }

    const findingsFile = findingsPath(o.dir, o.area);
    const existing = await loadFindings(findingsFile, o.area);

    const candidates: Candidate[] = [];
    const seen = new Set<string>();
    const notExecuted: OracleReport['stories']['notExecuted'] = [];
    const oracleErrors: OracleReport['stories']['oracleErrors'] = [];
    let playedCount = 0;
    const replayRecordings: { steps: Step[]; observations: Observation[] }[] = [];
    for (const story of stories) {
      if ((Date.now() - c.startedMs) / 60_000 >= o.cfg.budget.browser_minutes) {
        c.partial = true;
        degraded.add('browser-budget');
        break;
      }
      progress(`Повтор истории ${story.id}`);
      const res = await playAndCheck(c, story);
      replayRecordings.push(res.recorded);
      playedCount++;
      if (res.play.skipped.length > 0) notExecuted.push({ id: story.id, skipped: res.play.skipped });
      if (res.error !== undefined) oracleErrors.push({ id: story.id, error: res.error });
      for (const v of res.violations) {
        const f = toFinding(story, v);
        if (!seen.has(findingKey(f))) {
          seen.add(findingKey(f));
          candidates.push({ story, finding: f });
        }
      }
    }

    const { rows: finalRows, exhausted } = finalSelfCheck(oracle, laws, rows, replayRecordings, sighted);
    if (exhausted) progress(SELF_CHECK_EXHAUSTED);
    const finalSighted = new Set(finalRows.filter((r) => r.sighted).map((r) => r.lawId));
    const blindLaws = blindFrom(finalRows);

    const reportFindings: ReportFinding[] = [];
    const current: { cand: Candidate; suite: SuiteVerdict }[] = [];
    let i = 0;
    for (const cand of candidates) {
      if (!finalSighted.has(cand.finding.law) || hidden(existing, cand.finding)) continue;
      if (!(await confirm(c, cand.story, cand.finding))) {
        reportFindings.push({ ...cand.finding, steps: cand.story.steps, repeat: 'doubtful' });
        continue;
      }
      current.push({ cand, suite: await suiteFor(c, cand.finding, i++) });
    }

    const byKey = new Map((existing?.findings ?? []).map((f) => [findingKey(f), f]));
    // сомнительное расхождение «починенным» не считается: оно было, просто не повторилось
    const nowKeys = new Set([...current.map((x) => findingKey(x.cand.finding)), ...reportFindings.filter((f) => f.repeat === 'doubtful').map((f) => findingKey(f))]);
    // найденные: известные (в файле, не fixed) или регрессии (нет в файле или были fixed)
    const regressed: Candidate[] = [];
    let known = 0;
    for (const { cand, suite } of current) {
      const old = byKey.get(findingKey(cand.finding));
      if (old && old.status !== 'fixed') {
        known++;
        reportFindings.push({ ...old, steps: cand.story.steps, repeat: 'confirmed', suite, replay: 'known' });
      } else {
        regressed.push(cand);
        reportFindings.push({ ...cand.finding, steps: cand.story.steps, repeat: 'confirmed', suite, replay: 'regressed' });
      }
    }
    // починены: были new/confirmed, расхождения нет; закон был зрячим при проигрывании (`sighted`), а история этой находки (в том числе обход) реально проигрывалась без сбоев
    const fixedFindings: OracleReport['fixedFindings'] = [];
    const next: FindingsFile | null = existing ? { area: existing.area, findings: existing.findings.map((f) => ({ ...f })) } : null;
    // история с неисполненными шагами «починку» не доказывает
    const skippedIds = new Set(notExecuted.map((n) => n.id));
    const played = new Set(stories.slice(0, playedCount).map((s) => s.id).filter((id) => !skippedIds.has(id)));
    for (const f of next?.findings ?? []) {
      if ((f.status === 'new' || f.status === 'confirmed') && !nowKeys.has(findingKey(f)) && sighted.has(f.law) && finalSighted.has(f.law) && played.has(f.story)) {
        f.status = 'fixed';
        fixedFindings.push({ id: f.id, law: f.law, expected: f.expected, actual: f.actual });
      }
    }
    let toSave = next;
    if (regressed.length > 0) {
      // регрессия: вернуть `fixed` в `new`, остальное добавить новыми
      const reopened = new Set(regressed.map((r) => findingKey(r.finding)));
      for (const f of toSave?.findings ?? []) if (f.status === 'fixed' && reopened.has(findingKey(f))) f.status = 'new';
      toSave = mergeFindings(toSave, o.area, regressed.map((r) => r.finding));
    }
    let cleared = false;
    if (toSave) {
      const findings = clearAccepted(toSave.findings, o.laws);
      cleared = findings.some((f, n) => f !== toSave!.findings[n]);
      toSave = { area: toSave.area, findings };
    }
    if (toSave && (fixedFindings.length > 0 || regressed.length > 0 || cleared)) await saveFindings(findingsFile, toSave);
    if (regressed.length > 0 && toSave) {
      // настоящий id регрессии назначает mergeFindings (у переоткрытой находки он прежний)
      const idByKey = new Map(toSave.findings.map((f) => [findingKey(f), f.id]));
      for (const f of reportFindings) if (f.replay === 'regressed') f.id = idByKey.get(findingKey(f)) ?? f.id;
    }

    const finished = new Date();
    return OracleReportSchema.parse({
      schemaVersion: 1,
      kind: 'oracle',
      area: o.area,
      replay: true,
      startedAt: started.toISOString(),
      finishedAt: finished.toISOString(),
      durationMs: finished.getTime() - started.getTime(),
      model: modelSection(o),
      partial: c.partial,
      degraded: [...degraded],
      laws: o.laws,
      oracle: { built: true, attempts: 0, reused: true, refreshed: false },
      blindLaws,
      stories: { total: stories.length, played: playedCount, notExecuted, oracleErrors },
      findings: visibleFindings(reportFindings, o.laws).sort((a, b) => cmp(a.repeat, b.repeat) || sortFindings(a, b)),
      fixedFindings,
      counts: { known, fixed: fixedFindings.length, regressed: regressed.length },
      context: { truncated: [] },
    });
  });
}

export { OracleError };
