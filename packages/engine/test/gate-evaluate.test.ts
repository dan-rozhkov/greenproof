import { describe, it, expect } from 'vitest';
import { evaluateGate, needsRun, SUMMARY_LIMIT } from '../src/gate/evaluate.js';
import type { GatePolicy } from '../src/gate/policy.js';
import type { Report, TestReport } from '../src/report/model.js';

const policy = (over: Partial<GatePolicy> = {}): GatePolicy => ({
  stand: 'deployment',
  wait_minutes: 30,
  fail_on: ['harmful', 'catches_nothing'],
  min_strength: null,
  ...over,
});

function test(file: string, name: string, verdict: TestReport['verdict'], value: number | null = null, extra: Partial<TestReport> = {}): TestReport {
  const applicable = value === null ? 0 : 10;
  return {
    id: `${file}::${name}`,
    file,
    name,
    baseline: 'passed',
    verdict,
    score: { caught: value === null ? 0 : Math.round(value * 10), accidental: 0, applicable, value },
    visited: [],
    ...extra,
  };
}

function report(tests: TestReport[], over: Partial<Report> = {}): Report {
  return {
    schemaVersion: 1,
    catalogVersion: 'x',
    startedAt: '',
    finishedAt: '',
    durationMs: 0,
    config: { command: 'c', mode: 'both', base_url: 'https://pr-42.preview.example.com' },
    degraded: [],
    partial: false,
    sensitivity: { status: 'available' },
    budget: { limitMinutes: 60, usedMinutes: 1 },
    signals: [],
    tests,
    corruptions: [],
    attempts: [],
    summary: { tests: tests.length, harmful: 0, catchesNothing: 0, uncaughtCorruptions: [] },
    ...over,
  };
}

const input = (files: string[], base: Record<string, string | null> = {}) => ({ changedFiles: files, baseSources: Object.fromEntries(files.map((f) => [f, base[f] ?? null])) });
const F = 'e2e/checkout.spec.ts';

describe('evaluateGate', () => {
  it('сильный новый тест — success', () => {
    const r = evaluateGate(report([test('checkout.spec.ts', 'ok', 'strong', 0.9)]), policy(), input([F]));
    expect(r.conclusion).toBe('success');
    expect(r.summaryMarkdown).toContain('сильный');
    expect(r.summaryMarkdown).toContain('https://pr-42.preview.example.com');
  });

  it('новый catches_nothing — failure, в сводке тест и вердикт', () => {
    const r = evaluateGate(report([test('checkout.spec.ts', 'url only', 'catches_nothing', 0)]), policy(), input([F]));
    expect(r.conclusion).toBe('failure');
    expect(r.title).toBe('1 из 1 новых тестов ничего не ловят');
    expect(r.summaryMarkdown).toContain('url only');
    expect(r.summaryMarkdown).toContain('ничего не ловит');
  });

  it('старый catches_nothing (заголовок есть в базе) — success, «был до PR»', () => {
    const r = evaluateGate(
      report([test('checkout.spec.ts', 'old weak', 'catches_nothing', 0), test('checkout.spec.ts', 'new good', 'strong', 1)]),
      policy(),
      input([F], { [F]: "test('old weak', ...)" }),
    );
    expect(r.conclusion).toBe('success');
    expect(r.summaryMarkdown).toContain('был до PR');
  });

  it('min_strength 0.7 и новый тест 0.5 — failure', () => {
    const r = evaluateGate(report([test('checkout.spec.ts', 'mid', 'partial', 0.5)]), policy({ min_strength: 0.7 }), input([F]));
    expect(r.conclusion).toBe('failure');
    expect(evaluateGate(report([test('checkout.spec.ts', 'mid', 'partial', 0.5)]), policy(), input([F])).conclusion).toBe('success');
  });

  it('partial + нарушение — failure; partial без нарушения — neutral', () => {
    const bad = report([test('checkout.spec.ts', 'x', 'catches_nothing', 0)], { partial: true });
    expect(evaluateGate(bad, policy(), input([F])).conclusion).toBe('failure');
    const ok = report([test('checkout.spec.ts', 'x', 'strong', 1)], { partial: true });
    const r = evaluateGate(ok, policy(), input([F]));
    expect(r.conclusion).toBe('neutral');
    expect(r.title).toContain('частично');
  });

  it('stand-suspect — neutral с подсказкой про stand_auth', () => {
    const r = evaluateGate(report([test('checkout.spec.ts', 'x', 'strong', 1)], { degraded: ['stand-suspect'] }), policy(), input([F]));
    expect(r.conclusion).toBe('neutral');
    expect(r.summaryMarkdown).toContain('stand_auth');
  });

  it('все тесты красные в baseline — neutral', () => {
    const t = test('checkout.spec.ts', 'x', 'harmful', null, { baseline: 'failed' });
    expect(evaluateGate(report([t]), policy(), input([F])).conclusion).toBe('neutral');
  });

  it('unavailable — neutral', () => {
    const r = evaluateGate(report([], { sensitivity: { status: 'unavailable', reason: 'no-tests-found' } }), policy(), input([F]));
    expect(r.conclusion).toBe('neutral');
    expect(r.summaryMarkdown).toContain('no-tests-found');
  });

  it('not_targeted / indeterminate новый тест не валит', () => {
    const r = evaluateGate(report([test('checkout.spec.ts', 'a', 'not_targeted'), test('checkout.spec.ts', 'b', 'indeterminate')]), policy(), input([F]));
    expect(r.conclusion).toBe('success');
  });

  it('вредный новый тест — failure «вредные»', () => {
    const t = test('checkout.spec.ts', 'h', 'harmful', null, { baseline: 'failed' });
    const other = test('checkout.spec.ts', 'g', 'strong', 1);
    const r = evaluateGate(report([t, other]), policy(), input([F]));
    expect(r.conclusion).toBe('failure');
    expect(r.title).toBe('1 из 2 новых тестов вредные');
  });

  it('только README.md — success «PR не меняет тесты»', () => {
    const r = evaluateGate(report([]), policy(), input(['README.md']));
    expect(r).toMatchObject({ conclusion: 'success', title: 'PR не меняет тесты' });
    expect(needsRun(['README.md'])).toBe(false);
    expect(needsRun([])).toBe(false);
    expect(needsRun(['a/b.spec.ts'])).toBe(true);
  });

  it('x.spec.ts не в junit — neutral', () => {
    const r = evaluateGate(report([test('checkout.spec.ts', 'a', 'strong', 1)]), policy(), input(['x.spec.ts']));
    expect(r.conclusion).toBe('neutral');
    expect(r.title).toContain('сопоставить');
  });

  it('длинная таблица усекается до лимита GitHub с пометкой', () => {
    const tests = Array.from({ length: 2000 }, (_, i) => test('checkout.spec.ts', `test number ${i} ${'x'.repeat(80)}`, 'strong', 1));
    const r = evaluateGate(report(tests), policy(), input([F]));
    expect(r.summaryMarkdown.length).toBeLessThanOrEqual(65_535);
    expect(r.summaryMarkdown.length).toBeLessThanOrEqual(SUMMARY_LIMIT + 200);
    expect(r.summaryMarkdown).toContain('не показаны');
    expect(r.conclusion).toBe('success');
  });

  it('символ | в имени теста экранируется', () => {
    const r = evaluateGate(report([test('checkout.spec.ts', 'a | b', 'strong', 1)]), policy(), input([F]));
    expect(r.summaryMarkdown).toContain('a \\| b');
  });
});
