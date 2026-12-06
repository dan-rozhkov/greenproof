import {
  normalizeUrlPath,
  parseJsonPath,
  runSensitivity,
  type CorruptionRule,
  type GreenproofConfig,
  type Report,
} from '@greenproof/engine';
import { resolveJsonPath } from './draft.js';
import { parseObserveNet, type Law } from './laws.js';
import type { WalkResult } from './walk.js';

export type LawMapStatus =
  | 'caught'
  | 'caught_accidental'
  | 'touched'
  | 'touched_unverifiable'
  | 'hole'
  | 'unknown'
  | 'indeterminate';

export interface LawMapRow {
  lawId: string;
  text: string;
  status: LawMapStatus;
  /** id тестов, тронувших эндпоинты закона, по алфавиту. */
  tests: string[];
  /** id тестов, поймавших поломки закона, по алфавиту. */
  caughtBy: string[];
  /** id тестов, упавших на поломках закона случайно, по алфавиту. */
  accidentalBy: string[];
  /** id правил поломок, построенных для закона. */
  rules: string[];
  dropped: { observe: string; reason: string }[];
}

export type LawDropped = Map<string, { observe: string; reason: string }[]>;

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function shifted(v: unknown): { ok: true; value: unknown } | { ok: false } {
  if (v === null || v === undefined) return { ok: false };
  if (typeof v === 'number') {
    if (v === 0) return { ok: true, value: 1 };
    let c = -v;
    if (c === v || !Number.isFinite(c)) c = v * 2 + 1;
    return Number.isFinite(c) && c !== v ? { ok: true, value: c } : { ok: false };
  }
  if (typeof v === 'string') return { ok: true, value: v === 'greenproof-shifted' ? 'greenproof-shifted-2' : 'greenproof-shifted' };
  if (typeof v === 'boolean') return { ok: true, value: !v };
  // пустой массив/объект: замена на пустое значение ничего не меняет — shift не строится
  if (Array.isArray(v)) return v.length > 0 ? { ok: true, value: [] } : { ok: false };
  return Object.keys(v as object).length > 0 ? { ok: true, value: {} } : { ok: false };
}

/** Как в `deriveCatalog` движка: числовые и uuid-сегменты → `*`. */
export function rulePath(path: string): string {
  return '/' + normalizeUrlPath(path).split('/').filter((x) => x !== '').map((x) => (x === ':id' ? '*' : x)).join('/');
}

function sampleOf(walk: WalkResult, method: string, path: string, jsonPath: string): { found: boolean; value?: unknown } {
  for (const r of walk.responses) {
    if (r.method.toUpperCase() !== method || r.path !== path || r.json === undefined) continue;
    const v = resolveJsonPath(r.json, jsonPath);
    if (v !== undefined) return { found: true, value: v };
  }
  return { found: false };
}

/** Правила поломок из `net`-наблюдений принятых законов: `null` и сдвиг значения (`shift`). */
export function buildLawRules(laws: Law[], walk: WalkResult, area: string): { rules: CorruptionRule[]; dropped: LawDropped } {
  const rules: CorruptionRule[] = [];
  const dropped: LawDropped = new Map();
  for (const law of laws) {
    if (law.status !== 'accepted') continue;
    law.observes.forEach((o, n) => {
      if (!('net' in o)) return;
      const drop = (reason: string): void => {
        const list = dropped.get(law.id) ?? [];
        list.push({ observe: `${o.net} ${o.json}`, reason });
        dropped.set(law.id, list);
      };
      const { method, path } = parseObserveNet(o.net);
      if (!parseJsonPath(o.json)) return drop('json-path-unsupported');
      const sample = sampleOf(walk, method, path, o.json);
      if (!sample.found) return drop('json-path-not-observed');
      const prefix = `law:${area}:${law.id}:${n}`;
      const base = { area: `law:${area}:${law.id}`, match: { method, path: rulePath(path) } };
      const before = rules.length;
      if (sample.value !== null) rules.push({ ...base, id: `${prefix}:null`, action: { json_path: o.json, value: null } });
      const s = shifted(sample.value);
      if (s.ok) rules.push({ ...base, id: `${prefix}:shift`, action: { json_path: o.json, value: s.value } });
      if (rules.length === before) drop('sample-is-null');
    });
  }
  return { rules, dropped };
}

