import { describe, it, expect } from 'vitest';
import type { z } from 'zod';
import type { AreaContext } from '../src/context.js';
import type { Law } from '../src/laws.js';
import type { ModelClient } from '../src/model.js';
import type { Observation, Step } from '../src/observe.js';
import { draftRelations, RELATIONS_SYSTEM_PROMPT, type PlayedRec } from '../src/relations-draft.js';
import { MAX_RELATIONS } from '../src/relation.js';

const ctx: AreaContext = { tests: [], source: [], walk: { pages: [], responses: [] }, truncated: [], sources: ['hints', 'walk:/tasks'] };
const hours = { kind: 'label', value: 'Hours' } as const;
const obs = (path: string, net: Observation['net'] = [], aria = '- main'): Observation => ({ path, aria, net });
const save = [{ method: 'POST', path: '/api/t', status: 201, json: { seconds: 12240 } }];

function rec(id: string, value: string, withSave = true, agent?: string): PlayedRec {
  const steps: Step[] = [
    { kind: 'goto', path: '/tasks' },
    { kind: 'fill', locator: hours, value },
    { kind: 'click', role: 'button', name: 'Save' },
  ];
  return {
    story: { id, laws: [], steps, ...(agent ? { agent: { answer: agent } } : {}) },
    recorded: { steps, observations: [obs('/tasks'), obs('/tasks'), obs('/tasks', withSave ? save : [], '- cell "3:24"')] },
  };
}

const rel = (o: Record<string, unknown> = {}) => ({
  text: 'Введённое время показывается как ч:мм',
  input: { story: 'S1', step: 1 },
  rule: 'десятичные часы в ч:мм',
  output: 'столбец времени в списке',
  probes: [{ same: ['3.40', '3:24'] }, { values: ['0', '0.1'] }],
  examples: ['2.5 → 2:30'],
  source: 'domain',
  conflicts: [],
  ...o,
});

function run(relations: unknown[], played = [rec('S1', '3.4'), rec('S2', '3.4'), rec('S3', 'x', false)], laws: Law[] = [], capture?: { payload?: any; system?: string; purpose?: string }) {
  const model: ModelClient = {
    spentUsd: 0, charge() {}, exhausted: () => false,
    async generate<T>(req: { schema: z.ZodType<T>; payload: unknown; system: string; purpose: string }) {
      if (capture) Object.assign(capture, { payload: req.payload, system: req.system, purpose: req.purpose });
      return req.schema.parse({ relations });
    },
  };
  return draftRelations(ctx, laws, played, model, 'tasks', ['sekret']);
}

describe('draftRelations', () => {
  it('вход копируется из шага', async () => {
    const { drafts } = await run([rel()]);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ kind: 'relation', input: { page: '/tasks', locator: hours }, stories: ['S1', 'S2'] });
  });
  it('шаг не fill/select или нет истории — input-not-observed; поле без сохранения — no-save', async () => {
    const { dropped } = await run([rel({ input: { story: 'S1', step: 2 } }), rel({ text: 'b', input: { story: 'S9', step: 1 } }), rel({ text: 'c', input: { story: 'S3', step: 1 } })]);
    expect(dropped.map((d) => d.reason)).toEqual(['input-not-observed', 'input-not-observed', 'no-save']);
  });
  it('источник domain допустим, неизвестный — source-not-in-context', async () => {
    const { drafts, dropped } = await run([rel(), rel({ text: 'b', rule: 'r2', source: 'zzz' })]);
    expect(drafts).toHaveLength(1);
    expect(dropped).toEqual([{ text: 'b', reason: 'source-not-in-context' }]);
  });
  it('больше MAX_RELATIONS — over-limit; пробы сверх 8 обрезаются', async () => {
    const many = Array.from({ length: MAX_RELATIONS + 1 }, (_, i) => rel({ text: `t${i}`, rule: `r${i}` }));
    const r = await run(many);
    expect(r.dropped).toEqual([{ text: `t${MAX_RELATIONS}`, reason: 'over-limit' }]);
    const { drafts } = await run([rel({ probes: [{ same: ['1', '2', '3', '4', '5'] }, { values: ['6', '7', '8', '9', '10'] }] })]);
    expect(drafts[0]!.probes).toEqual([{ same: ['1', '2', '3', '4', '5'] }, { values: ['6', '7', '8'] }]);
  });
  it('дубликаты по тексту и по локатору с rule', async () => {
    const existing: Law = { id: 'L1', kind: 'relation', status: 'rejected', text: 'Старый', endpoints: [], observes: [], source: 'domain', input: { page: '/tasks', locator: hours }, rule: 'Десятичные часы в ч:мм', output: 'x' };
    const { drafts, dropped } = await run([rel({ text: 'старый', rule: 'z' }), rel({ text: 'новый' })], undefined, [existing]);
    expect(drafts).toHaveLength(0);
    expect(dropped.map((d) => d.reason)).toEqual(['duplicate', 'duplicate']);
  });
  it('conflicts только из id существующих фактов', async () => {
    const fact: Law = { id: 'L2', status: 'accepted', text: 'f', endpoints: [], observes: [], source: 'hints' };
    const { drafts } = await run([rel({ conflicts: ['L2', 'L99'] })], undefined, [fact]);
    expect(drafts[0]!.conflicts).toEqual(['L2']);
  });
  it('payload: заполнения, сохранение, после, ответ агента с маскировкой', async () => {
    const cap: { payload?: any; system?: string; purpose?: string } = {};
    await run([], [rec('S1', '3.4', true, 'видно sekret 8:11'), rec('S3', 'x', false)], [], cap);
    expect(cap.purpose).toBe('relations-tasks');
    expect(cap.payload.stories).toHaveLength(1);
    expect(cap.payload.stories[0]).toMatchObject({
      id: 'S1', save: 2,
      fills: [{ step: 1, locator: hours, value: '3.4', path: '/tasks' }],
      after: { aria: '- cell "3:24"', responses: [{ method: 'POST', path: '/api/t' }] },
      agent: { answer: 'видно *** 8:11' },
    });
    expect(cap.payload.sources).toContain('domain');
  });
  it('промпт', () => {
    for (const s of ['функция ввода', 'domain', 'не подгоняется', '0.1']) expect(RELATIONS_SYSTEM_PROMPT).toContain(s);
  });
});
