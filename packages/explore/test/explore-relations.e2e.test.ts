import { describe, expect, it } from 'vitest';
import { loadStories, runExplore, runReplay } from '../src/explore.js';
import { lawsPath, loadLaws, type Law } from '../src/laws.js';
import type { ModelClient } from '../src/model.js';
import { findingsPath, loadFindings } from '../src/findings.js';
import { act, done, scripted, type Turn } from './agent-script.js';
import { env, opts, start, suiteCopy, useExploreLifecycle, type Env } from './explore-helpers.js';

useExploreLifecycle();

/** The agent types 3:24 into Hours, saves and stays on /hours. */
const HOURS_TURNS: Turn[] = [
  act({ action: 'type', target: '#hours', text: '3:24' }),
  act({ action: 'click', target: 'Save' }),
  done('Сохранено: в списке 3:24'),
];

const FACT: Law = {
  id: 'L1',
  text: 'Таблица Entries показывает сохранённые записи',
  status: 'accepted',
  endpoints: ['POST /api/hours'],
  observes: [{ screen: { role: 'table', name: 'Entries' } }],
  source: 'walk:/hours',
};
const RELATION_TEXT = 'Введённые часы показываются в таблице как ч:мм того же значения';

/** Round-1 oracle: knows nothing yet (no violations). */
const EMPTY_ORACLE = 'export default { initial() { return {}; }, apply(s) { return s; }, check() { return []; } };';

interface Call { purpose: string; payload: any }

