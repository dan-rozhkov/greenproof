import { describe, it, expect } from 'vitest';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildFileIndex } from '../src/code-tools.js';
import type { CodeEvidence } from '../src/code-evidence.js';
import type { z } from 'zod';
import type { AreaContext } from '../src/context.js';
import type { Law } from '../src/laws.js';
import type { ModelClient } from '../src/model.js';
import type { Locator, Observation, Step } from '../src/observe.js';
import { draftRelations, isZero, loadSpec, relationFields, RELATIONS_SYSTEM_PROMPT, type PlayedRec } from '../src/relations-draft.js';
import { MAX_RELATIONS } from '../src/relation.js';

const DOC = 'Hours are entered as decimal hours (2.5) or as h:mm.\nThey are shown in the list as h:mm.';
const ctx: AreaContext = {
  tests: [], source: [], walk: { pages: [], responses: [] }, truncated: [], sources: ['hints', 'walk:/tasks'],
  spec: [{ file: 'docs/hours.md', kind: 'doc', fields: ['hours'], text: DOC }],
};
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

// Fake expected outputs: every probe value (one `shown` per `same` group) plus the story value 3.4.
const expectFor = (probes: { same?: string[]; values?: string[] }[]) => [
  { value: '3.4', shown: '3:24' },
  ...probes.flatMap((p, i) => [...(p.same ?? []).map((v) => ({ value: v, shown: `g${i}` })), ...(p.values ?? []).map((v) => ({ value: v, shown: `v${v}` }))]),
].filter((e, i, all) => all.findIndex((x) => x.value === e.value) === i);

const rel = (o: Record<string, unknown> = {}) => {
  const probes = (o.probes as { same?: string[]; values?: string[] }[] | undefined) ?? [{ same: ['3.40', '3:24'] }, { values: ['0', '0.1'] }];
  return {
    text: 'Введённое время показывается как ч:мм',
    input: { story: 'S1', step: 1 },
    rule: 'десятичные часы в ч:мм',
    output: 'столбец времени в списке',
    probes,
    examples: ['2.5 → 2:30'],
    expect: expectFor(probes),
    source: 'docs/hours.md',
    evidence: 'Hours are entered as decimal hours (2.5) or as h:mm.',
    conflicts: [],
    ...o,
  };
};

function run(relations: unknown[], played = [rec('S1', '3.4'), rec('S2', '3.4'), rec('S3', 'x', false)], laws: Law[] = [], capture?: { payload?: any; system?: string; purpose?: string; calls?: number }, context: AreaContext = ctx, code?: Parameters<typeof draftRelations>[6]) {
  const model: ModelClient = {
    spentUsd: 0, charge() {}, exhausted: () => false,
    async generate<T>(req: { schema: z.ZodType<T>; payload: unknown; system: string; purpose: string }) {
      if (capture) capture.calls = (capture.calls ?? 0) + 1;
      if (capture) Object.assign(capture, { payload: req.payload, system: req.system, purpose: req.purpose });
      return req.schema.parse({ relations });
    },
  };
  return draftRelations(context, laws, played, model, 'tasks', ['sekret'], code);
}

describe('isZero', () => {
  it('matches zero in number and time notations only', () => {
    expect(['0', '-0', '0.00', '0,0', '0:00', '00:00:00', ' 0 '].every(isZero)).toBe(true);
    expect(['0.1', '10', '0:01', '1:00', '', 'zero'].some(isZero)).toBe(false);
  });
});

