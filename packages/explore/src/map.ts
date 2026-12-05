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

export type LawMapStatus = 'caught' | 'caught_accidental' | 'touched' | 'touched_unverifiable' | 'hole';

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

function shifted(v: unknown): { ok: true; value: unknown } | { ok: false } {
  if (v === null || v === undefined) return { ok: false };
  if (typeof v === 'number') return { ok: true, value: v === 0 ? 1 : v + 1 };
  if (typeof v === 'string') return { ok: true, value: `${v} (greenproof)` };
  if (typeof v === 'boolean') return { ok: true, value: !v };
  // пустой массив/объект: замена на пустое значение ничего не меняет — shift не строится
  if (Array.isArray(v)) return v.length > 0 ? { ok: true, value: [] } : { ok: false };
  return Object.keys(v as object).length > 0 ? { ok: true, value: {} } : { ok: false };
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
export function buildLawRules(laws: Law[], walk: WalkResult): { rules: CorruptionRule[]; dropped: LawDropped } {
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
      const base = { area: law.id, match: { method, path } };
      rules.push({ ...base, id: `law:${law.id}:${n}:null`, action: { json_path: o.json, value: null } });
      const s = shifted(sample.value);
      if (s.ok) rules.push({ ...base, id: `law:${law.id}:${n}:shift`, action: { json_path: o.json, value: s.value } });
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

export function buildRows(laws: Law[], report: Report, rules: CorruptionRule[], dropped: LawDropped): LawMapRow[] {
  const rows: LawMapRow[] = [];
  for (const law of laws) {
    if (law.status !== 'accepted') continue;
    const ruleIds = new Set(rules.filter((r) => r.area === law.id).map((r) => r.id));
    const mine = report.corruptions.filter((c) => ruleIds.has(c.id));
    const caughtBy = [...new Set(mine.flatMap((c) => c.caughtBy))].sort(cmp);
    const accidentalBy = [...new Set(mine.flatMap((c) => c.accidentalBy))].sort(cmp);
    const eps = lawEndpoints(law);
    const tests = report.tests.filter((t) => t.visited.some((v) => eps.has(v))).map((t) => t.id).sort(cmp);
    let status: LawMapStatus;
    if (caughtBy.length > 0) status = 'caught';
    else if (accidentalBy.length > 0) status = 'caught_accidental';
    else if (tests.length > 0) status = ruleIds.size > 0 ? 'touched' : 'touched_unverifiable';
    else status = 'hole';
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
  walk: WalkResult;
  workDir: string;
  signal?: AbortSignal;
  proxyPort?: number;
  egressProxy?: string;
}

export async function runLawMap(opts: RunLawMapOptions): Promise<{ report: Report; rows: LawMapRow[] }> {
  const { rules, dropped } = buildLawRules(opts.laws, opts.walk);
  // `corruptions: []` — каталог не выводится из трафика: идут только baseline и трассировка
  const config: GreenproofConfig = { ...opts.config, corruptions: rules };
  const report = await runSensitivity({
    dir: opts.dir,
    config,
    workDir: opts.workDir,
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.proxyPort !== undefined ? { proxyPort: opts.proxyPort } : {}),
    ...(opts.egressProxy ? { egressProxy: opts.egressProxy } : {}),
  });
  return { report, rows: buildRows(opts.laws, report, rules, dropped) };
}