/** Scripted model of the area keyed by purpose: oracle / oracle2 / goals / relations. */
function fakeModel(calls: Call[]): ModelClient {
  const answer = (purpose: string, payload: any): unknown => {
    const kind = purpose.replace(/-hours(-\d+)?$/, '');
    if (kind === 'oracle') return { source: EMPTY_ORACLE };
    // relations are checked by code: the model oracle never sees them
    if (kind === 'oracle2') return { source: EMPTY_ORACLE };
    if (purpose === 'goals-hours-1') return { goals: [{ goal: 'Введи 3:24 в поле Hours и сохрани запись', laws: ['L1'] }] };
    if (purpose === 'goals-hours-2') return { goals: [] };
    if (kind === 'relations') {
      // the agent's story: the field where it typed 3:24
      const story = payload.stories.find((s: any) => s.fills.some((f: any) => f.value === '3:24'));
      if (!story) throw new Error(`no 3:24 story in relations payload: ${JSON.stringify(payload.stories)}`);
      const fill = story.fills.find((f: any) => f.value === '3:24');
      return {
        relations: [{
          text: RELATION_TEXT,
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
    generate: async (req) => {
      calls.push({ purpose: req.purpose, payload: req.payload });
      return req.schema.parse(answer(req.purpose, req.payload));
    },
    charge: () => undefined,
    exhausted: () => false,
    spentUsd: 0,
    spentTokens: 0,
    costKnown: false,
    warnings: [],
  };
}

const hoursEnv = (dir: string, app: Awaited<ReturnType<typeof start>>): Promise<Env> =>
  env(dir, app, (raw) => {
    raw.stories = 'agent';
    raw.areas = { ...(raw.areas as object), hours: { entry: '/hours' } };
    raw.budget = { stories: 12 };
  });

const hoursOpts = (e: Env, laws: Law[], calls: Call[], lines: string[]) =>
  opts(e, { area: 'hours', areaCfg: e.cfg.areas.hours!, laws, model: fakeModel(calls), agentModel: scripted(HOURS_TURNS), onProgress: (l) => lines.push(l) });

const fileLaws = async (dir: string): Promise<Law[]> => (await loadLaws(lawsPath(dir, 'hours'), 'hours'))!.laws;

describe('explore: законы-отношения и пробы на странице hours', () => {
  // the tests below share one suite copy: a second run and a replay of the first run's results
  let dir = '';
  let e: Env;

  it('баг: отношение находит 1.15', { timeout: 900_000 }, async () => {
    dir = await suiteCopy();
    e = await hoursEnv(dir, await start([1, 2, 3]));
    const calls: Call[] = [];
    const lines: string[] = [];
    const r = await runExplore(hoursOpts(e, [FACT], calls, lines));

    expect(lines, lines.join('\n')).toContain('Отношения: 1 (отброшено 0)');
    expect(lines, lines.join('\n')).toContain('Пробы: 1');
    const laws = await fileLaws(dir);
    const rel = laws.find((l) => l.kind === 'relation')!;
    expect(rel).toMatchObject({ id: 'L2', status: 'draft', text: RELATION_TEXT, source: 'docs/hours.md', evidence: expect.stringContaining('rounded to the nearest minute') });
    // relations are checked by code: no oracle call saw them
    const oracleCalls = calls.filter((c) => c.purpose.startsWith('oracle'));
    expect(oracleCalls.length).toBeGreaterThan(0);
    expect(oracleCalls.every((c) => !c.payload.relations && !c.payload.laws.some((l: any) => l.kind === 'relation'))).toBe(true);

    // round-2 goals skip the relation whose probes were played
    const goals2 = calls.find((c) => c.purpose === 'goals-hours-2');
    expect(goals2).toBeDefined();
    expect(goals2!.payload.laws.map((l: { id: string }) => l.id)).not.toContain('L2');

    const f = r.findings.find((x) => x.law === 'L2' && x.repeat === 'confirmed');
    expect(f, JSON.stringify({ findings: r.findings, blind: r.blindLaws, lines })).toBeDefined();
    expect(f!.provisional).toBe(true);
    expect(f!.expected).toContain('1:09');
    const corpus = await loadStories(dir, 'hours');
    const probe = corpus.find((s) => s.id === f!.story)!;
    expect(probe.probe).toMatchObject({ law: 'L2', value: '1.15' });
    expect(probe.laws).toEqual(['L2']);
    const file = await loadFindings(findingsPath(dir, 'hours'), 'hours');
    expect(file!.findings.find((x) => x.law === 'L2')).toMatchObject({ provisional: true });
    // the recording story keeps the agent answer
    const source = corpus.find((s) => s.id === probe.probe!.of)!;
    expect(source.agent?.answer).toContain('3:24');
  });

  it('черновые отношения прошлого прогона', { timeout: 900_000 }, async () => {
    expect(dir).not.toBe('');
    const before = await fileLaws(dir);
    const calls: Call[] = [];
    const lines: string[] = [];
    const r = await runExplore(hoursOpts(e, before, calls, lines));

    // the draft relation takes part from the start: round-1 goals already see it
    const goals1 = calls.find((c) => c.purpose === 'goals-hours-1')!;
    expect(goals1.payload.laws.map((l: { id: string }) => l.id)).toContain('L2');
    expect(lines, lines.join('\n')).toContain('Отношения: 0 (отброшено 1)');
    const after = await fileLaws(dir);
    expect(after.filter((l) => l.kind === 'relation')).toHaveLength(1);
    expect(after).toEqual(before);
    // relations do not enter the oracle fingerprint: round 1 reuses the oracle (round 2 may still refresh it for new screens)
    expect(r.oracle.reused || r.oracle.refreshed, JSON.stringify(r.oracle)).toBe(true);
    expect(calls.some((c) => /^oracle-hours-/.test(c.purpose)), lines.join('\n')).toBe(false);
    const f = r.findings.find((x) => x.law === 'L2' && x.repeat === 'confirmed');
    expect(f, JSON.stringify({ findings: r.findings, lines })).toBeDefined();
    expect(f!.provisional).toBe(true);
    // probe stories are not duplicated in the corpus
    const corpus = await loadStories(dir, 'hours');
    expect(corpus.filter((s) => s.probe)).toHaveLength(1);
  });

  it('replay пропускает истории-пробы непринятого закона', { timeout: 900_000 }, async () => {
    expect(dir).not.toBe('');
    const laws = await fileLaws(dir);
    const corpus = await loadStories(dir, 'hours');
    const probe = corpus.find((s) => s.probe)!;
    const lines: string[] = [];
    const r = await runReplay(opts(e, { area: 'hours', areaCfg: e.cfg.areas.hours!, laws, onProgress: (l) => lines.push(l) }));
    expect(lines).toContain('Пропущено историй без принятых законов: 1');
    expect(lines).not.toContain(`Повтор истории ${probe.id}`);
    expect(lines.some((l) => /^Повтор истории S\d+$/.test(l))).toBe(true);
    expect(r.findings.filter((f) => f.law === 'L2')).toEqual([]);
  });

  it('принятое отношение: оракул не переписывается, находка не временная', { timeout: 900_000 }, async () => {
    expect(dir).not.toBe('');
    const laws = (await fileLaws(dir)).map((l) => (l.id === 'L2' ? { ...l, status: 'accepted' as const } : l));
    const calls: Call[] = [];
    const lines: string[] = [];
    const r = await runExplore(hoursOpts(e, laws, calls, lines));
    // accepting a relation does not change the oracle fingerprint: round 1 does not rewrite the oracle, and no oracle call sees the relation
    expect(calls.some((c) => c.purpose.startsWith('oracle-')), lines.join('\n')).toBe(false);
    expect(calls.filter((c) => c.purpose.startsWith('oracle')).every((c) => !c.payload.laws.some((l: any) => l.kind === 'relation'))).toBe(true);
    const f = r.findings.find((x) => x.law === 'L2' && x.repeat === 'confirmed');
    expect(f, JSON.stringify({ findings: r.findings, lines })).toBeDefined();
    expect(f!.provisional).toBeUndefined();
    const file = await loadFindings(findingsPath(dir, 'hours'), 'hours');
    expect(file!.findings.filter((x) => x.law === 'L2').every((x) => x.provisional === undefined)).toBe(true);
  });

  it('исправлено (DEMO_FIXED=4): находок нет', { timeout: 900_000 }, async () => {
    const d = await suiteCopy();
    const fe = await hoursEnv(d, await start([1, 2, 3, 4]));
    const lines: string[] = [];
    const r = await runExplore(hoursOpts(fe, [FACT], [], lines));
    expect(lines, lines.join('\n')).toContain('Отношения: 1 (отброшено 0)');
    expect(lines).toContain('Пробы: 1');
    expect(r.findings, JSON.stringify(r.findings)).toEqual([]);
    expect((await fileLaws(d)).find((l) => l.kind === 'relation')).toMatchObject({ status: 'draft' });
  });
});