describe('draftRelations', () => {
  it('expect: keeps probe and story values, drops others; mismatch and empty tables drop the relation', async () => {
    const expect_ = [
      { value: '1.5', shown: '1:30' }, { value: '1,5', shown: '1:30' }, { value: '8.2', shown: '8:12' },
      { value: '8.20', shown: '8:12' }, { value: '99', shown: '99:00' },
    ];
    const probes = [{ same: ['1.5', '1,5'] }, { values: ['8.2'] }];
    const played = [rec('S1', '8.20'), rec('S2', '8.20')];
    const ok = await run([rel({ probes, expect: expect_ })], played);
    expect(ok.drafts[0]!.expect).toEqual(expect_.slice(0, 4));
    const bad = await run([rel({ probes, expect: [{ value: '1.5', shown: '1:30' }, { value: '1,5', shown: '1:50' }] })], played);
    expect(bad.drafts).toHaveLength(0);
    expect(bad.dropped[0]!.reason).toBe('expect-mismatch');
    const none = await run([rel({ probes, expect: [{ value: '99', shown: '99:00' }] })], played);
    expect(none.dropped[0]!.reason).toBe('no-expect');
  });

  it('expect: of a story with several fills before the save only the last value is allowed', async () => {
    const two = rec('S1', '8');
    two.story.steps.splice(2, 0, { kind: 'fill', locator: hours, value: '8.2' } as Step);
    two.recorded.steps.splice(2, 0, { kind: 'fill', locator: hours, value: '8.2' } as Step);
    two.recorded.observations.splice(2, 0, obs('/tasks'));
    const probes = [{ values: ['1.5'] }];
    const r = await run([rel({ probes, expect: [{ value: '8', shown: '8:00' }, { value: '8.2', shown: '8:12' }, { value: '1.5', shown: '1:30' }] })], [two, rec('S2', '8.2')]);
    expect(r.drafts[0]!.expect).toEqual([{ value: '8.2', shown: '8:12' }, { value: '1.5', shown: '1:30' }]);
  });

  it('drops zero probes: zero often means "not set", the rule says nothing about it', async () => {
    const { drafts } = await run([rel({ probes: [{ same: ['0', '0:00'] }, { values: ['0.1', '0,00', '8.2'] }] })]);
    expect(drafts[0]!.probes).toEqual([{ values: ['0.1', '8.2'] }]);
    expect(drafts[0]!.expect?.some((e) => e.value === '0' || e.value === '0:00')).toBe(false);
  });
  it('вход копируется из шага', async () => {
    const { drafts } = await run([rel()]);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ kind: 'relation', input: { page: '/tasks', locator: hours }, stories: ['S1', 'S2'] });
  });
  it('шаг не fill/select или нет истории — input-not-observed; поле без сохранения — no-save', async () => {
    const { dropped } = await run([rel({ input: { story: 'S1', step: 2 } }), rel({ text: 'b', input: { story: 'S9', step: 1 } }), rel({ text: 'c', input: { story: 'S3', step: 1 } })]);
    expect(dropped.map((d) => d.reason)).toEqual(['input-not-observed', 'input-not-observed', 'no-save']);
  });
  it('source: domain and unknown names are source-not-in-context; the draft keeps source and evidence', async () => {
    const { drafts, dropped } = await run([rel(), rel({ text: 'b', rule: 'r2', source: 'zzz' }), rel({ text: 'c', rule: 'r3', source: 'domain' })]);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ source: 'docs/hours.md', evidence: 'Hours are entered as decimal hours (2.5) or as h:mm.' });
    expect(dropped).toEqual([{ text: 'b', reason: 'source-not-in-context' }, { text: 'c', reason: 'source-not-in-context' }]);
  });
  it('evidence must be a substring of the named source after whitespace collapse (case-sensitive)', async () => {
    const multi = await run([rel({ evidence: 'decimal hours (2.5) or as h:mm.\n  They are   shown in the list' })]);
    expect(multi.drafts).toHaveLength(1);
    const bad = await run([
      rel({ text: 'a', evidence: 'hours are entered as decimal hours' }),
      rel({ text: 'b', rule: 'r2', evidence: 'Hours are entered as whole minutes' }),
    ]);
    expect(bad.drafts).toHaveLength(0);
    expect(bad.dropped.map((d) => d.reason)).toEqual(['evidence-not-in-source', 'evidence-not-in-source']);
  });
  it('evidence is checked against the named source only; tests and hints are sources, implementation files are not', async () => {
    const c: AreaContext = { ...ctx, spec: [], hints: 'Hours accept 3:24', tests: [{ file: 'a.spec.ts', text: "expect(parse('1.5')).toBe(5400)" }], source: [{ file: 'src/h.ts', text: 'const x = 1;' }] };
    const cap: { payload?: any } = {};
    const hints = await run([rel({ source: 'hints', evidence: 'Hours accept 3:24' })], undefined, [], cap, c);
    const test = await run([rel({ source: 'a.spec.ts', evidence: "expect(parse('1.5')).toBe(5400)" })], undefined, [], {}, c);
    const wrong = await run([rel({ source: 'a.spec.ts', evidence: 'Hours accept 3:24' })], undefined, [], {}, c);
    const impl = await run([rel({ source: 'src/h.ts', evidence: 'const x = 1;' })], undefined, [], {}, c);
    expect([hints.drafts.length, test.drafts.length, wrong.drafts.length, impl.drafts.length]).toEqual([1, 1, 0, 0]);
    expect(wrong.dropped).toEqual([{ text: rel().text, reason: 'evidence-not-in-source' }]);
    expect(impl.dropped.map((d) => d.reason)).toEqual(['source-not-in-context']);
    expect(cap.payload.sources).toEqual(['a.spec.ts', 'hints']);
    expect(cap.payload.source).toBeUndefined();
  });
  it('a placeholder locator takes its keywords from the control name in the page aria', async () => {
    const root = fileURLToPath(new URL('./fixtures/spec-repo', import.meta.url));
    const c: AreaContext = { ...ctx, spec: undefined, repoRoot: root };
    const r = rec('S1', '1.5', true, undefined, { kind: 'placeholder', value: '0:00' });
    r.recorded.observations[0]!.aria = '- main:\n  - textbox "Duration":\n    - /placeholder: 0:00';
    await run([], [r], [], {}, c);
    expect(c.spec!.map((e) => e.file)).toContain('tests/Utils/DurationTest.php');
  });
  it('rejects thin evidence: shorter than 12 characters or a single token', async () => {
    const c: AreaContext = { ...ctx, spec: [{ file: 'docs/hours.md', kind: 'doc', fields: [], text: 'Hours are entered as decimal hours.\nRoundingModeDefaultValue' }] };
    const r = await run([rel({ evidence: 'Hours' }), rel({ text: 'b', evidence: 'RoundingModeDefaultValue' }), rel({ text: 'c', evidence: 'Hours are entered as decimal hours.' })], undefined, [], {}, c);
    expect(r.dropped.map((d) => d.reason)).toEqual(['evidence-not-in-source', 'evidence-not-in-source']);
    expect(r.drafts).toHaveLength(1);
  });
  it('a placeholder takes its name from the parent control only', async () => {
    const root = fileURLToPath(new URL('./fixtures/spec-repo', import.meta.url));
    const c: AreaContext = { ...ctx, spec: undefined, repoRoot: root };
    const r = rec('S1', '1.5', true, undefined, { kind: 'placeholder', value: '0:00' });
    // the nearest line above with smaller indentation is the unnamed generic: the sibling "Duration" must not leak in
    r.recorded.observations[0]!.aria = '- main:\n  - textbox "Duration":\n  - generic:\n    - /placeholder: 0:00';
    await run([], [r], [], {}, c);
    expect(c.spec).toEqual([]);
  });
  it('openapi is sent and can be cited as a source', async () => {
    const c: AreaContext = { ...ctx, spec: [], openapi: 'paths:\n  /api/t:\n    description: seconds are stored as integers' };
    const cap: { payload?: any } = {};
    const r = await run([rel({ source: 'openapi', evidence: 'seconds are stored as integers' })], undefined, [], cap, c);
    expect(r.drafts).toHaveLength(1);
    expect(cap.payload.openapi).toContain('seconds are stored');
    expect(cap.payload.sources).toContain('openapi');
  });
  it('relationFields and loadSpec: relation laws alone (no drafting) fill ctx.spec, and a new field searches again', async () => {
    const root = fileURLToPath(new URL('./fixtures/spec-repo', import.meta.url));
    const law: Law = { id: 'L1', text: 't', status: 'draft', endpoints: [], observes: [], source: 's', kind: 'relation', rule: 'r', input: { page: '/', locator: { kind: 'role', role: 'textbox', name: 'Duration' } } };
    const c: AreaContext = { ...ctx, spec: undefined, repoRoot: root, truncated: [] };
    await loadSpec(c, relationFields([law], []));
    expect(c.spec!.map((e) => e.file)).toContain('tests/Utils/DurationTest.php');
    const before = c.spec;
    await loadSpec(c, relationFields([law], []));
    expect(c.spec).toBe(before);
    await loadSpec(c, [{ key: 'other', keywords: ['format'] }]);
    expect(c.spec).not.toBe(before);
    expect(c.specFields!.map((f) => f.key)).toContain('other');
  });
  it('no spec, tests, sources or hints: the model is not called', async () => {
    const cap: { calls?: number } = {};
    const r = await run([rel()], undefined, [], cap, { ...ctx, spec: [] });
    expect(r).toEqual({ drafts: [], dropped: [], skipped: 'no-spec' });
    expect(cap.calls).toBeUndefined();
  });
  it('spec is searched in the repo root for the input fields and stored on the context', async () => {
    const root = fileURLToPath(new URL('./fixtures/spec-repo', import.meta.url));
    const c: AreaContext = { ...ctx, spec: undefined, repoRoot: root };
    const cap: { payload?: any } = {};
    const played = [rec('S1', '1.5', true, undefined, { kind: 'role', role: 'textbox', name: 'Duration' })];
    await run([], played, [], cap, c);
    expect(c.spec![0]!.file).toBe('tests/Utils/DurationTest.php');
    expect(cap.payload.spec).toBe(c.spec);
    expect(cap.payload.sources).toContain('tests/Utils/DurationTest.php');
    expect(cap.payload.sources).not.toContain('domain');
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
    expect(cap.payload.spec).toEqual(ctx.spec);
  });
  it('пробы: дубли между группами убираются до обрезки; same из одного значения становится values', async () => {
    const { drafts } = await run([rel({ probes: [{ same: ['1', '2'] }, { values: ['1', '3', '4', '5', '6', '7', '8', '9'] }] })]);
    expect(drafts[0]!.probes).toEqual([{ same: ['1', '2'] }, { values: ['3', '4', '5', '6', '7', '8'] }]);
    const cut = await run([rel({ probes: [{ values: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] }, { same: ['x', 'y'] }] })]);
    expect(cut.drafts[0]!.probes).toEqual([{ values: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] }, { values: ['x'] }]);
  });
  it('probes: empty and blank values are dropped, so the laws file stays valid', async () => {
    const { drafts } = await run([rel({ probes: [{ same: ['1', ''] }, { values: ['', '  ', '7'] }, { values: [''] }] })]);
    expect(drafts[0]!.probes).toEqual([{ values: ['1'] }, { values: ['7'] }]);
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
  describe('with the code reader\'s evidence', () => {
    const lines = Array.from({ length: 60 }, (_, i) => `line number ${i + 1} of the hours doc`);
    async function setup() {
      const root = await mkdtemp(join(tmpdir(), 'gp-code-'));
      await writeFile(join(root, 'hours.md'), lines.join('\n'));
      const index = await buildFileIndex({ root });
      const evidence: CodeEvidence = {
        facts: [{ id: 'F1', about: 'hours', says: 'decimal', file: 'hours.md', line: 30, quote: lines[29]!, kind: 'doc' }],
        suspicions: [
          { id: 'S1', title: 'proven', where: 'x', field: 'Hours', input: '8.2', expected: '8:12', truth: ['F1'], steps: 's', confidence: 0.9 },
          { id: 'S2', title: 'unproven', where: 'x', truth: [], steps: 's', confidence: 0.1, unproven: true },
        ],
      };
      return { index, evidence };
    }
    const spec = [{ file: 'docs/other.md', kind: 'doc' as const, fields: ['hours'], text: DOC }];

    it('sends code facts and proven suspicions, takes no spec, and cites the fact file', async () => {
      const code = await setup();
      const root = fileURLToPath(new URL('./fixtures/spec-repo', import.meta.url));
      const c: AreaContext = { ...ctx, spec: undefined, repoRoot: root };
      const cap: { payload?: any } = {};
      const played = [rec('S1', '1.5', true, undefined, { kind: 'role', role: 'textbox', name: 'Duration' })];
      await run([], played, [], cap, c, code);
      expect(c.spec).toBeUndefined();
      expect(cap.payload.code.facts).toEqual(code.evidence.facts);
      expect(cap.payload.code.suspicions.map((s: { id: string }) => s.id)).toEqual(['S1']);
      expect(cap.payload.sources).toContain('hours.md');
      expect(cap.payload.sources).not.toContain('tests/Utils/DurationTest.php');
    });

    it('evidence within 6 lines of a fact quote is kept, one 20 lines away is dropped', async () => {
      const code = await setup();
      const c: AreaContext = { ...ctx, spec };
      const near = rel({ source: 'hours.md', evidence: lines[33]! });
      const far = rel({ source: 'hours.md', evidence: lines[49]!, text: 'Другое утверждение', rule: 'другое правило' });
      const r1 = await run([near], undefined, [], undefined, c, code);
      expect(r1.drafts.map((d) => d.source)).toEqual(['hours.md']);
      const r2 = await run([far], undefined, [], undefined, c, code);
      expect(r2.dropped).toEqual([{ text: 'Другое утверждение', reason: 'evidence-not-in-source' }]);
    });

    it.each([
      ['no facts at all', (e: CodeEvidence): CodeEvidence => ({ ...e, facts: [] })],
      ['no fact quotable from its file', (e: CodeEvidence): CodeEvidence => ({ ...e, facts: e.facts.map((f) => ({ ...f, quote: 'this text is not in the file' })) })],
    ])('%s: falls back to the spec search as without code', async (_name, edit) => {
      const code = await setup();
      const root = fileURLToPath(new URL('./fixtures/spec-repo', import.meta.url));
      const c: AreaContext = { ...ctx, spec: undefined, repoRoot: root };
      const cap: { payload?: any; calls?: number } = {};
      const played = [rec('S1', '1.5', true, undefined, { kind: 'role', role: 'textbox', name: 'Duration' })];
      await run([], played, [], cap, c, { ...code, evidence: edit(code.evidence) });
      expect(cap.calls).toBe(1);
      expect(c.spec![0]!.file).toBe('tests/Utils/DurationTest.php');
      expect('code' in cap.payload).toBe(false);
      expect(cap.payload.spec).toBe(c.spec);
      expect(cap.payload.sources).toContain('tests/Utils/DurationTest.php');
      expect(cap.payload.sources).not.toContain('hours.md');
    });

    it('without code there is no code key in the payload', async () => {
      const cap: { payload?: any } = {};
      await run([], undefined, [], cap);
      expect('code' in cap.payload).toBe(false);
    });
  });
  it('промпт', () => {
    for (const s of ['функция ввода', 'code.facts — выдержки', 'input — в probes.values', 'evidence', 'дословная цитата', 'не подгоняется', '8.2', 'которых источник не пробовал', 'любого статуса (принятые, черновые, отклонённые) не предлагай повторно и не перефразируй']) expect(RELATIONS_SYSTEM_PROMPT).toContain(s);
  });
});
