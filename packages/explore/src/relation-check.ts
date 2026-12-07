import type { Law } from './laws.js';
import { isRelation } from './laws.js';
import type { Observation, Step } from './observe.js';
import type { CompiledOracle, Violation } from './oracle.js';
import { expectedShown, inputFills } from './relation.js';

type Rec = { steps: Step[]; observations: Observation[] };

const NOT_SEEN = 'не видно на экране';
const MAX_GROWN = 5;

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/**
 * `text` as a standalone token: not glued to letters or digits, and not continuing a number through `:`, `.` or `,`
 * (`18:12`, `8:120`, `8:12.5`, `1.8:12` are not `8:12`). Sentence punctuation around it is fine: `8:12.` and `8:12, 1:30` count.
 */
const tokenRe = (body: string): RegExp => new RegExp(`(?<![\\p{L}\\p{N}])(?<![\\p{N}][:.,])${body}(?![\\p{L}\\p{N}])(?![:.,]\\p{N})`, 'gu');

const tokens = (aria: string, re: RegExp): string[] => aria.match(re) ?? [];
const tally = (xs: string[]): Map<string, number> => {
  const m = new Map<string, number>();
  for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1);
  return m;
};

/**
 * Checks a relation law by code: the last fill of the input before the save names a value, the law's expected-output table says what must be
 * shown after the save. The expected text has to be on the screen more often after the save than before the fill. Otherwise
 * a violation names what grew in its place (same shape, e.g. `1:18` for `1:30`) or that nothing did.
 */
export function relationViolations(law: Law, rec: Rec): (Violation & { step: number })[] {
  if (!isRelation(law) || !law.expect?.length) return [];
  const found = inputFills(law, rec);
  if (!found) return [];
  // the app saves what the field held last, so the last fill before the save names the value
  const fill = rec.steps[found.fills.at(-1)!];
  if (!fill || (fill.kind !== 'fill' && fill.kind !== 'select')) return [];
  const shown = expectedShown(law, fill.value);
  if (shown === undefined || shown === '') return [];

  const exact = tokenRe(escapeRe(shown));
  const shape = tokenRe(escapeRe(shown).replace(/\p{N}+/gu, '\\p{N}+'));
  const before = rec.observations.slice(0, found.fills[0]!);
  const after = rec.observations.slice(found.save);
  if (after.length === 0) return [];

  const best = (list: Observation[]): Observation | undefined => {
    let top: Observation | undefined;
    let n = -1;
    for (const o of list) {
      const c = tokens(o.aria, exact).length;
      if (c > n) {
        n = c;
        top = o;
      }
    }
    return top;
  };
  const beforeBest = best(before);
  const beforeCount = beforeBest ? tokens(beforeBest.aria, exact).length : 0;
  if (after.some((o) => tokens(o.aria, exact).length > beforeCount)) return [];

  const beforeShapes = tally(beforeBest ? tokens(beforeBest.aria, shape) : []);
  const grownIn = (o: Observation): string[] => {
    const now = tally(tokens(o.aria, shape));
    const out: string[] = [];
    for (const [t, n] of now) if (n > (beforeShapes.get(t) ?? 0)) out.push(t);
    return out;
  };
  const withGrown = after.find((o) => grownIn(o).length > 0);
  const grown = withGrown ? grownIn(withGrown).slice(0, MAX_GROWN) : [];
  const actual = grown.length > 0 ? grown.join(', ') : NOT_SEEN;

  let role = 'text';
  if (withGrown && grown.length > 0) {
    const line = withGrown.aria.split('\n').find((l) => l.includes(grown[0]!));
    const m = line ? /-\s+(\S+)/.exec(line) : null;
    if (m) role = m[1]!;
  }
  const saveObs = rec.observations[found.save]!;
  const post = saveObs.net.find((n) => ['POST', 'PUT', 'PATCH'].includes(n.method.toUpperCase()) && n.status < 400);
  return [
    {
      law: law.id,
      expected: shown,
      actual,
      facts: [{ kind: 'screen', role, name: actual, expected: shown, actual }],
      evidence: post ? [`${post.method} ${post.path}`] : [],
      step: found.save,
    },
  ];
}

/** The oracle with the active relation laws that carry an expected-output table: `checkStories` checks them by code. Replaces an earlier attached list. */
export function withRelations(oracle: CompiledOracle, laws: Law[]): CompiledOracle {
  const relations = laws.filter((l) => isRelation(l) && l.input && l.expect?.length);
  const relationIds = laws.filter(isRelation).map((l) => l.id);
  return { script: oracle.script, ...(relations.length > 0 ? { relations } : {}), ...(relationIds.length > 0 ? { relationIds } : {}) };
}
