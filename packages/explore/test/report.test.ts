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

describe('модель в отчёте', () => {
  it('стоимость известна: $X из $Y и токены', () => {
    const r = base();
    r.model = { ...r.model, costKnown: true, spentTokens: 1500, budgetTokens: 300000 };
    const html = renderExploreHtml(r);
    expect(html).toContain('$0.50 из $5.00');
    expect(html).toContain('1500 токенов из 300000');
    expect(html).not.toContain('стоимость неизвестна');
  });
  it('стоимость неизвестна, предупреждения экранируются', () => {
    const r = base();
    r.model = { ...r.model, costKnown: false, spentTokens: 10, budgetTokens: 300000, warnings: ['нет цены <b>'] };
    const html = renderExploreHtml(r);
    expect(html).toContain('стоимость неизвестна');
    expect(html).toContain('10 токенов из 300000');
    expect(html).toContain('нет цены &lt;b&gt;');
    expect(html).not.toContain('$0.50');
  });
  it('старый отчёт без новых полей проходит схему', () => {
    const m = ExploreReportSchema.parse(base()).model;
    expect(m).toMatchObject({ costKnown: false, spentTokens: 0, budgetTokens: 0, warnings: [] });
  });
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
    const reasons = ['source-not-in-context', 'json-path-not-observed', 'screen-not-observed', 'no-observable-facts', 'endpoint-not-observed', 'over-limit', 'json-path-unsupported', 'snapshot-literal', 'input-not-observed', 'no-save', 'duplicate'];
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
  it('два прогона с разным временем: JSON после stripVolatile и HTML равны', async () => {
    const d1 = await mkdtemp(join(tmpdir(), 'gp-rep-'));
    const d2 = await mkdtemp(join(tmpdir(), 'gp-rep-'));
    const a = await writeExploreReport(d1, base());
    const b = await writeExploreReport(d2, { ...base(), startedAt: '2027-01-01T00:00:00.000Z', finishedAt: '2027-01-01T00:01:00.000Z', durationMs: 9 });
    const j = async (f: string) => stripVolatile(JSON.parse(await readFile(f, 'utf8')));
    expect(await j(a.json)).toEqual(await j(b.json));
    expect(await readFile(a.html, 'utf8')).toBe(await readFile(b.html, 'utf8'));
    await rm(d1, { recursive: true, force: true });
    await rm(d2, { recursive: true, force: true });
  });
  it('отвергает область с путём', async () => {
    await expect(writeExploreReport(dir, { ...base(), area: '../x' })).rejects.toThrow();
  });
});

describe('правки по ревью', () => {
  it('unavailable: все строки неизвестны независимо от статуса', () => {
    const r = base();
    r.sensitivity = { status: 'unavailable', reason: 'no-traffic-through-proxy' };
    r.map![0]!.status = 'hole';
    const html = renderExploreHtml(r);
    expect(html).toContain('<td class="u">неизвестно: чувствительность недоступна</td>');
    expect(html).not.toContain('>дыра</td>');
    expect(html).toContain('трафик не шёл через прокси (no-traffic-through-proxy)');
  });
  it('indeterminate переведён', () => {
    const r = base();
    r.map![0]!.status = 'indeterminate';
    expect(renderExploreHtml(r)).toContain('<td class="d">не определено: прогон неполный</td>');
  });
  it('наблюдения: черновик и карта раздельно, с дедупом', () => {
    const r = base();
    r.droppedObserves = [
      { law: 'L2', observe: 'GET /a $.x', reason: 'json-path-not-observed' },
      { law: 'L2', observe: 'GET /a $.x', reason: 'json-path-not-observed' },
    ];
    r.map![0]!.dropped = [
      { observe: 'GET /b $.y', reason: 'json-path-unsupported' },
      { observe: 'GET /b $.y', reason: 'json-path-unsupported' },
    ];
    const html = renderExploreHtml(r);
    expect(html).toContain('Отброшенные наблюдения черновика: 1');
    expect(html).toContain('Отброшено при построении карты: 1');
  });
  it('деньги', () => {
    const r = base();
    r.model.costKnown = true;
    r.model.spentUsd = 0.004;
    expect(renderExploreHtml(r)).toContain('&lt;$0.01 из $5.00');
    r.model.spentUsd = 0.456;
    expect(renderExploreHtml(r)).toContain('$0.46 из $5.00');
  });
  it('map [] и null — одно сообщение', () => {
    const m = 'Нет принятых законов — карта не построена';
    expect(renderExploreHtml({ ...base(), map: [] })).toContain(m);
    expect(renderExploreHtml({ ...base(), map: null })).toContain(m);
  });
  it('легенда и класс таблицы без break-all', () => {
    const html = renderExploreHtml(base());
    expect(html).toContain('class="legend"');
    expect(html).toContain('class="laws"');
    expect(html).toContain('overflow-wrap:anywhere');
  });

  it('карта: пометка конфликта с законом-отношением', () => {
    const r = base();
    r.laws.push({ ...r.laws[0]!, id: 'L9', status: 'draft', kind: 'relation', conflicts: [r.laws[0]!.id], source: 'user<b>' });
    expect(renderExploreHtml(r)).toContain(`противоречит L9 (источник user&lt;b&gt;)`);
  });
});
