import { describe, expect, it } from 'vitest';
import { runExplore } from '../src/explore.js';
import type { Law } from '../src/laws.js';
import { ModelOutputError, type ModelClient } from '../src/model.js';
import { act, done, scripted, type Turn } from './agent-script.js';
import { env, opts, start, suiteCopy, useExploreLifecycle, type Env } from './explore-helpers.js';

useExploreLifecycle();

const FACT: Law = {
  id: 'L1',
  text: 'Таблица Entries показывает сохранённые записи',
  status: 'accepted',
  endpoints: ['POST /api/hours'],
  observes: [{ screen: { role: 'table', name: 'Entries' } }],
  source: 'walk:/hours',
};
const EMPTY_ORACLE = 'export default { initial() { return {}; }, apply(s) { return s; }, check() { return []; } };';

/** One goal for the agent: type `text` into `field` of the Hours page (hours too, so the save succeeds) and save. */
const turnsFor = (field: '#hours' | '#description', text: string): Turn[] => [
  ...(field === '#description' ? [act({ action: 'type', target: '#hours', text: '2:00' })] : []),
  act({ action: 'type', target: field, text }),
  act({ action: 'click', target: 'Save' }),
  done(`Сохранено: ${text}`),
];
const goalsOf = (n: number) => ({ goals: Array.from({ length: n }, (_, i) => ({ goal: `Цель ${i + 1}`, laws: ['L1'] })) });

interface Setup {
  lines: string[];
  /** Relations calls with the number of stories they saw. */
  relCalls: { purpose: string; stories: number }[];
  /** The fake relations call returned (or failed). */
  relSettled?: boolean;
}

