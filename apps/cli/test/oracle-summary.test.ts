import { describe, expect, it } from 'vitest';
import type { Law, OracleReport, ReportFinding } from '@greenproof/explore';
import { draftsNote, failOnHit, oracleSummary } from '../src/oracle-summary.js';

const report = (findings: ReportFinding[]): OracleReport => ({
  schemaVersion: 1,
  kind: 'oracle',
  area: 'tasks',
  replay: false,
  startedAt: '2026-12-06T00:00:00.000Z',
  finishedAt: '2026-12-06T00:01:00.000Z',
  durationMs: 60000,
  model: { id: 'm', spentUsd: 0, budgetUsd: 5, called: false, costKnown: false, spentTokens: 0, budgetTokens: 300000, warnings: [] },
  partial: false,
  degraded: [],
  laws: [],
  oracle: { built: true, attempts: 1, reused: false },
  blindLaws: [],
  stories: { total: 1, played: 1, notExecuted: [], oracleErrors: [] },
  findings,
  fixedFindings: [],
  counts: { known: 0, fixed: 0, regressed: 0 },
  context: { truncated: [] },
});

const finding = (id: string, provisional: boolean): ReportFinding => ({
  id,
  law: 'L1',
  story: 'S1',
  step: 1,
  expected: '3:24',
  actual: '3:23',
  facts: [],
  evidence: [],
  status: 'new',
  steps: [{ kind: 'goto', path: '/tasks' }],
  repeat: 'confirmed',
  suite: { kind: 'misses' },
  ...(provisional ? { provisional: true as const } : {}),
});

const rel = (id: string, status: Law['status']): Law => ({
  id, text: `t${id}`, status, kind: 'relation', endpoints: [], observes: [], source: 'domain',
  input: { page: '/tasks', locator: { kind: 'label', value: 'Hours' } }, rule: 'r', output: 'o',
});
const fact = (id: string, status: Law['status']): Law => ({ id, text: `f${id}`, status, endpoints: [], observes: [], source: 'hints' });

describe('сводка оракула в CLI', () => {
  it('предварительная находка помечена «закон не принят» и не валит --fail-on', () => {
    const r = report([finding('F1', true)]);
    const text = oracleSummary(r, 'out.html');
    expect(text).toContain('закон L1, закон не принят');
    expect(text).toContain('из них по непринятым законам 1');
    expect(failOnHit(r, 'new')).toBe(false);
    expect(failOnHit(r, 'any')).toBe(false);
    expect(failOnHit(report([finding('F1', true), finding('F2', false)]), 'new')).toBe(true);
    expect(oracleSummary(report([finding('F2', false)]), 'out.html')).not.toContain('закон не принят');
  });

  it('сообщение о черновиках: черновые отношения идут как предварительные', () => {
    expect(draftsNote([fact('L1', 'accepted'), fact('L2', 'draft')])).toContain('в работу идут только принятые законы');
    const note = draftsNote([fact('L1', 'accepted'), fact('L2', 'draft'), rel('L3', 'draft'), rel('L4', 'rejected')]);
    expect(note).toContain('черновые законы-отношения (1)');
    expect(note).toContain('предварительные');
  });
});
