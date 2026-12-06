import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { stripVolatile } from '@greenproof/engine';
import { ModelBudgetError, ModelConfigError, ModelOutputError, createModelClient, type ModelClient } from '../src/model.js';
import { runExplore, runReplay, loadStories, oracleFingerprint } from '../src/explore.js';
import { findingsPath, loadFindings, saveFindings } from '../src/findings.js';
import { oraclePath } from '../src/oracle.js';
import { byLaw, cassetteModel, cassetteWithOracle2, cassettes, copies, env, laws, modelFromDir, noModelEnv, opts, root, start, suiteCopy, useExploreLifecycle } from './explore-helpers.js';
import { withBrowserCassette } from './browser-cassette.js';

useExploreLifecycle();

describe('explore: слепые законы, обход, бюджеты', () => {
  it('тавтологичный оракул: закон L1 слепой, находок по нему нет', { timeout: 900_000 }, async () => {
    const dir = await suiteCopy();
    const app = await start([]);
    const e = await env(dir, app);
    const r = await runExplore(await withBrowserCassette('blind-1', opts(e, { laws: laws(['L1']), model: cassetteModel(e, 'oracle-cart-tautology') })));
    expect(r.blindLaws).toEqual([{ lawId: 'L1', reason: 'no-consistent-detected' }]);
    expect(r.findings.filter((f) => f.law === 'L1')).toEqual([]);
    expect(r.findings).toEqual([]);
  });

  it('расхождение на пути обхода остаётся находкой, оракул не переписан', { timeout: 900_000 }, async () => {
    const dir = await suiteCopy();
    const app = await start([]);
    await fetch(`${app.url}/api/cart/items`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sku: 'apple' }) });
    // без reset: стенд с позицией «как есть»
    const e = await env(dir, app, (raw) => {
      delete raw.reset;
    });
    const purposes: string[] = [];
    const lines: string[] = [];
    const r = await runExplore(await withBrowserCassette('blind-2', opts(e, { laws: laws(['L3']), onProgress: (l) => lines.push(l), model: cassetteModel(e, 'oracle-cart-walkbug', { spy: (req) => purposes.push((req as { purpose: string }).purpose) }) })));
    expect(purposes.filter((p) => p.startsWith('oracle-'))).toEqual(['oracle-cart-1']);
    const cassette = JSON.parse(await readFile(join(cassettes, 'oracle-cart-walkbug/oracle-cart-1.json'), 'utf8')) as { value: { source: string } };
    const written = await readFile(oraclePath(dir, 'cart'), 'utf8');
    expect(written.split('\n')[0]).toMatch(/^\/\/ greenproof-fingerprint: [0-9a-f]+$/);
    expect(written.split('\n').slice(1).join('\n').trim()).toBe(cassette.value.source.trim());
    expect(r.degraded).toContain('no-reset');
    const f = r.findings.filter((x) => x.repeat === 'confirmed');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ law: 'L3', story: 'walk', step: 0 });
    // без reset базовые истории не играются: они меняли бы стенд и ломали повтор находки обхода
    expect(lines.some((l) => l.startsWith('Базовые истории:'))).toBe(false);
  });

  it('model_tokens 1: отчёт создан, partial; секрет формы входа не доходит до модели', { timeout: 900_000 }, async () => {
    const dir = await suiteCopy();
    const app = await start([]);
    vi.stubEnv('GREENPROOF_SECRET_E2E_USER', 'demo');
    vi.stubEnv('GREENPROOF_SECRET_E2E_PASSWORD', 'pw-secret-777');
    const e = await env(dir, app, (raw) => {
      raw.login = { form: { url: '/login', user: 'secret:e2e-user', password: 'secret:e2e-password' } };
    });
    const calls: string[] = [];
    const model = cassetteModel(e, 'oracle-cart', { budgetTokens: 1, spy: (req) => calls.push(JSON.stringify(req)) });
    const r = await runExplore(await withBrowserCassette('blind-3', opts(e, { model, secrets: ['pw-secret-777'] })));
    expect(r.partial).toBe(true);
    expect(r.degraded).toContain('model-budget');
    expect(r.stories.total).toBe(8); // модель недоступна, но базовые истории (без модели) сыграны: две кнопки × 4 приёма
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.join('\n')).not.toContain('pw-secret-777');
    expect(JSON.stringify(r)).not.toContain('pw-secret-777');
    vi.stubEnv('GREENPROOF_SECRET_E2E_USER', '');
    vi.stubEnv('GREENPROOF_SECRET_E2E_PASSWORD', '');
  });

  it('runReplay без оракула и корпуса: понятная ошибка', { timeout: 120_000 }, async () => {
    const dir = await suiteCopy();
    const app = await start([]);
    const e = await env(dir, app);
    await expect(runReplay(opts(e))).rejects.toThrow(/Нет оракула/);
    await writeFile(join(dir, 'unused'), '');
  });
});

