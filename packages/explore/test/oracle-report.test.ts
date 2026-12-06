import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { OracleReportSchema, renderOracleHtml, suiteText, writeOracleReport, type OracleReport } from '../src/oracle-report.js';

const report = (over: Partial<OracleReport> = {}): OracleReport => ({
  schemaVersion: 1,
  kind: 'oracle',
  area: 'cart',
  replay: false,
  startedAt: '2026-12-06T00:00:00.000Z',
  finishedAt: '2026-12-06T00:01:00.000Z',
  durationMs: 60000,
  model: { id: 'm', spentUsd: 0, budgetUsd: 5, called: false, costKnown: false, spentTokens: 0, budgetTokens: 300000, warnings: [] },
  partial: false,
  degraded: [],
  laws: [{ id: 'L1', text: 'Итог верен', status: 'accepted', endpoints: [], observes: [], source: 'walk:/cart' }],
  oracle: { built: true, attempts: 1, reused: false },
  blindLaws: [],
  stories: { total: 1, played: 1, notExecuted: [], oracleErrors: [] },
  findings: [],
  fixedFindings: [],
  counts: { known: 0, fixed: 0, regressed: 0 },
  context: { truncated: [] },
  ...over,
});

const finding = {
  id: 'F1',
  law: 'L1',
  story: 'S1',
  step: 1,
  expected: '<script>alert(1)</script>',
  actual: '"><img src=x onerror=alert(2)>',
  facts: [{ kind: 'screen' as const, role: 'status', name: 'Итог<b>', expected: '1', actual: '2' }],
  evidence: ['GET /api/cart?x=<i>'],
  status: 'new' as const,
  steps: [{ kind: 'goto' as const, path: '/cart' }, { kind: 'click' as const, role: 'button', name: '<u>Добавить</u>' }],
  repeat: 'confirmed' as const,
  suite: { kind: 'unverifiable' as const, reason: 'screen-only' as const },
};

describe('отчёт оракула', () => {
  it('oracle.refreshed: старый отчёт без поля читается (false); true даёт строку в HTML', () => {
    const old = JSON.parse(JSON.stringify(report())) as { oracle: Record<string, unknown> };
    expect(OracleReportSchema.parse(old).oracle.refreshed).toBe(false);
    expect(renderOracleHtml(report())).not.toContain('Оракул обновлён');
    expect(renderOracleHtml(report({ oracle: { built: true, attempts: 1, reused: false, refreshed: true } }))).toContain('Оракул обновлён перед вторым раундом');
    expect(renderOracleHtml(report({ degraded: ['oracle-round2'] }))).toContain('оракул не обновлён');
  });

  it('HTML экранирует <script> в expected и прочие поля', () => {
    const html = renderOracleHtml(report({ findings: [finding] }));
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<u>Добавить</u>');
    expect(html).toContain('проверить нельзя: баг не виден в сети');
    expect(html).toContain('новый — проверьте');
  });

  it('a relation law shows its evidence quote next to the source', () => {
    const laws = [{ id: 'L1', text: 'Часы как ч:мм', status: 'draft' as const, endpoints: [], observes: [], source: 'docs/hours.md', kind: 'relation' as const, rule: 'r', evidence: 'Hours <b>are</b> entered' }];
    const html = renderOracleHtml(report({ laws, findings: [finding] }));
    expect(html).toContain('Цитата: Hours &lt;b&gt;are&lt;/b&gt; entered');
  });

  it('слепые законы и сомнительные находки — в свёрнутых блоках, а не в «Багах»', () => {
    const html = renderOracleHtml(report({ blindLaws: [{ lawId: 'L1', reason: 'no-consistent-detected' }], findings: [{ ...finding, repeat: 'doubtful' }] }));
    const bugs = html.slice(html.indexOf('id="h-bugs"'), html.indexOf('id="h-laws"'));
    expect(bugs).toContain('Подтверждённых багов нет');
    expect(html).toContain('Сомнительно (не повторилось): 1');
    expect(html).toContain('Слепые законы');
  });

  it('слепой закон без истории ввода и плашка relations — по-русски', () => {
    const html = renderOracleHtml(report({ blindLaws: [{ lawId: 'L1', reason: 'no-input-story' }], degraded: ['relations'] }));
    expect(html).not.toContain('no-input-story');
    expect(html).toContain('нет проигранной истории, где вводится поле закона');
    expect(html).toContain('новые законы-отношения в этом прогоне не составлены');
  });

  it('суиты: тексты вердиктов', () => {
    expect(suiteText({ kind: 'catches', tests: ['a::b'] })).toContain('ловит');
    expect(suiteText({ kind: 'misses' })).toContain('не ловит');
    expect(suiteText(undefined)).toContain('не проверялся');
  });

  it('writeOracleReport пишет oracle-report.json и oracle.html; схема отвергает чужой kind', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gp-oreport-'));
    try {
      const out = await writeOracleReport(dir, report({ findings: [finding] }));
      expect(out.json).toBe(join(dir, 'explore/cart/oracle-report.json'));
      expect(out.html).toBe(join(dir, 'explore/cart/oracle.html'));
      expect(OracleReportSchema.parse(JSON.parse(await readFile(out.json, 'utf8'))).findings).toHaveLength(1);
      expect(OracleReportSchema.safeParse({ ...report(), kind: 'laws' }).success).toBe(false);
      await expect(writeOracleReport(dir, report({ area: '../x' }))).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('HTML: метка «закон не принят»', () => {
    const html = renderOracleHtml(report({ findings: [{ ...finding, provisional: true }] }));
    expect(html).toContain('закон не принят');
    expect(renderOracleHtml(report({ findings: [finding] }))).not.toContain('закон не принят');
    expect(OracleReportSchema.parse(JSON.parse(JSON.stringify(report({ findings: [{ ...finding, provisional: true }] })))).findings[0]?.provisional).toBe(true);
  });

  it('HTML: у находки по черновому закону виден закон', () => {
    const rel = { id: 'L2', text: 'Скидка <i>растёт</i>', status: 'draft' as const, endpoints: [], observes: [], source: 'story:S9', kind: 'relation' as const, rule: 'чем больше, тем <b>дешевле</b>', output: 'цена' };
    const html = renderOracleHtml(report({ laws: [report().laws[0]!, rel], findings: [{ ...finding, law: 'L2', provisional: true }] }));
    const block = html.slice(html.indexOf('<article class="finding"'), html.indexOf('</article>'));
    expect(block).toContain('Скидка &lt;i&gt;растёт&lt;/i&gt;');
    expect(block).toContain('чем больше, тем &lt;b&gt;дешевле&lt;/b&gt;');
    expect(block).toContain('story:S9');
    const table = html.slice(html.indexOf('id="h-laws"'));
    expect(table).toContain('L2: Скидка');
    expect(table).toContain('черновик');
  });

  it('HTML: пометка конфликта', () => {
    const base = report().laws[0]!;
    const html = renderOracleHtml(report({ laws: [base, { ...base, id: 'L2', status: 'draft', kind: 'relation', conflicts: ['L1'], source: 'user<b>' }] }));
    expect(html).toContain('противоречит L2 (источник user&lt;b&gt;)');
  });
});
