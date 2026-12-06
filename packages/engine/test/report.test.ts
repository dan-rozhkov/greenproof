import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { renderHtml, writeReport } from '../src/report/html.js';
import { safeBaseUrl } from '../src/pipeline/run.js';
import { ReportSchema, UploadReportSchema, type Attempt, type Report } from '../src/report/model.js';
import { maskReport, buildCorruptionRows, buildSummary, buildVerdicts, defaultSignals, stripVolatile, type BaseTest } from '../src/report/verdict.js';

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
    ['нет применимых', ['not_applicable', 'not_applicable'], 'not_targeted', null],
    ['только неопределённые', ['not_applicable', 'indeterminate', 'skipped_budget'], 'indeterminate', null],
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

describe('review fixes', () => {
  it('1: maskReport маскирует секрет во всех строках', () => {
    const r = sample();
    r.config.command = 'npm test --token=hunter2xyz';
    r.attempts[0]!.evidence.failureMessage = 'got hunter2xyz in body';
    r.attempts[0]!.evidence.output = 'out hunter2xyz';
    const m = maskReport(r, ['hunter2xyz']);
    expect(JSON.stringify(m)).not.toContain('hunter2xyz');
    expect(m.config.command).toBe('npm test --token=***');
    expect(renderHtml(m)).not.toContain('hunter2xyz');
    expect(JSON.stringify(r)).toContain('hunter2xyz');
  });

  it('2: skipped_budget / indeterminate без applicable -> indeterminate', () => {
    const a = buildVerdicts([att('t', 'c', 'skipped_budget', 'clean-rerun-skipped')], [test('t')])[0]!;
    expect(a).toMatchObject({ verdict: 'indeterminate', reason: 'skipped_budget' });
    const b = buildVerdicts([att('t', 'c', 'indeterminate', 'clean-rerun-failed')], [test('t')])[0]!;
    expect(b).toMatchObject({ verdict: 'indeterminate', reason: 'clean-rerun-failed' });
    expect(buildVerdicts([att('t', 'c', 'not_applicable')], [test('t')])[0]!.verdict).toBe('not_targeted');
  });

  it('3: baseline skipped -> indeterminate', () => {
    const t = buildVerdicts([], [test('t', { baseline: 'skipped' })])[0]!;
    expect(t).toMatchObject({ verdict: 'indeterminate', reason: 'skipped-in-baseline' });
    expect(renderHtml(sample({ tests: [t] }))).toContain('пропущен в наборе');
  });

  it('5: evidence включает skipped_budget с запросами или ошибкой', () => {
    const r = sample();
    const a = r.attempts.find((x) => x.status === 'skipped_budget')!;
    a.evidence.failureMessage = 'boom-from-budget';
    expect(renderHtml(r)).toContain('boom-from-budget');
  });

  it('6: safeBaseUrl только origin', () => {
    expect(safeBaseUrl('http://u:p@host:3000/a/b?token=1#x')).toBe('http://host:3000');
    expect(safeBaseUrl('javascript:alert(1)')).toBe('(неверный адрес)');
    expect(safeBaseUrl('ftp://h/')).toBe('(неверный адрес)');
  });

  it('7: stripVolatile нормализует мс в failureMessage', () => {
    const r = sample();
    r.attempts[0]!.evidence.failureMessage = 'Timeout 5000ms and 123ms';
    expect(stripVolatile(r).attempts[0]!.evidence.failureMessage).toBe('Timeout Nms and Nms');
  });

  it('8: ничего не проверено -> явный текст вместо плиток', () => {
    const tests = buildVerdicts([att('a', 'r1', 'skipped_budget')], [test('a')]);
    const html = renderHtml(sample({ tests, attempts: [att('a', 'r1', 'skipped_budget')], summary: buildSummary(tests, [], []) }));
    expect(html).toContain('Ничего не проверено');
    expect(html).not.toContain('class="big"');
  });

  it('9: легенда без дублей', () => {
    const html = renderHtml(sample());
    expect(html).toContain('⏸ не проверено: бюджет');
    expect(html).not.toContain('(не проверено, бюджет)');
  });
});

describe('UploadReportSchema', () => {
  it('принимает partial_reason, которого этот сервис ещё не знает', () => {
    const base = {
      schemaVersion: 1, catalogVersion: 'v', startedAt: 'a', finishedAt: 'b', durationMs: 1,
      config: { command: 'x', mode: 'browser', base_url: 'http://localhost:1' }, degraded: [], partial: true,
      sensitivity: { status: 'available' }, budget: { limitMinutes: 1, usedMinutes: 0 }, signals: [], tests: [], corruptions: [], attempts: [],
      summary: { tests: 0, harmful: 0, catchesNothing: 0, uncaughtCorruptions: [] },
    };
    expect(UploadReportSchema.safeParse({ ...base, partial_reason: 'future_reason' }).success).toBe(true);
    expect(ReportSchema.safeParse({ ...base, partial_reason: 'future_reason' }).success).toBe(false);
  });
});
