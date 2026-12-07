import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CodeOutcome, ReadCodeOptions } from '../src/code-reader.js';
import { startCodeReading } from '../src/code-run.js';
import { runExplore } from '../src/explore.js';
import type { Law } from '../src/laws.js';
import { ModelBudgetError, type ModelClient } from '../src/model.js';
import { act, done, scripted } from './agent-script.js';
import { env, opts, start, suiteCopy, useExploreLifecycle, type Env } from './explore-helpers.js';

useExploreLifecycle();

// A real round 1 always brings new screens (the baseline stories save forms); a test switches them off to build the
// round-2 case of suspicions alone.
const screensOff = vi.hoisted(() => ({ on: false }));
vi.mock('../src/agent.js', async (orig) => {
  const m = await orig<typeof import('../src/agent.js')>();
  return { ...m, newScreens: (...a: Parameters<typeof m.newScreens>) => (screensOff.on ? [] : m.newScreens(...a)) };
});
afterEach(() => {
  screensOff.on = false;
});

const FACT: Law = {
  id: 'L1',
  text: 'Таблица Entries показывает сохранённые записи',
  status: 'accepted',
  endpoints: ['POST /api/hours'],
  observes: [{ screen: { role: 'table', name: 'Entries' } }],
  source: 'walk:/hours',
};
const EMPTY_ORACLE = 'export default { initial() { return {}; }, apply(s) { return s; }, check() { return []; } };';
const QUOTE = 'The saved entry is shown in the Entries table as h:mm, rounded to the nearest minute.';
const TURNS = [act({ action: 'type', target: '#hours', text: '3:24' }), act({ action: 'click', target: 'Save' }), done('Сохранено: 3:24')];

const EVIDENCE = {
  facts: [{ id: 'F1', about: 'Hours', says: 'shown as h:mm', file: 'docs/hours.md', line: 1, quote: QUOTE, kind: 'doc' as const }],
  suspicions: [{ id: 'C1', title: 'decimal hours', where: 'src/Hours.php:10', field: 'Hours', input: '1.15', expected: '1:09', truth: ['F1'], steps: 'Type 1.15 into Hours and save', confidence: 0.8 }],
};
const OUTCOME = (over: Partial<CodeOutcome> = {}): CodeOutcome => ({ outcome: 'done', evidence: EVIDENCE, dropped: [], seconds: 2, toolCalls: 5, blocked: 0, costUsd: 0.02, tokens: 1234, ...over });

interface Seen {
  lines: string[];
  relations: any[];
  goals2: any[];
}

interface FakeOpts {
  /** The relations call proposes nothing (no relation law, so nothing to probe in round 2). */
  noRelations?: boolean;
  /** The round-1 goals call runs out of model budget. */
  budgetOnGoals1?: boolean;
}

function fakeModel(s: Seen, f: FakeOpts = {}): ModelClient {
  const answer = async (purpose: string, payload: any): Promise<unknown> => {
    if (purpose.startsWith('oracle')) return { source: EMPTY_ORACLE };
    if (purpose === 'goals-hours-1') {
      if (f.budgetOnGoals1) throw new ModelBudgetError('budget gone');
      return { goals: [{ goal: 'Цель 1', laws: ['L1'] }] };
    }
    if (purpose === 'goals-hours-2') {
      s.goals2.push(payload);
      return { goals: [] };
    }
    if (purpose.startsWith('stories-hours-')) return { stories: [] };
    if (purpose.startsWith('relations')) {
      s.relations.push(payload);
      if (f.noRelations) return { relations: [] };
      const story = payload.stories.find((x: any) => x.fills.some((f: any) => f.value === '3:24'));
      const fill = story.fills.find((f: any) => f.value === '3:24');
      return {
        relations: [{
          text: 'Введённые часы показываются в таблице как ч:мм того же значения',
          input: { story: story.id, step: fill.step },
          rule: 'десятичные часы d → ч:мм от round(d·60) минут; ч:мм → то же; целое n → n:00',
          output: 'последняя строка таблицы Entries, столбец Time',
          probes: [{ values: ['1.15'] }],
          expect: [{ value: '3:24', shown: '3:24' }, { value: '1.15', shown: '1:09' }],
          examples: ['2.5 → 2:30'],
          source: 'docs/hours.md',
          evidence: QUOTE,
          conflicts: [],
        }],
      };
    }
    throw new Error(`unexpected model purpose ${purpose}`);
  };
  return {
    generate: async (req) => req.schema.parse(await answer(req.purpose, req.payload)),
    charge: () => undefined,
    exhausted: () => false,
    spentUsd: 0,
    spentTokens: 0,
    costKnown: false,
    warnings: [],
  };
}

