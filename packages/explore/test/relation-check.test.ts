import { describe, expect, it } from 'vitest';
import type { Law } from '../src/laws.js';
import type { Observation, Step } from '../src/observe.js';
import { relationViolations, withRelations } from '../src/relation-check.js';

const loc = { kind: 'placeholder', value: '0:00' } as const;
const law = (over: Partial<Law> = {}): Law => ({
  id: 'L7',
  text: 'Duration is shown as h:mm',
  status: 'draft',
  kind: 'relation',
  endpoints: [],
  observes: [],
  source: 'relation',
  input: { page: '/en/timesheet', locator: loc },
  expect: [{ value: '8.2', shown: '8:12' }, { value: '1.5', shown: '1:30' }],
  ...over,
});
const obs = (aria: string, net: Observation['net'] = []): Observation => ({ path: '/en/timesheet', aria, net });
const POST: Observation['net'] = [{ method: 'POST', path: '/en/timesheet/create', status: 302 }];
const rec = (value: string, before: string, after: string, net = POST): { steps: Step[]; observations: Observation[] } => ({
  steps: [
    { kind: 'goto', path: '/en/timesheet' },
    { kind: 'fill', locator: loc, value },
    { kind: 'click', locator: { kind: 'role', role: 'button', name: 'Save' } },
  ] as Step[],
  observations: [obs(before), obs(before), obs(after, net)],
});

describe('relationViolations', () => {
  it('reports what the screen shows in place of the expected text', () => {
    const r = rec('8.2', '- row "x"', '- row "x"\n- gridcell "8:11"');
    expect(relationViolations(law(), r)).toEqual([
      {
        law: 'L7',
        expected: '8:12',
        actual: '8:11',
        facts: [{ kind: 'screen', role: 'gridcell', name: '8:11', expected: '8:12', actual: '8:11' }],
        evidence: ['POST /en/timesheet/create'],
        step: 2,
      },
    ]);
  });

  it('is silent when the expected text appears after the save', () => {
    expect(relationViolations(law(), rec('8.2', '- row "x"', '- gridcell "8:12"'))).toEqual([]);
  });

  it('does not take 18:12 or 8:120 for 8:12', () => {
    expect(relationViolations(law(), rec('8.2', '- row "x"', '- gridcell "18:12"\n- gridcell "8:120"'))).toHaveLength(1);
  });

  it('sentence punctuation does not block a match, a number continuing through it does', () => {
    const ok = (aria: string): number => relationViolations(law(), rec('8.2', '- row "x"', aria)).length;
    expect(ok('- text "Итого 8:12."')).toBe(0);
    expect(ok('- text "8:12, 1:30"')).toBe(0);
    expect(ok('- text ",8:12"')).toBe(0);
    expect(ok('- text "8:12.5"')).toBe(1);
    expect(ok('- text "1.8:12"')).toBe(1);
    expect(ok('- text "18:12"')).toBe(1);
    expect(ok('- text "8:120"')).toBe(1);
  });

  it('counts growth: a token already on the screen before the fill does not count', () => {
    const before = '- gridcell "1:30"';
    expect(relationViolations(law(), rec('1.5', before, '- gridcell "1:30"\n- gridcell "1:30"'))).toEqual([]);
    const v = relationViolations(law(), rec('1.5', before, '- gridcell "1:30"\n- gridcell "1:18"'));
    expect(v).toHaveLength(1);
    expect(v[0]!.actual).toBe('1:18');
  });

  it('says nothing is visible when no token of the same shape grew', () => {
    const v = relationViolations(law(), rec('8.2', '- row "x"', '- row "x"'));
    expect(v[0]).toMatchObject({ actual: 'не видно на экране', facts: [{ kind: 'screen', role: 'text' }] });
  });

  it('is silent without a table entry, without a save, or without a table', () => {
    expect(relationViolations(law(), rec('9.9', '', '- gridcell "9:54"'))).toEqual([]);
    expect(relationViolations(law(), rec('8.2', '', '- gridcell "8:11"', []))).toEqual([]);
    expect(relationViolations(law({ expect: undefined }), rec('8.2', '', '- gridcell "8:11"'))).toEqual([]);
  });
});

describe('withRelations', () => {
  it('keeps relations with an input and a table, and replaces an earlier list', () => {
    const o = withRelations({ script: 's' }, [law(), law({ id: 'L8', expect: [] }), law({ id: 'L9', kind: 'fact' as never, expect: undefined })]);
    expect(o.relations?.map((l) => l.id)).toEqual(['L7']);
    expect(withRelations(o, []).relations).toBeUndefined();
  });

  it('checks the value of the last fill before the save, not the first', () => {
    const r = rec('8', '- row "x"', '- gridcell "8:12"');
    r.steps.splice(2, 0, { kind: 'fill', locator: loc, value: '8.2' } as Step);
    r.observations.splice(2, 0, obs('- row "x"'));
    const l = law({ expect: [{ value: '8', shown: '8:00' }, { value: '8.2', shown: '8:12' }] });
    expect(relationViolations(l, r)).toEqual([]);
    // the first fill's text on screen is not enough: the saved value is the last one
    r.observations[3] = obs('- gridcell "8:00"', POST);
    expect(relationViolations(l, r)).toHaveLength(1);
  });
});
