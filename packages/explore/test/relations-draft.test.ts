import { describe, it, expect } from 'vitest';
import type { z } from 'zod';
import type { AreaContext } from '../src/context.js';
import type { Law } from '../src/laws.js';
import type { ModelClient } from '../src/model.js';
import type { Locator, Observation, Step } from '../src/observe.js';
import { draftRelations, RELATIONS_SYSTEM_PROMPT, type PlayedRec } from '../src/relations-draft.js';
import { MAX_RELATIONS } from '../src/relation.js';

const ctx: AreaContext = { tests: [], source: [], walk: { pages: [], responses: [] }, truncated: [], sources: ['hints', 'walk:/tasks'] };
const hours = { kind: 'label', value: 'Hours' } as const;
const obs = (path: string, net: Observation['net'] = [], aria = '- main'): Observation => ({ path, aria, net });
const save = [{ method: 'POST', path: '/api/t', status: 201, json: { seconds: 12240 } }];

function rec(id: string, value: string, withSave = true, agent?: string, locator: Locator = hours): PlayedRec {
  const steps: Step[] = [
    { kind: 'goto', path: '/tasks' },
    { kind: 'fill', locator, value },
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
    // one draft per field: each relation reads its own field
    const fields = Array.from({ length: MAX_RELATIONS + 1 }, (_, i) => rec(`F${i}`, '1', true, undefined, { kind: 'label', value: `Field${i}` }));
    const many = Array.from({ length: MAX_RELATIONS + 1 }, (_, i) => rel({ text: `t${i}`, rule: `r${i}`, input: { story: `F${i}`, step: 1 } }));
    const bad = [rel({ text: 'b1', input: { story: 'S9', step: 1 } }), rel({ text: 'b2', input: { story: 'S9', step: 1 } })];
    const r = await run([...bad, ...many], fields);
    expect(r.drafts).toHaveLength(MAX_RELATIONS);
    expect(r.dropped.filter((d) => d.reason === 'over-limit')).toEqual([{ text: `t${MAX_RELATIONS}`, reason: 'over-limit' }]);
    expect(r.dropped.filter((d) => d.reason === 'input-not-observed')).toHaveLength(2);
    const { drafts } = await run([rel({ probes: [{ same: ['1', '2', '3', '4', '5'] }, { values: ['6', '7', '8', '9', '10'] }] })]);
    expect(drafts[0]!.probes).toEqual([{ same: ['1', '2', '3', '4', '5'] }, { values: ['6', '7', '8'] }]);
  });
  it('дубликаты по тексту и по локатору с rule', async () => {
    const existing: Law = { id: 'L1', kind: 'relation', status: 'rejected', text: 'Старый', endpoints: [], observes: [], source: 'domain', input: { page: '/tasks', locator: hours }, rule: 'Десятичные часы в ч:мм', output: 'x' };
    const { drafts, dropped } = await run([rel({ text: 'старый', rule: 'z' }), rel({ text: 'новый' })], undefined, [existing]);
    expect(drafts).toHaveLength(0);
    expect(dropped.map((d) => d.reason)).toEqual(['duplicate', 'duplicate']);
  });
  it('одно черновое отношение на поле: перефразированное правило для поля с черновиком — duplicate', async () => {
    const draft: Law = { id: 'L1', kind: 'relation', status: 'draft', text: 'Часы показываются как ч:мм', endpoints: [], observes: [], source: 'domain', input: { page: '/tasks', locator: hours }, rule: 'часы в ч:мм', output: 'x' };
    const { drafts, dropped } = await run([rel({ text: 'Время из часов в формат ч:мм', rule: 'переводит дробные часы в часы и минуты' })], undefined, [draft]);
    expect(drafts).toHaveLength(0);
    expect(dropped.map((d) => d.reason)).toEqual(['duplicate']);
    // within one answer too: the second relation for the same field is a duplicate
    const one = await run([rel(), rel({ text: 'другое', rule: 'округляет до минут' })]);
    expect(one.drafts).toHaveLength(1);
    expect(one.dropped.map((d) => d.reason)).toEqual(['duplicate']);
    // an accepted relation of the field does not block a new draft with another rule
    const accepted = await run([rel({ text: 'другое', rule: 'округляет до минут' })], undefined, [{ ...draft, status: 'accepted' }]);
    expect(accepted.drafts).toHaveLength(1);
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
  it('пробы: дубли между группами убираются до обрезки; same из одного значения становится values', async () => {
    const { drafts } = await run([rel({ probes: [{ same: ['1', '2'] }, { values: ['1', '3', '4', '5', '6', '7', '8', '9'] }] })]);
    expect(drafts[0]!.probes).toEqual([{ same: ['1', '2'] }, { values: ['3', '4', '5', '6', '7', '8'] }]);
    const cut = await run([rel({ probes: [{ values: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] }, { same: ['x', 'y'] }] })]);
    expect(cut.drafts[0]!.probes).toEqual([{ values: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] }, { values: ['x'] }]);
  });
  it('probes: empty and blank values are dropped, so the laws file stays valid', async () => {
    const { drafts } = await run([rel({ probes: [{ same: ['1', ''] }, { values: ['', '  ', '0'] }, { values: [''] }] })]);
    expect(drafts[0]!.probes).toEqual([{ values: ['1'] }, { values: ['0'] }]);
  });
  it('payload: не больше 12 историй, каждое поле представлено; только не-GET ответы; laws без черновых и отклонённых фактов', async () => {
    const mk = (id: string, label: string): PlayedRec => {
      const r = rec(id, '1');
      const loc = { kind: 'label', value: label } as const;
      (r.recorded.steps[1] as any).locator = loc;
      r.recorded.observations[2]!.net = [...save, { method: 'GET', path: '/api/g', status: 200, json: { a: 1 } }];
      return r;
    };
    const played = [...Array.from({ length: 18 }, (_, i) => mk(`A${i}`, 'F0')), mk('B1', 'F1'), mk('B2', 'F2')];
    const laws: Law[] = [
      { id: 'L1', status: 'accepted', text: 'a', endpoints: [], observes: [], source: 'hints' },
      { id: 'L2', status: 'draft', text: 'd', endpoints: [], observes: [], source: 'hints' },
      { id: 'L3', status: 'rejected', text: 'r', endpoints: [], observes: [], source: 'hints' },
      { id: 'L4', status: 'rejected', kind: 'relation', text: 'rr', endpoints: [], observes: [], source: 'domain', input: { page: '/', locator: hours }, rule: 'x', output: 'y' },
    ];
    const cap: { payload?: any } = {};
    await run([], played, laws, cap);
    const ids = cap.payload.stories.map((s: any) => s.id);
    expect(ids).toHaveLength(12);
    expect(ids).toEqual(expect.arrayContaining(['A0', 'B1', 'B2']));
    expect(cap.payload.stories[0].after.responses).toHaveLength(1);
    expect(cap.payload.laws.map((l: any) => l.id)).toEqual(['L1', 'L4']);
    const withConflicts = await run([rel({ conflicts: ['L1', 'L2', 'L3'] })], undefined, laws);
    expect(withConflicts.drafts[0]!.conflicts).toEqual(['L1']);
  });
  it('payload: секрет в значении ввода и в ответе сохранения маскируется', async () => {
    const r = rec('S1', 'sekret');
    r.recorded.observations[2]!.net = [{ method: 'POST', path: '/api/t', status: 201, json: { token: 'sekret' } }];
    const cap: { payload?: any } = {};
    await run([], [r], [], cap);
    expect(JSON.stringify(cap.payload.stories)).not.toContain('sekret');
  });
  it('промпт', () => {
    for (const s of ['функция ввода', 'domain', 'не подгоняется', '0.1', 'любого статуса (принятые, черновые, отклонённые) не предлагай повторно и не перефразируй']) expect(RELATIONS_SYSTEM_PROMPT).toContain(s);
  });
});