async function setup(code?: Record<string, unknown>): Promise<Env> {
  const dir = await suiteCopy();
  await mkdir(join(dir, 'docs'), { recursive: true });
  await writeFile(join(dir, 'docs/hours.md'), `# Hours\n\n${QUOTE}\n`);
  return env(dir, await start([1, 2, 3]), (raw) => {
    raw.stories = 'agent';
    raw.areas = { ...(raw.areas as object), hours: { entry: '/hours' } };
    raw.budget = { stories: 12 };
    if (code) raw.code = code;
  });
}

async function run(e: Env, read: (o: ReadCodeOptions) => Promise<CodeOutcome>, over: { signal?: AbortSignal; onLine?: (l: string) => void; model?: FakeOpts } = {}) {
  const s: Seen = { lines: [], relations: [], goals2: [] };
  const onProgress = (l: string): void => {
    s.lines.push(l);
    over.onLine?.(l);
  };
  const code = startCodeReading({ dir: e.dir, area: 'hours', areaCfg: e.cfg.areas.hours!, cfg: e.cfg, client: fakeModel(s, over.model), secrets: [], exclude: [join(e.dir, 'greenproof')], ...(over.signal ? { signal: over.signal } : {}), read });
  const promise = runExplore(opts(e, { area: 'hours', areaCfg: e.cfg.areas.hours!, laws: [FACT], model: fakeModel(s, over.model), agentModel: scripted(TURNS), onProgress, code, ...(over.signal ? { signal: over.signal } : {}) }));
  return { s, promise };
}

