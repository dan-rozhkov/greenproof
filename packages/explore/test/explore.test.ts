import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { stripVolatile } from '@greenproof/engine';
import { ModelBudgetError, ModelConfigError, ModelOutputError, createModelClient, type ModelClient } from '../src/model.js';
import { runExplore, runReplay, loadStories, oracleFingerprint, relationsHash } from '../src/explore.js';
import { findingsPath, loadFindings, saveFindings } from '../src/findings.js';
import { oraclePath } from '../src/oracle.js';
import type { OracleReport } from '../src/oracle-report.js';
import type { Law } from '../src/laws.js';
import { type App, apps, byLaw, cassetteModel, cassetteWithOracle2, cassettes, copies, env, laws, modelFromDir, noModelEnv, opts, root, start, suiteCopy, useExploreLifecycle } from './explore-helpers.js';

useExploreLifecycle();

describe('explore на демо-корзине (кассета)', () => {
  let dir: string;
  let app: App;
  let first: OracleReport;

  it('находит 3 бага, 0 ложных; для бага 2 набор ловит тестом «добавить позицию»', { timeout: 900_000 }, async () => {
    dir = await suiteCopy();
    app = await start([]);
    const e = await env(dir, app);
    first = await runExplore(opts(e, { model: cassetteModel(e, 'oracle-cart') }));
    expect(first.partial).toBe(false);
    expect(first.findings.filter((f) => f.repeat === 'doubtful')).toEqual([]);
    const f = byLaw(first);
    expect(Object.keys(f).sort()).toEqual(['L1', 'L2', 'L3']);
    expect(first.findings).toHaveLength(3);
    expect(f.L1!.suite).toEqual({ kind: 'unverifiable', reason: 'screen-only' });
    expect(f.L3!.suite).toEqual({ kind: 'unverifiable', reason: 'screen-only' });
    expect(f.L2!.suite!.kind).toBe('catches');
    if (f.L2!.suite!.kind === 'catches') expect(f.L2!.suite!.tests.some((t) => t.endsWith('::добавить позицию'))).toBe(true);
    expect(first.blindLaws).toEqual([]);
    const file = await loadFindings(findingsPath(dir, 'cart'), 'cart');
    expect(file!.findings.map((x) => [x.law, x.status]).sort()).toEqual([['L1', 'new'], ['L2', 'new'], ['L3', 'new']]);
    expect(existsSync(oraclePath(dir, 'cart'))).toBe(true);
    expect((await loadStories(dir, 'cart')).length).toBeGreaterThanOrEqual(4);
    expect(first.degraded).not.toContain('no-reset');
  });

  it('--replay без модели и ключа: те же баги; два прогона равны после stripVolatile', { timeout: 900_000 }, async () => {
    noModelEnv();
    const e = await env(dir, app);
    const a = await runReplay(opts(e));
    const b = await runReplay(opts(e));
    expect(a.model.called).toBe(false);
    expect(a.counts).toEqual({ known: 3, fixed: 0, regressed: 0 });
    expect(Object.keys(byLaw(a)).sort()).toEqual(['L1', 'L2', 'L3']);
    expect(a.findings.every((x) => x.replay === 'known')).toBe(true);
    expect(stripVolatile(a)).toEqual(stripVolatile(b));
  });

  it('после DEMO_FIXED=2 баг 2 становится fixed, файл findings обновлён', { timeout: 900_000 }, async () => {
    noModelEnv();
    const fixedApp = await start([2]);
    const e = await env(dir, fixedApp);
    const r = await runReplay(opts(e));
    expect(r.counts).toMatchObject({ known: 2, fixed: 1, regressed: 0 });
    expect(r.fixedFindings.map((x) => x.law)).toEqual(['L2']);
    expect(Object.keys(byLaw(r)).sort()).toEqual(['L1', 'L3']);
    const file = await loadFindings(findingsPath(dir, 'cart'), 'cart');
    expect(file!.findings.find((x) => x.law === 'L2')!.status).toBe('fixed');
  });

  it('false_alarm не показывается в --replay, ручные status и reason не затираются', { timeout: 900_000 }, async () => {
    noModelEnv();
    const fixedApp = apps[apps.length - 1]!;
    const path = findingsPath(dir, 'cart');
    const file = (await loadFindings(path, 'cart'))!;
    const l1 = file.findings.find((x) => x.law === 'L1')!;
    l1.status = 'false_alarm';
    l1.reason = 'оракул ошибся';
    await saveFindings(path, file);
    const e = await env(dir, fixedApp);
    const r = await runReplay(opts(e));
    expect(Object.keys(byLaw(r))).toEqual(['L3']);
    const after = (await loadFindings(path, 'cart'))!.findings.find((x) => x.law === 'L1')!;
    expect(after).toMatchObject({ status: 'false_alarm', reason: 'оракул ошибся' });
  });

  it('повторный explore не затирает ручные status и reason', { timeout: 900_000 }, async () => {
    const path = findingsPath(dir, 'cart');
    const file = (await loadFindings(path, 'cart'))!;
    const l3 = file.findings.find((x) => x.law === 'L3')!;
    l3.status = 'confirmed';
    l3.reason = 'настоящий баг';
    await saveFindings(path, file);
    const e = await env(dir, app);
    const r = await runExplore(opts(e, { model: cassetteModel(e, 'oracle-cart') }));
    const after = (await loadFindings(path, 'cart'))!.findings;
    expect(after.find((x) => x.law === 'L3')).toMatchObject({ status: 'confirmed', reason: 'настоящий баг' });
    expect(after.find((x) => x.law === 'L1')).toMatchObject({ status: 'false_alarm', reason: 'оракул ошибся' });
    expect(r.findings.some((x) => x.law === 'L1')).toBe(false);
    // L2 был fixed, а на стенде с багом снова виден: вернулся в new
    expect(after.find((x) => x.law === 'L2')!.status).toBe('new');
  });

  it('повторный explore с теми же законами и ложными тревогами не переписывает оракул', { timeout: 900_000 }, async () => {
    const before = await readFile(oraclePath(dir, 'cart'), 'utf8');
    const purposes: string[] = [];
    const e = await env(dir, app);
    const r = await runExplore(opts(e, { model: cassetteModel(e, 'oracle-cart', { spy: (req) => purposes.push((req as { purpose: string }).purpose) }) }));
    expect(purposes.filter((p) => p.startsWith('oracle-'))).toEqual([]);
    expect(r.oracle.reused).toBe(true);
    expect(await readFile(oraclePath(dir, 'cart'), 'utf8')).toBe(before);
  });

  it('в --replay регрессия получает настоящий id из файла, а не F0', { timeout: 900_000 }, async () => {
    noModelEnv();
    const path = findingsPath(dir, 'cart');
    const file = (await loadFindings(path, 'cart'))!;
    const l2 = file.findings.find((x) => x.law === 'L2')!;
    l2.status = 'fixed';
    await saveFindings(path, file);
    const e = await env(dir, app);
    const r = await runReplay(opts(e));
    const reg = r.findings.find((x) => x.replay === 'regressed');
    expect(reg).toMatchObject({ law: 'L2', id: l2.id });
    expect(reg!.id).not.toBe('F0');
    expect((await loadFindings(path, 'cart'))!.findings.find((x) => x.law === 'L2')!.status).toBe('new');
  });

  it('в --replay находка обхода не становится fixed, если обход не проигрывался', { timeout: 900_000 }, async () => {
    noModelEnv();
    const path = findingsPath(dir, 'cart');
    const file = (await loadFindings(path, 'cart'))!;
    file.findings.push({ id: 'F99', law: 'L3', story: 'walk', step: 0, expected: 'не проигрывалось', actual: 'не проигрывалось', facts: [], evidence: [], status: 'new' });
    await saveFindings(path, file);
    const e = await env(dir, app);
    const r = await runReplay(opts(e));
    expect(r.fixedFindings.map((x) => x.id)).not.toContain('F99');
    expect((await loadFindings(path, 'cart'))!.findings.find((x) => x.id === 'F99')!.status).toBe('new');
  });
});

