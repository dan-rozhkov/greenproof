import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { renderHtml, writeReport } from '../src/report/html.js';
import { ReportSchema, type Attempt, type Report } from '../src/report/model.js';
import { buildCorruptionRows, buildSummary, buildVerdicts, defaultSignals, stripVolatile, type BaseTest } from '../src/report/verdict.js';

const test = (id: string, extra: Partial<BaseTest> = {}): BaseTest => ({ id, file: 'f', name: id, baseline: 'passed', visited: [], ...extra });
const att = (testId: string, corruptionId: string, status: Attempt['status'], reason?: string): Attempt => ({
  testId,
  corruptionId,
  status,
  ...(reason ? { reason } : {}),
  durationMs: 5,
  evidence: { requests: [], output: 'secret-ish' },
});
const verdictOf = (statuses: Attempt['status'][], base: Partial<BaseTest> = {}) =>
  buildVerdicts(
    statuses.map((s, i) => att('t', `c${i}`, s)),
    [test('t', base)],
  )[0]!;

describe('buildVerdicts', () => {
  it.each<[string, Attempt['status'][], string, number | null]>([
    ['всё поймал', ['caught', 'caught'], 'strong', 1],
    ['ровно 0.7', ['caught', 'caught', 'caught', 'caught', 'caught', 'caught', 'caught', 'missed', 'missed', 'missed'], 'strong', 0.7],
    ['чуть ниже 0.7', ['caught', 'caught', 'caught', 'caught', 'caught', 'caught', 'missed', 'missed', 'missed', 'missed'], 'partial', 0.6],
    ['случайные по 0.5', ['accidental', 'accidental'], 'partial', 0.5],
    ['всё мимо', ['missed', 'missed'], 'catches_nothing', 0],
    ['нет применимых', ['not_applicable', 'indeterminate', 'skipped_budget'], 'not_targeted', null],
    ['пустой список', [], 'not_targeted', null],
  ])('%s', (_n, statuses, verdict, value) => {
    const r = verdictOf(statuses);
    expect(r.verdict).toBe(verdict);
    expect(r.score.value).toBe(value);
  });

  it('skipped_budget и not_applicable не входят в applicable', () => {
    const r = verdictOf(['caught', 'missed', 'skipped_budget', 'not_applicable']);
    expect(r.score).toEqual({ caught: 1, accidental: 0, applicable: 2, value: 0.5 });
  });

  it('baseline failed -> harmful', () => {
    expect(verdictOf(['caught'], { baseline: 'failed' }).verdict).toBe('harmful');
  });

  it('заранее заданный вердикт пайплайна важнее счёта', () => {
    const r = verdictOf(['caught'], { verdict: 'indeterminate', reason: 'fails-in-isolation' });
    expect(r.verdict).toBe('indeterminate');
    expect(r.reason).toBe('fails-in-isolation');
  });

  it('сортирует по id', () => {
    expect(buildVerdicts([], [test('b'), test('a')]).map((t) => t.id)).toEqual(['a', 'b']);
  });
});

function sample(over: Partial<Report> = {}): Report {
  const rules = [
    { id: 'r1', match: { method: 'GET', path: '/api/x' }, action: { fail: 500 } },
    { id: 'r2', match: { method: 'GET', path: '/api/y' }, action: { delay_ms: 10 } },
  ];
  const attempts = [att('a', 'r1', 'caught', 'marker'), att('a', 'r2', 'missed'), att('b', 'r1', 'accidental', 'timeout'), att('b', 'r2', 'skipped_budget', 'clean-rerun-skipped')];
  const tests = buildVerdicts(attempts, [test('a'), test('b')]);
  const corruptions = buildCorruptionRows(rules, attempts);
  return {
    schemaVersion: 1,
    catalogVersion: 'x',
    startedAt: 's',
    finishedAt: 'f',
    durationMs: 1,
    config: { command: 'npm test', mode: 'both', base_url: 'http://localhost:1/' },
    degraded: [],
    partial: false,
    sensitivity: { status: 'available' },
    budget: { limitMinutes: 60, usedMinutes: 0.1 },
    signals: defaultSignals(),
    tests,
    corruptions,
    attempts,
    summary: buildSummary(tests, corruptions, attempts),
    ...over,
  };
}

