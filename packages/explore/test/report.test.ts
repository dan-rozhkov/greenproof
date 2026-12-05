import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVolatile } from '@greenproof/engine';
import { ExploreReportSchema, renderExploreHtml, writeExploreReport, type ExploreReport } from '../src/report.js';

const base = (): ExploreReport => ({
  schemaVersion: 1,
  kind: 'laws',
  area: 'dashboard',
  startedAt: '2026-12-05T10:00:00.000Z',
  finishedAt: '2026-12-05T10:00:05.000Z',
  durationMs: 5000,
  model: { id: 'claude-opus-5-5', spentUsd: 0.5, budgetUsd: 5, called: true },
  partial: false,
  degraded: [],
  laws: [
    { id: 'L1', text: 'Итого равно сумме', status: 'accepted', endpoints: ['GET /api/x'], observes: [{ net: 'GET /api/x', json: '$.total' }], source: 'hints' },
    { id: 'L2', text: 'Черновик', status: 'draft', endpoints: [], observes: [{ screen: { role: 'status', name: 'Итог' } }], source: 'hints' },
    { id: 'L3', text: 'Отклонён', status: 'rejected', endpoints: [], observes: [], source: 'hints' },
  ],
  dropped: [{ text: 'без источника', reason: 'source-not-in-context' }],
  droppedObserves: [{ law: 'L2', observe: 'GET /api/y $.z', reason: 'json-path-not-observed' }],
  map: [
    { lawId: 'L1', text: 'Итого равно сумме', status: 'caught', tests: ['t1'], caughtBy: ['t1'], accidentalBy: [], rules: ['law:L1:0:null'], dropped: [] },
  ],
  sensitivity: { status: 'available' },
  context: { truncated: ['tests/big.spec.ts'] },
});

describe('ExploreReportSchema', () => {
  it('принимает пример и подставляет droppedObserves по умолчанию', () => {
    expect(ExploreReportSchema.parse(base()).kind).toBe('laws');
    const { droppedObserves: _d, ...rest } = base();
    expect(ExploreReportSchema.parse(rest).droppedObserves).toEqual([]);
  });
  it('принимает статус unknown и отвергает неизвестный', () => {
    const r = base();
    r.map![0]!.status = 'unknown';
    expect(ExploreReportSchema.safeParse(r).success).toBe(true);
    expect(ExploreReportSchema.safeParse({ ...base(), schemaVersion: 2 }).success).toBe(false);
  });
});

describe('renderExploreHtml', () => {
  it('экранирует текст закона', () => {
    const r = base();
    r.laws[0]!.text = '<script>alert(1)</script>';
    r.map![0]!.text = '<script>alert(1)</script>';
    const html = renderExploreHtml(r);
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
  });
  it('сводка и статусы по-русски', () => {
    const html = renderExploreHtml(base());
    expect(html).toContain('Законов: 1 принято, 1 черновиков, 1 отклонено');
    expect(html).toContain('поймано тестами 1, тронуто 0, дыр 0');
    expect(html).toContain('пойман');
  });
  it('sensitivity unavailable: плашка вместо нулей', () => {
    const r = base();
    r.sensitivity = { status: 'unavailable', reason: 'baseline-failed' };
    r.map![0]!.status = 'unknown';
    const html = renderExploreHtml(r);
    expect(html).toContain('чувствительность недоступна: baseline-failed');
    expect(html).toContain('неизвестно: чувствительность недоступна');
    expect(html).not.toContain('поймано тестами 0');
  });
  it('partial даёт плашку', () => {
    const r = base();
    r.partial = true;
    expect(renderExploreHtml(r)).toContain('проверено частично');
  });
  it('map null', () => {
    const r = base();
    r.map = null;
    expect(renderExploreHtml(r)).toContain('Нет принятых законов — карта не построена');
  });
  it('отброшенное и контекст по-русски, без внешних ресурсов', () => {
    const html = renderExploreHtml(base());
    expect(html).toContain('нет в контексте');
    expect(html).toContain('нет в образцах обхода');
    expect(html).toContain('tests/big.spec.ts');
    expect(html).not.toMatch(/https?:\/\//);
  });
  it('все причины переведены', () => {
    const reasons = ['source-not-in-context', 'json-path-not-observed', 'screen-not-observed', 'no-observable-facts', 'endpoint-not-observed', 'over-limit', 'json-path-unsupported'];
    const r = base();
    r.dropped = reasons.map((reason) => ({ text: 't', reason }));
    r.droppedObserves = [];
    const html = renderExploreHtml(r);
    for (const reason of reasons) expect(html).not.toContain(reason);
  });
});

describe('детерминизм и запись', () => {
  it('одинаковые отчёты с разным временем равны после stripVolatile', () => {
    const a = base();
    const b = { ...base(), startedAt: '2027-01-01T00:00:00.000Z', finishedAt: '2027-01-01T00:01:00.000Z', durationMs: 9 };
    expect(stripVolatile(a)).toEqual(stripVolatile(b));
  });
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'gp-rep-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });
  it('пишет report.json и index.html', async () => {
    const { json, html } = await writeExploreReport(dir, base());
    expect(json).toBe(join(dir, 'explore', 'dashboard', 'report.json'));
    expect(ExploreReportSchema.parse(JSON.parse(await readFile(json, 'utf8'))).area).toBe('dashboard');
    expect(await readFile(html, 'utf8')).toContain('<!DOCTYPE html>');
  });
  it('отвергает область с путём', async () => {
    await expect(writeExploreReport(dir, { ...base(), area: '../x' })).rejects.toThrow();
  });
});