function lawEndpoints(law: Law): Set<string> {
  const out = new Set<string>();
  const add = (s: string): void => {
    const { method, path } = parseObserveNet(s);
    out.add(`${method} ${normalizeUrlPath(path)}`);
  };
  law.endpoints.forEach(add);
  for (const o of law.observes) if ('net' in o) add(o.net);
  return out;
}

const REAL = new Set(['caught', 'accidental', 'missed']);

export function buildRows(laws: Law[], report: Report, rules: CorruptionRule[], dropped: LawDropped, area: string): LawMapRow[] {
  const unavailable = report.sensitivity.status === 'unavailable';
  const rows: LawMapRow[] = [];
  for (const law of laws) {
    if (law.status !== 'accepted') continue;
    const lawRules = rules.filter((r) => r.area === `law:${area}:${law.id}`);
    const ruleIds = new Set(lawRules.map((r) => r.id));
    const mine = report.corruptions.filter((c) => ruleIds.has(c.id));
    const caughtBy = [...new Set(mine.flatMap((c) => c.caughtBy))].sort(cmp);
    const accidentalBy = [...new Set(mine.flatMap((c) => c.accidentalBy))].sort(cmp);
    const eps = lawEndpoints(law);
    const tests = report.tests.filter((t) => t.visited.some((v) => eps.has(v))).map((t) => t.id).sort(cmp);
    const attempts = report.attempts.filter((a) => ruleIds.has(a.corruptionId));
    const real = attempts.filter((a) => REAL.has(a.status));
    const ruleEps = new Set(lawRules.map((r) => `${r.match.method} ${r.match.path}`));
    const ruleTests = report.tests.filter((t) => t.visited.some((v) => {
      const i = v.indexOf(' ');
      return ruleEps.has(`${v.slice(0, i)} ${rulePath(v.slice(i + 1))}`);
    }));
    let status: LawMapStatus;
    if (unavailable) status = 'unknown';
    else if (caughtBy.length > 0) status = 'caught';
    else if (
      report.partial ||
      (tests.length > 0 && lawRules.some((r) => !real.some((a) => a.corruptionId === r.id))) ||
      ruleTests.some((t) => !attempts.some((a) => a.testId === t.id && (REAL.has(a.status) || a.status === 'not_applicable')))
    ) status = 'indeterminate';
    else if (accidentalBy.length > 0) status = 'caught_accidental';
    else if (tests.length === 0) status = 'hole';
    else status = real.length > 0 ? 'touched' : 'touched_unverifiable';
    rows.push({
      lawId: law.id,
      text: law.text,
      status,
      tests,
      caughtBy,
      accidentalBy,
      rules: [...ruleIds].sort(cmp),
      dropped: dropped.get(law.id) ?? [],
    });
  }
  return rows;
}

export interface RunLawMapOptions {
  dir: string;
  config: GreenproofConfig;
  laws: Law[];
  /** Имя области: входит в id правил поломок. */
  area: string;
  walk: WalkResult;
  workDir: string;
  signal?: AbortSignal;
  proxyPort?: number;
  egressProxy?: string;
}

export async function runLawMap(opts: RunLawMapOptions): Promise<{ report: Report; rows: LawMapRow[] }> {
  const { rules, dropped } = buildLawRules(opts.laws, opts.walk, opts.area);
  const ids = new Set<string>();
  for (const r of rules) {
    if (ids.has(r.id)) throw new Error(`Повторяющийся id правила поломки "${r.id}"`);
    ids.add(r.id);
  }
  // `corruptions: []` — каталог не выводится из трафика: идут только baseline и трассировка;
  // лимит тестов на правило снят, чтобы карта не зависела от порядка тестов
  const config: GreenproofConfig = {
    ...opts.config,
    corruptions: rules,
    budget: { ...opts.config.budget, max_tests_per_corruption: Number.MAX_SAFE_INTEGER },
  };
  const report = await runSensitivity({
    dir: opts.dir,
    config,
    workDir: opts.workDir,
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.proxyPort !== undefined ? { proxyPort: opts.proxyPort } : {}),
    ...(opts.egressProxy ? { egressProxy: opts.egressProxy } : {}),
  });
  return { report, rows: buildRows(opts.laws, report, rules, dropped, opts.area) };
}