/** Model of the area: the relations answer waits until `gate` opens (after the last goal was recorded) unless `fail` is set. */
function fakeModel(s: Setup, gate: Promise<void>, goals: number, opt: { fail?: boolean; stories?: unknown } = {}): ModelClient {
  const answer = async (purpose: string, payload: any): Promise<unknown> => {
    const kind = purpose.replace(/-hours(-\d+)?$/, '');
    if (kind === 'oracle' || kind === 'oracle2') return { source: EMPTY_ORACLE };
    if (purpose === 'goals-hours-1') return goalsOf(goals);
    if (purpose === 'goals-hours-2') return { goals: [] };
    if (purpose === 'stories-hours-1') return opt.stories;
    if (purpose.startsWith('stories-hours-')) return { stories: [] };
    if (purpose.startsWith('relations')) {
      s.relCalls.push({ purpose, stories: payload.stories.length });
      await gate;
      s.relSettled = true;
      if (opt.fail) throw new ModelOutputError('bad json');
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
          evidence: 'The saved entry is shown in the Entries table as h:mm, rounded to the nearest minute.',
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

const hoursEnv = (dir: string, app: Awaited<ReturnType<typeof start>>, mode: 'agent' | 'model'): Promise<Env> =>
  env(dir, app, (raw) => {
    raw.stories = mode;
    raw.areas = { ...(raw.areas as object), hours: { entry: '/hours' } };
    raw.budget = { stories: 12 };
  });

/** Runs an agent exploration over `turns` (three turns per goal); `lastGoal` is the progress line that opens the relations gate. */
async function run(turns: Turn[], goals: number, opt: { fail?: boolean } = {}) {
  const s: Setup = { lines: [], relCalls: [] };
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  const e = await hoursEnv(await suiteCopy(), await start([1, 2, 3]), 'agent');
  const progress = (l: string): void => {
    s.lines.push(l);
    if (l.startsWith(`История S${goals}: записана`)) open();
  };
  const report = await runExplore(opts(e, { area: 'hours', areaCfg: e.cfg.areas.hours!, laws: [FACT], model: fakeModel(s, gate, goals, opt), agentModel: scripted(turns), onProgress: progress }));
  return { s, report };
}

describe('explore: relations are drafted while the agent records the rest', () => {
  it('relations call starts before the second goal; result applies after the last', { timeout: 900_000 }, async () => {
    const { s, report } = await run([...turnsFor('#hours', '3:24'), ...turnsFor('#hours', '5:00'), ...turnsFor('#hours', '1:00')], 3);
    const at = (l: string): number => s.lines.indexOf(l);
    const msg = s.lines.join('\n');
    expect(at('Отношения: модель предлагает'), msg).toBeGreaterThan(at('История S1: 3 шагов'));
    expect(at('Отношения: модель предлагает'), msg).toBeLessThan(s.lines.findIndex((l) => l.startsWith('Цель G2')));
    expect(at('Отношения: 1 (отброшено 0)'), msg).toBeGreaterThan(s.lines.findIndex((l) => l.startsWith('История S3: записана')));
    // each goal is played right after it was recorded
    expect(s.lines.findIndex((l) => l.startsWith('История S1: записана')), msg).toBeLessThan(at('История S1: 3 шагов'));
    expect(at('История S1: 3 шагов'), msg).toBeLessThan(s.lines.findIndex((l) => l.startsWith('Цель G2')));
    // all fields were seen by the first call: no second call
    expect(s.relCalls).toHaveLength(1);
    expect(s.relCalls[0]!.stories).toBe(1);
    expect(report.degraded).not.toContain('relations');
  });

  it('a failed relations call degrades the report; round 1 still completes', { timeout: 900_000 }, async () => {
    const { s, report } = await run([...turnsFor('#hours', '3:24'), ...turnsFor('#hours', '5:00'), ...turnsFor('#hours', '1:00')], 3, { fail: true });
    expect(report.degraded, s.lines.join('\n')).toContain('relations');
    expect(s.lines.filter((l) => /^История S[123]: \d+ шагов$/.test(l))).toHaveLength(3);
    expect(report.stories.played).toBeGreaterThanOrEqual(3);
  });

  it('a later goal brings a new input field: a second call over all played stories', { timeout: 900_000 }, async () => {
    const { s } = await run([...turnsFor('#hours', '3:24'), ...turnsFor('#hours', '5:00'), ...turnsFor('#description', 'note')], 3);
    expect(s.relCalls, s.lines.join('\n')).toHaveLength(2);
    expect(s.relCalls[0]!.stories).toBe(1);
    expect(s.relCalls[1]!.stories).toBeGreaterThanOrEqual(3);
    expect(s.lines.filter((l) => l === 'Отношения: модель предлагает')).toHaveLength(2);
  });

  it('model mode keeps the order: relations after round 1 is played', { timeout: 900_000 }, async () => {
    const s: Setup = { lines: [], relCalls: [] };
    const step = (text: string) => [
      { kind: 'fill', role: 'textbox', name: 'Hours', value: text },
      { kind: 'click', role: 'button', name: 'Save' },
    ];
    const stories = { stories: ['3:24', '5:00', '1:00'].map((t) => ({ laws: ['L1'], steps: [{ kind: 'goto', path: '/hours' }, ...step(t)] })) };
    const e = await hoursEnv(await suiteCopy(), await start([1, 2, 3]), 'model');
    await runExplore(opts(e, { area: 'hours', areaCfg: e.cfg.areas.hours!, laws: [FACT], model: fakeModel(s, Promise.resolve(), 0, { stories }), onProgress: (l) => s.lines.push(l) }));
    const msg = s.lines.join('\n');
    const rel = s.lines.indexOf('Отношения: модель предлагает');
    expect(rel, msg).toBeGreaterThan(s.lines.findIndex((l) => /^История S3: \d+ шагов$/.test(l)));
    expect(s.relCalls, msg).toHaveLength(1);
  });

  it('abort after the call started: runExplore leaves only once the relations call has settled', { timeout: 900_000 }, async () => {
    const s: Setup = { lines: [], relCalls: [] };
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const ac = new AbortController();
    const e = await hoursEnv(await suiteCopy(), await start([1, 2, 3]), 'agent');
    const progress = (l: string): void => {
      s.lines.push(l);
      // baseline stories are about to play: the abort fires after the relations call started, the call is released later
      if (l.startsWith('Базовые истории')) {
        ac.abort();
        setTimeout(open, 1500);
      }
    };
    let settledAtExit: boolean | undefined;
    await expect(
      runExplore(opts(e, { area: 'hours', areaCfg: e.cfg.areas.hours!, laws: [FACT], model: fakeModel(s, gate, 1), agentModel: scripted(turnsFor('#hours', '3:24')), onProgress: progress, signal: ac.signal })).finally(() => {
        settledAtExit = s.relSettled;
      }),
    ).rejects.toThrow('aborted');
    expect(s.relCalls, s.lines.join('\n')).toHaveLength(1);
    expect(settledAtExit).toBe(true);
  });

  it('round-1 story that breaks a fresh relation yields a finding without probes or an adopted refresh', { timeout: 900_000 }, async () => {
    const s: Setup = { lines: [], relCalls: [] };
    const base = fakeModel(s, Promise.resolve(), 0, {
      stories: { stories: ['1.15', '3:24', '5:00'].map((t) => ({ laws: ['L1'], steps: [{ kind: 'goto', path: '/hours' }, { kind: 'fill', role: 'textbox', name: 'Hours', value: t }, { kind: 'click', role: 'button', name: 'Save' }] })) },
    });
    // the relation is drafted over the 1.15 story (the demo app shows it wrong); its only probe value is the story's own: no probe runs.
    // The round-2 oracle never builds, so no adopted refresh re-checks the played stories.
    const model: ModelClient = {
      ...base,
      generate: async (req) => {
        if (req.purpose.startsWith('oracle2')) throw new ModelOutputError('bad json');
        if (!req.purpose.startsWith('relations')) return base.generate(req);
        const story = (req.payload as any).stories.find((x: any) => x.fills.some((f: any) => f.value === '1.15'));
        const fill = story.fills.find((f: any) => f.value === '1.15');
        return req.schema.parse({
          relations: [{
            text: 'Введённые часы показываются в таблице как ч:мм того же значения',
            input: { story: story.id, step: fill.step },
            rule: 'десятичные часы d → ч:мм от round(d·60) минут; ч:мм → то же; целое n → n:00',
            output: 'последняя строка таблицы Entries, столбец Time',
            probes: [{ values: ['1.15'] }],
            expect: [{ value: '1.15', shown: '1:09' }, { value: '3:24', shown: '3:24' }, { value: '5:00', shown: '5:00' }],
            examples: ['2.5 → 2:30'],
            source: 'docs/hours.md',
            evidence: 'The saved entry is shown in the Entries table as h:mm, rounded to the nearest minute.',
            conflicts: [],
          }],
        });
      },
    };
    const e = await hoursEnv(await suiteCopy(), await start([1, 2, 3]), 'model');
    const report = await runExplore(opts(e, { area: 'hours', areaCfg: e.cfg.areas.hours!, laws: [FACT], model, onProgress: (l) => s.lines.push(l) }));
    const msg = JSON.stringify({ findings: report.findings, blind: report.blindLaws, degraded: report.degraded, lines: s.lines });
    expect(s.lines, msg).toContain('Отношения: 1 (отброшено 0)');
    expect(s.lines, msg).not.toContain('Пробы: 1');
    const f = report.findings.find((x) => x.law === 'L2');
    expect(f, msg).toBeDefined();
    expect(f!.provisional).toBe(true);
    expect(f!.expected).toContain('1:09');
  });
});
