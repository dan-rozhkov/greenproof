import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadStories, saveStory } from '../src/explore.js';
import type { Law } from '../src/laws.js';
import type { Observation, Step } from '../src/observe.js';
import type { Story } from '../src/player.js';
import { MAX_PROBES_PER_LAW, expectedShown, inputCorruptions, inputFills, locatorKey, probeSeqSeed, probeStories, saveIndex } from '../src/relation.js';

const loc = { kind: 'label', value: 'Hours' } as const;
const obs = (net: Observation['net'] = [], aria = ''): Observation => ({ path: '/hours', aria, net });
const post = (status: number) => [{ method: 'POST', path: '/api/t', status }];
const fill = (value: string): Step => ({ kind: 'fill', locator: loc, value });
const save: Step = { kind: 'click', role: 'button', name: 'Save' };
const law = (probes: Law['probes'], extra: Partial<Law> = {}): Law => ({
  id: 'L1', text: 't', status: 'draft', endpoints: [], observes: [], source: 's', kind: 'relation',
  input: { page: '/hours', locator: loc }, probes, ...extra,
});
const rec = (value = '3.40') => ({
  steps: [{ kind: 'goto', path: '/hours' }, fill(value), save, fill('3:24'), save] as Step[],
  observations: [obs(), obs(), obs(post(201)), obs(), obs(post(201))],
});
const story = (r: ReturnType<typeof rec>): Story => ({ id: 'S1', laws: [], steps: r.steps });
let n = 0;
const opts = (extra = {}) => ({ reset: true, nextId: () => `P${++n}`, max: 10, ...extra });

describe('relation helpers', () => {
  it('locatorKey: role/name и locator role дают один ключ', () => {
    const a = locatorKey({ kind: 'click', role: 'button', name: 'Save' });
    const b = locatorKey({ kind: 'click', locator: { kind: 'role', name: 'Save', role: 'button' } });
    expect(a).toBe(b);
    expect(locatorKey({ kind: 'goto', path: '/' })).toBeUndefined();
  });

  it('saveIndex: POST 201 — сохранение; POST 422 — нет; GET — нет', () => {
    const s: Step[] = [fill('1'), save];
    expect(saveIndex(s, [obs(), obs(post(201))], 0)).toBe(1);
    expect(saveIndex(s, [obs(), obs(post(422))], 0)).toBeUndefined();
    expect(saveIndex(s, [obs(), obs([{ method: 'GET', path: '/x', status: 200 }])], 0)).toBeUndefined();
  });

  it('inputFills: только до первого сохранения', () => {
    expect(inputFills(law([]), rec())).toEqual({ fills: [1], save: 2 });
    expect(inputFills(law([]), { steps: [fill('1')], observations: [obs()] })).toBeUndefined();
  });

  it('probeStories: подмена значения', () => {
    const r = rec();
    const res = probeStories(law([{ same: ['3.40', '3:24'] }, { values: ['1.15'] }]), [{ story: story(r), recorded: r }], opts());
    expect(res.map((s) => s.probe?.value)).toEqual(['3:24', '1.15']);
    expect(res[0]!.probe).toEqual({ law: 'L1', of: 'S1', value: '3:24' });
    expect(res[0]!.laws).toEqual(['L1']);
    expect(res[0]!.steps[1]).toEqual(fill('3:24'));
    expect(res[0]!.steps[0]).toEqual(r.steps[0]);
    expect(res[0]!.steps.slice(2)).toEqual(r.steps.slice(2));
    expect(r.steps[1]).toEqual(fill('3.40'));
  });

  it('probeStories: группа без исходного значения тоже проигрывается', () => {
    const r = rec('2:30');
    const res = probeStories(law([{ same: ['3.40', '3:24'] }]), [{ story: story(r), recorded: r }], opts());
    expect(res.map((s) => s.probe?.value)).toEqual(['3.40', '3:24']);
  });

  it('probeStories: без reset — суффикс', () => {
    const other = (v: string): Step => ({ kind: 'fill', role: 'textbox', name: 'x', value: v });
    const r = { steps: [other('gp-1 задача'), other('2026-12-06'), other('42'), fill('3.40'), save], observations: [obs(), obs(), obs(), obs(), obs(post(201))] };
    const l = law([{ values: ['1.15'] }]);
    const v = (s: Story) => s.steps.map((x) => ('value' in x ? x.value : ''));
    expect(v(probeStories(l, [{ story: story(r), recorded: r }], opts({ reset: false }))[0]!)).toEqual(['gp-1 задача p1', '2026-12-06', '42', '1.15', '']);
    expect(v(probeStories(l, [{ story: story(r), recorded: r }], opts())[0]!)[0]).toBe('gp-1 задача');
  });

  it('probeStories: select — только вариант из списка', () => {
    const sel: Step = { kind: 'select', locator: loc, value: 'A' };
    const r = { steps: [{ kind: 'goto', path: '/hours' }, sel, save] as Step[], observations: [obs([], '- option "A"\n- option "B"'), obs(), obs(post(200))] };
    const res = probeStories(law([{ values: ['B', 'C'] }]), [{ story: story(r), recorded: r }], opts());
    expect(res).toHaveLength(1);
    expect(res[0]!.probe?.value).toBe('B');
  });

  it('probeStories: лимиты max и MAX_PROBES_PER_LAW', () => {
    const r = rec();
    const many = Array.from({ length: 20 }, (_, i) => `v${i}`);
    const l = law([{ values: many }]);
    expect(probeStories(l, [{ story: story(r), recorded: r }], opts({ max: 3 }))).toHaveLength(3);
    expect(probeStories(l, [{ story: story(r), recorded: r }], opts())).toHaveLength(MAX_PROBES_PER_LAW);
  });

  it('probeStories: сквозной счётчик суффикса', () => {
    const other: Step = { kind: 'fill', role: 'textbox', name: 'x', value: 'abc' };
    const r = { steps: [other, fill('3.40'), save], observations: [obs(), obs(), obs(post(201))] };
    let c = 0;
    const o = opts({ reset: false, nextSeq: () => ++c });
    const val = (st: Story) => (st.steps[0] as { value: string }).value;
    const a = probeStories(law([{ values: ['1', '2'] }]), [{ story: story(r), recorded: r }], o);
    const b = probeStories(law([{ values: ['3'] }]), [{ story: story(r), recorded: r }], o);
    expect([...a, ...b].map(val)).toEqual(['abc p1', 'abc p2', 'abc p3']);
  });

  it('inputCorruptions: значения других same-групп', () => {
    const r = rec();
    const res = inputCorruptions(law([{ same: ['3.40', '3:24'] }, { same: ['1.15', '1:09'] }]), r);
    expect((res[0]![1] as { value: string }).value).toBe('1.15');
  });

  it('inputCorruptions: значение другой группы', () => {
    const r = rec();
    const a = inputCorruptions(law([{ same: ['3.40', '3:24'] }, { values: ['1.15'] }]), r);
    expect(a.some((s) => (s[1] as { value: string }).value === '1.15')).toBe(true);
    expect(a.length).toBeLessThanOrEqual(3);
    const b = inputCorruptions(law([]), r);
    expect((b[0]![1] as { value: string }).value).toBe('4.40');
  });
});

