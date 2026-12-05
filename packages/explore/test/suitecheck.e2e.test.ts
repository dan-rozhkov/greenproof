import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadConfig, type GreenproofConfig } from '@greenproof/engine';
import type { Finding } from '../src/findings.js';
import { checkSuite, ruleFromFacts } from '../src/suitecheck.js';
// @ts-expect-error: фикстура на чистом JS без типов
import { startDemoApp } from '../../../fixtures/demo-app/server.mjs';

// @ts-expect-error: фикстура на чистом JS без типов
import { copySuite } from '../../../fixtures/suite-copy.mjs';

// Своя копия набора: другие файлы e2e гоняют его параллельно и затирают reports/junit.xml.
let suite: { dir: string; remove(): Promise<void> };
let suiteDir: string;

let app: { url: string; stop(): Promise<void> };
let work: string;
let config: GreenproofConfig;
beforeAll(async () => {
  suite = await copySuite('suite-playwright');
  suiteDir = suite.dir;
  app = await startDemoApp(0, { fixed: [] });
  work = await mkdtemp(join(tmpdir(), 'greenproof-suitecheck-'));
  vi.stubEnv('BASE_URL', app.url);
  config = await loadConfig(suiteDir);
});
afterAll(async () => {
  await suite?.remove();
  await app?.stop();
  vi.unstubAllEnvs();
  if (work) await rm(work, { recursive: true, force: true });
});

const finding = (over: Partial<Finding>): Finding => ({
  id: 'F1',
  law: 'L1',
  story: 'S1',
  step: 1,
  expected: 'одна позиция',
  actual: 'две позиции',
  facts: [],
  evidence: [],
  status: 'new',
  ...over,
});
const dup = [
  { id: 1, sku: 'apple', name: 'Яблоко', price: 100 },
  { id: 2, sku: 'apple', name: 'Яблоко', price: 100 },
];

describe('проверка набора по фактам находки', () => {
  it('net-факт с дублем: тест «добавить позицию» ловит', { timeout: 600_000 }, async () => {
    const f = finding({ facts: [{ kind: 'net', method: 'GET', path: '/api/cart', json: '$.items', expected: dup.slice(0, 1), actual: dup }] });
    const v = await checkSuite({ dir: suiteDir, config, area: 'cart', finding: f, workDir: join(work, 'a') });
    expect(v.kind).toBe('catches');
    if (v.kind === 'catches') {
      expect(v.tests.some((t) => t.endsWith('::добавить позицию'))).toBe(true);
      expect(v.tests.some((t) => t.endsWith('::заголовок страницы'))).toBe(false);
    }
  });

  it('только screen-факт: проверить нельзя, движок не вызывается', async () => {
    const run = vi.fn();
    const f = finding({ facts: [{ kind: 'screen', role: 'status', name: 'Итог', expected: '90', actual: '100' }] });
    expect(ruleFromFacts(f, 'cart')).toBeNull();
    const v = await checkSuite({ dir: suiteDir, config, area: 'cart', finding: f, workDir: join(work, 'b'), run });
    expect(v).toEqual({ kind: 'unverifiable', reason: 'screen-only' });
    expect(run).not.toHaveBeenCalled();
  });

  it('actual равен здоровому ответу: not-applicable', { timeout: 600_000 }, async () => {
    const f = finding({ facts: [{ kind: 'net', method: 'GET', path: '/api/plan', json: '$.plan', expected: 'pro', actual: 'pro' }] });
    const v = await checkSuite({ dir: suiteDir, config, area: 'dashboard', finding: f, workDir: join(work, 'c') });
    expect(v).toEqual({ kind: 'unverifiable', reason: 'not-applicable' });
  });

  it('правило строится из первого net-факта', () => {
    const f = finding({ facts: [{ kind: 'screen', role: 'status', name: 'Итог', expected: '1', actual: '2' }, { kind: 'net', method: 'get', path: '/api/cart', json: '$.items', expected: 1, actual: dup }] });
    expect(ruleFromFacts(f, 'cart')).toMatchObject({ id: 'finding:cart:F1', match: { method: 'GET', path: '/api/cart' }, action: { json_path: '$.items', value: dup } });
  });
});
