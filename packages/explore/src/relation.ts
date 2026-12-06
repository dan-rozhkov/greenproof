import type { Law } from './laws.js';
import type { Locator, Observation, Step } from './observe.js';
import type { Story } from './player.js';

export const MAX_RELATIONS = 6;
export const MAX_PROBES_PER_LAW = 8;
export const MAX_PROBES_PER_RUN = 16;

type Rec = { steps: Step[]; observations: Observation[] };

function normLocator(step: Step): Locator | undefined {
  if (step.kind !== 'fill' && step.kind !== 'select' && step.kind !== 'click') return undefined;
  if ('locator' in step) return step.locator;
  return { kind: 'role', role: step.role, name: step.name };
}

function key(loc: Locator): string {
  const o = loc as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const k of Object.keys(o).sort()) if (o[k] !== undefined) sorted[k] = o[k];
  return JSON.stringify(sorted);
}

/** Stable key of the step's locator; legacy `{role, name}` steps match `{locator: {kind: 'role', ...}}`. */
export function locatorKey(step: Step): string | undefined {
  const loc = normLocator(step);
  return loc ? key(loc) : undefined;
}

/** First index after `from` whose observation has a POST/PUT/PATCH response with status < 400. */
export function saveIndex(_steps: Step[], obs: Observation[], from: number): number | undefined {
  for (let i = from + 1; i < obs.length; i++) {
    if (obs[i]!.net.some((n) => ['POST', 'PUT', 'PATCH'].includes(n.method.toUpperCase()) && n.status < 400)) return i;
  }
  return undefined;
}

type InputStep = Extract<Step, { kind: 'fill' | 'select' }>;
const isInput = (s: Step): s is InputStep => s.kind === 'fill' || s.kind === 'select';

/** Indices of the input field fills before the first save, and the save step index. */
export function inputFills(law: Law, rec: Rec): { fills: number[]; save: number } | undefined {
  if (!law.input) return undefined;
  const want = key(law.input.locator);
  const match = (s: Step): boolean => isInput(s) && locatorKey(s) === want;
  const first = rec.steps.findIndex(match);
  if (first < 0) return undefined;
  const save = saveIndex(rec.steps, rec.observations, first);
  if (save === undefined) return undefined;
  const fills: number[] = [];
  for (let i = 0; i < save; i++) if (match(rec.steps[i]!)) fills.push(i);
  return { fills, save };
}

/** The text a relation law expects on screen after saving `value` (exact match on trimmed values), if its table has one. */
export function expectedShown(law: Law, value: string): string | undefined {
  const v = value.trim();
  return law.expect?.find((e) => e.value.trim() === v)?.shown;
}

function withValue(steps: Step[], fills: number[], value: string): Step[] {
  const set = new Set(fills);
  return steps.map((s, i) => (set.has(i) && isInput(s) ? { ...s, value } : s));
}

function selectOptions(aria: string): Set<string> {
  return new Set([...aria.matchAll(/-\s*option\s+"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!));
}

/**
 * Seed for the probe suffix counter: the highest ` p<n>` suffix in fill values of the corpus probe stories, so new probes
 * on a stand without reset never repeat a suffix (ids of removed probes leave gaps). Fallback: the probe story count.
 */
export function probeSeqSeed(corpus: Story[]): number {
  const probes = corpus.filter((s) => s.probe);
  let max = probes.length;
  for (const s of probes) {
    for (const step of s.steps) {
      if (step.kind !== 'fill') continue;
      const m = / p(\d+)$/.exec(step.value);
      if (m) max = Math.max(max, Number(m[1]));
    }
  }
  return max;
}

export function probeStories(
  law: Law,
  sources: { story: Story; recorded: Rec }[],
  o: { reset: boolean; nextId: () => string; max: number; nextSeq?: () => number },
): Story[] {
  const out: Story[] = [];
  const limit = Math.min(o.max, MAX_PROBES_PER_LAW);
  let local = 0;
  const nextSeq = o.nextSeq ?? (() => ++local);
  for (const { story, recorded } of sources) {
    const found = inputFills(law, recorded);
    if (!found) continue;
    const base = recorded.steps[found.fills[0]!] as InputStep;
    const original = base.value;
    const cands: string[] = [];
    for (const p of law.probes ?? []) {
      cands.push(...(p.same ?? []), ...(p.values ?? []));
    }
    let values = [...new Set(cands)].filter((v) => v !== original);
    // with an expected-output table only values that have an entry are played
    if (law.expect) values = values.filter((v) => expectedShown(law, v) !== undefined);
    if (base.kind === 'select') {
      const opts = selectOptions(recorded.observations[found.fills[0]! - 1]?.aria ?? '');
      values = values.filter((v) => opts.has(v));
    }
    for (const value of values) {
      if (out.length >= limit) return out;
      const n = nextSeq();
      const fillSet = new Set(found.fills);
      let steps = withValue(story.steps, found.fills, value);
      if (!o.reset) {
        // The suffix intentionally applies to fills after the save too: they create records as well.
        steps = steps.map((s, i) =>
          s.kind === 'fill' && !fillSet.has(i) && !(law.input && locatorKey(s) === key(law.input.locator)) && /\p{L}/u.test(s.value)
            ? { ...s, value: `${s.value} p${n}` }
            : s,
        );
      }
      out.push({ id: o.nextId(), laws: [law.id], steps, probe: { law: law.id, of: story.id, value } });
    }
  }
  return out;
}

/** Up to 3 corrupted variants of the recorded steps: foreign-group values first, then a shifted number. */
export function inputCorruptions(law: Law, rec: Rec): Step[][] {
  const found = inputFills(law, rec);
  if (!found) return [];
  const original = (rec.steps[found.fills[0]!] as InputStep).value;
  const foreign = (law.probes ?? [])
    .filter((p) => !p.same?.includes(original))
    .flatMap((p) => [...(p.same ?? []), ...(p.values ?? [])])
    .filter((v) => v !== original);
  const values = [...new Set(foreign)].slice(0, 2);
  const shifted = original.replace(/\d+/, (d) => String(Number(d) + 1));
  if (shifted !== original && !values.includes(shifted)) values.push(shifted);
  return values.slice(0, 3).map((v) => withValue(rec.steps, found.fills, v));
}
