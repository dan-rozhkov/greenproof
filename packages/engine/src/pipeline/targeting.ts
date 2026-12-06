import { matchRule } from '../corruptions/match.js';
import type { CorruptionRule } from '../corruptions/schema.js';
import type { BaseTest } from '../report/verdict.js';

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export interface Pair { rule: CorruptionRule; test: BaseTest }

function visits(rule: CorruptionRule, t: BaseTest, raw?: string[], primaryHost?: string): boolean {
  return [...t.visited, ...(raw ?? [])].some((v) => {
    const i = v.indexOf(' ');
    const rest = v.slice(i + 1);
    if (rest.startsWith('/')) return matchRule(rule, { method: v.slice(0, i), path: rest, ...(primaryHost !== undefined ? { host: primaryHost } : {}) });
    // `METHOD host:port path` — непервичный хост приложения
    const j = rest.indexOf(' ');
    return matchRule(rule, { method: v.slice(0, i), host: rest.slice(0, j), path: rest.slice(j + 1) });
  });
}

/** Пары (правило × тест) в порядке (rule.id, test.id); не больше maxTests тестов на правило. */
export function targetPairs(
  catalog: CorruptionRule[],
  tests: BaseTest[],
  maxTests: number,
  rawVisited?: Map<string, string[]>,
  /** Хост base_url: подставляется как host для двухтокенных записей visited. */
  primaryHost?: string,
): Pair[] {
  const rules = [...catalog].sort((a, b) => cmp(a.id, b.id));
  const sorted = [...tests].sort((a, b) => cmp(a.id, b.id));
  const out: Pair[] = [];
  for (const rule of rules) {
    sorted.filter((t) => visits(rule, t, rawVisited?.get(t.id), primaryHost)).slice(0, maxTests).forEach((test) => out.push({ rule, test }));
  }
  return out;
}