describe('explore with the code reader', () => {
  it('a ready reader feeds the relations call and round-2 goals', { timeout: 900_000 }, async () => {
    const e = await setup();
    const { s, promise } = await run(e, async () => OUTCOME());
    const report = await promise;
    const msg = s.lines.join('\n');
    expect(s.relations, msg).toHaveLength(1);
    expect(s.relations[0].code.facts).toHaveLength(1);
    expect(s.relations[0].code.suspicions).toHaveLength(1);
    expect(s.goals2, msg).toHaveLength(1);
    expect(s.goals2[0].suspicions).toHaveLength(1);
    expect(s.goals2[0].suspicions[0].id).toBe('C1');
    expect(report.code).toMatchObject({ outcome: 'done', facts: 1, suspicions: 1, toolCalls: 5, tokens: 1234 });
    expect(report.degraded).not.toContain('code-reading');
    expect(s.lines.some((l) => l.startsWith('Код: фактов 1, подозрений 1'))).toBe(true);
  });

  it('suspicions alone open round 2: no new screens and no relation to probe', { timeout: 900_000 }, async () => {
    screensOff.on = true;
    const e = await setup();
    const { s, promise } = await run(e, async () => OUTCOME(), { model: { noRelations: true } });
    const report = await promise;
    const msg = s.lines.join('\n');
    expect(report.laws.some((l) => l.rule !== undefined), msg).toBe(false);
    expect(s.goals2, msg).toHaveLength(1);
    expect(s.goals2[0].screens, msg).toEqual([]);
    expect(s.goals2[0].probes).toBeUndefined();
    expect(s.goals2[0].suspicions.map((x: { id: string }) => x.id)).toEqual(['C1']);
    expect(s.lines).not.toContain('Код: подозрения не проверены (второго раунда нет)');
  });

  it('suspicions without a round 2 (model budget) are reported as not checked', { timeout: 900_000 }, async () => {
    const e = await setup();
    const { s, promise } = await run(e, async () => OUTCOME(), { model: { budgetOnGoals1: true } });
    const report = await promise;
    expect(report.degraded).toContain('model-budget');
    expect(s.goals2).toHaveLength(0);
    expect(s.lines, s.lines.join('\n')).toContain('Код: подозрения не проверены (второго раунда нет)');
  });

  it('zero facts: the relations call takes the spec search, not the code', { timeout: 900_000 }, async () => {
    const e = await setup();
    const { s, promise } = await run(e, async () => OUTCOME({ evidence: { facts: [], suspicions: EVIDENCE.suspicions } }));
    await promise;
    expect(s.relations).toHaveLength(1);
    expect(s.relations[0].code).toBeUndefined();
    expect(s.relations[0].spec).toBeDefined();
  });

  it('a slow reader: relations fall back to the spec search, the reader is aborted at the end', { timeout: 900_000 }, async () => {
    const e = await setup({ wait_seconds: 0.05 });
    let signal: AbortSignal | undefined;
    const { s, promise } = await run(e, (o) => {
      signal = o.signal;
      return new Promise(() => undefined);
    });
    const report = await promise;
    expect(s.relations).toHaveLength(1);
    expect(s.relations[0].code).toBeUndefined();
    expect(s.lines).toContain('Код: не дождались, отношения по поиску спецификаций');
    expect(report.code?.outcome).toBe('late');
    expect(report.degraded).not.toContain('code-reading');
    expect(signal?.aborted).toBe(true);
    expect(s.goals2.every((g) => g.suspicions === undefined)).toBe(true);
  });

  it('a failed reader degrades the report and changes nothing else', { timeout: 900_000 }, async () => {
    const e = await setup();
    const { s, promise } = await run(e, async () => OUTCOME({ outcome: 'failed', evidence: undefined, error: 'upstream 500' }));
    const report = await promise;
    expect(report.degraded).toContain('code-reading');
    expect(report.code?.outcome).toBe('failed');
    expect(s.relations[0].code).toBeUndefined();
    expect(s.lines.some((l) => l.includes('upstream 500'))).toBe(true);
    expect(report.stories.played).toBeGreaterThanOrEqual(1);
  });

  it('a missing reader package (off with an error) degrades; plain off does not', { timeout: 900_000 }, async () => {
    const withError = await (await run(await setup(), async () => OUTCOME({ outcome: 'off', evidence: undefined, error: 'needs pi' }))).promise;
    expect(withError.degraded).toContain('code-reading');
    const plain = await (await run(await setup(), async () => OUTCOME({ outcome: 'off', evidence: undefined }))).promise;
    expect(plain.degraded).not.toContain('code-reading');
    expect(plain.code?.outcome).toBe('off');
  });

  it('Ctrl-C aborts the reader and leaves no unhandled rejection', { timeout: 900_000 }, async () => {
    const unhandled: unknown[] = [];
    const spy = (r: unknown): void => void unhandled.push(r);
    process.on('unhandledRejection', spy);
    try {
      const e = await setup();
      const ac = new AbortController();
      let signal: AbortSignal | undefined;
      const { promise } = await run(
        e,
        (o) => {
          signal = o.signal;
          return new Promise((res) => o.signal?.addEventListener('abort', () => res(OUTCOME({ outcome: 'aborted', evidence: undefined }))));
        },
        { signal: ac.signal, onLine: (l) => l.startsWith('Базовые истории') && ac.abort() },
      );
      await expect(promise).rejects.toThrow('aborted');
      expect(signal?.aborted).toBe(true);
      await new Promise((r) => setTimeout(r, 50));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', spy);
    }
  });
});