describe('отпечаток оракула', () => {
  it('меняется от текста закона, observes и ложной тревоги; не зависит от порядка', () => {
    const base = laws();
    const fp = oracleFingerprint(base, []);
    expect(oracleFingerprint([...base].reverse(), [])).toBe(fp);
    expect(oracleFingerprint(base.map((l) => (l.id === 'L2' ? { ...l, text: `${l.text}!` } : l)), [])).not.toBe(fp);
    expect(oracleFingerprint(base.map((l) => (l.id === 'L2' ? { ...l, observes: [] } : l)), [])).not.toBe(fp);
    const relation: Law = { id: 'L9', text: 't', status: 'draft', endpoints: [], observes: [], source: 'docs/a.md', evidence: 'quote one', kind: 'relation', rule: 'r' };
    const rfp = oracleFingerprint([relation], []);
    expect(oracleFingerprint([{ ...relation, evidence: 'quote two' }], [])).not.toBe(rfp);
    expect(oracleFingerprint([{ ...relation, source: 'docs/b.md' }], [])).not.toBe(rfp);
    const fa = { law: 'L1', expected: 'a', actual: 'b', reason: 'r' };
    expect(oracleFingerprint(base, [fa])).not.toBe(fp);
    expect(oracleFingerprint(base, [{ ...fa, reason: 'r2' }])).not.toBe(oracleFingerprint(base, [fa]));
  });

  it('меняется от правила, входа, места, примеров и статуса отношения', () => {
    const rel: Law = {
      id: 'L4', kind: 'relation', status: 'draft', text: 'r', endpoints: [], observes: [], source: 'domain',
      input: { page: '/cart', locator: { kind: 'label', value: 'Hours' } }, rule: 'd → h:mm', output: 'cell', examples: ['2.5 → 2:30'],
    };
    const fp = oracleFingerprint([...laws(), rel], []);
    const variants: Partial<Law>[] = [
      { rule: 'other' },
      { output: 'other' },
      { examples: ['1 → 1:00'] },
      { status: 'accepted' },
      { input: { page: '/cart', locator: { kind: 'label', value: 'Minutes' } } },
    ];
    for (const v of variants) expect(oracleFingerprint([...laws(), { ...rel, ...v }], []), JSON.stringify(v)).not.toBe(fp);
  });

  it('relationsHash: меняется от правила и набора отношений, не от фактов и статуса', () => {
    const rel: Law = {
      id: 'L4', kind: 'relation', status: 'draft', text: 'r', endpoints: [], observes: [], source: 'domain',
      input: { page: '/cart', locator: { kind: 'label', value: 'Hours' } }, rule: 'd → h:mm', output: 'cell',
    };
    const h = relationsHash([...laws(), rel]);
    expect(relationsHash([rel])).toBe(h);
    expect(relationsHash([{ ...rel, status: 'accepted' }])).toBe(h);
    expect(relationsHash([{ ...rel, rule: 'other' }])).not.toBe(h);
    expect(relationsHash([rel, { ...rel, id: 'L5' }])).not.toBe(h);
  });
});