describe('expect table', () => {
  const r = rec();
  const src = [{ story: story(r), recorded: r }];
  it('probeStories plays only values with an entry when law.expect is set', () => {
    const probes = [{ values: ['8.2', '0.1', '5'] }];
    const withExpect = probeStories(law(probes, { expect: [{ value: '8.2', shown: '8:12' }, { value: ' 5 ', shown: '5:00' }] }), src, opts());
    expect(withExpect.map((s) => s.probe!.value)).toEqual(['8.2', '5']);
    expect(probeStories(law(probes), src, opts()).map((s) => s.probe!.value)).toEqual(['8.2', '0.1', '5']);
  });
  it('expectedShown matches trimmed values exactly', () => {
    const l = law(undefined, { expect: [{ value: '8.2', shown: '8:12' }] });
    expect(expectedShown(l, ' 8.2 ')).toBe('8:12');
    expect(expectedShown(l, '8.20')).toBeUndefined();
    expect(expectedShown(law(undefined), '8.2')).toBeUndefined();
  });
});

describe('probeSeqSeed', () => {
  const probe = (id: string, values: string[]): Story => ({
    id, laws: ['L1'], probe: { law: 'L1', of: 'S1', value: '1' },
    steps: values.map((value) => ({ kind: 'fill', locator: { kind: 'label', value: 'Name' }, value }) as Step),
  });
  it('highest p<n> suffix in probe fill values, fallback: probe count', () => {
    expect(probeSeqSeed([])).toBe(0);
    expect(probeSeqSeed([probe('S2', ['Task']), probe('S3', ['Task'])])).toBe(2);
    expect(probeSeqSeed([probe('S2', ['Task p7']), probe('S3', ['Task p3', 'x'])])).toBe(7);
    // non-probe stories are ignored
    expect(probeSeqSeed([{ ...probe('S4', ['Task p40']), probe: undefined }, probe('S5', ['Task p2'])])).toBe(2);
  });
});

describe('story with agent and probe', () => {
  it('saveStory -> loadStories keeps agent and probe', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gp-story-'));
    try {
      const s: Story = {
        id: 'S1', laws: ['L1'], steps: [{ kind: 'goto', path: '/hours' }],
        agent: { answer: 'saved 3:24' }, probe: { law: 'L1', of: 'S2', value: '1.5' },
      };
      await saveStory(dir, 'hours', s);
      expect(await loadStories(dir, 'hours')).toEqual([s]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