describe('summary', () => {
  it('поломка, которую поймал только случайный тест, считается непойманной', () => {
    const r = sample();
    expect(r.corruptions.find((c) => c.id === 'r1')).toMatchObject({ caughtBy: ['a'], accidentalBy: ['b'] });
    expect(r.summary.uncaughtCorruptions).toEqual(['r2']);
  });
});

describe('ReportSchema', () => {
  it('принимает собранный отчёт и отвергает чужую версию', () => {
    expect(ReportSchema.safeParse(sample()).success).toBe(true);
    expect(ReportSchema.safeParse({ ...sample(), schemaVersion: 2 }).success).toBe(false);
  });
});

describe('stripVolatile', () => {
  it('убирает времена на всех уровнях и evidence.output', () => {
    const s = stripVolatile(sample());
    const text = JSON.stringify(s);
    expect(text).not.toMatch(/startedAt|finishedAt|durationMs|usedMinutes|secret-ish/);
    expect(s.attempts[0]!.evidence.requests).toEqual([]);
    expect(s.config.command).toBe('npm test');
  });
  it('не мутирует вход', () => {
    const r = sample();
    stripVolatile(r);
    expect(r.attempts[0]!.evidence.output).toBe('secret-ish');
  });
});

describe('renderHtml', () => {
  it('экранирует имя теста, id поломки и текст ошибки', () => {
    const r = sample();
    r.tests[0]!.name = '<script>alert(1)</script>';
    r.attempts[0]!.evidence.failureMessage = '<img src=x onerror=1>';
    r.corruptions[0]!.id = 'a"b<i>';
    const html = renderHtml(r);
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('a"b<i>');
  });

  it('показывает числа, формат «поймал X из Y», причины по-русски', () => {
    const html = renderHtml(sample());
    expect(html).toContain('поймал 1 из 2');
    expect(html).toContain('не поймал: r2');
    expect(html).toContain('случайно: r1 (таймаут)');
    expect(html).toContain('поломок, которые не поймал никто');
    expect(html).toContain('⏸ бюджет');
    expect(html).toContain('не проверено (бюджет)');
    expect(html).toContain('в V1 не считается');
    expect(html).toContain('<caption>');
    expect(html).not.toMatch(/https?:\/\/[^"' ]*\.(css|js)/);
  });

  it('partial -> плашка «проверено частично»', () => {
    expect(renderHtml(sample({ partial: true }))).toContain('проверено частично');
  });

  it('unavailable: текст про недоступность, без «0%»', () => {
    const tests = buildVerdicts([], [test('a', { verdict: 'unavailable' })]);
    const html = renderHtml(
      sample({ sensitivity: { status: 'unavailable', reason: 'no-traffic-through-proxy' }, tests, attempts: [], corruptions: [], summary: buildSummary(tests, [], []) }),
    );
    expect(html).toContain('чувствительность недоступна');
    expect(html).toContain('трафик не шёл через прокси');
    expect(html).not.toContain('0%');
    expect(html).not.toContain('ничего не ловят');
  });

  it('writeReport пишет report.json и index.html', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gp-rep-'));
    try {
      const out = await writeReport(join(dir, 'nested'), sample());
      expect(out.json.endsWith('report.json')).toBe(true);
      expect(out.html.endsWith('index.html')).toBe(true);
      expect(ReportSchema.safeParse(JSON.parse(await readFile(out.json, 'utf8'))).success).toBe(true);
      expect(await readFile(out.html, 'utf8')).toContain('<!DOCTYPE html>');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
