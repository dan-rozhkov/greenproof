import { describe, it, expect, afterEach } from 'vitest';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { draftLaws, resolveJsonPath } from '../src/draft.js';
import type { AreaContext } from '../src/context.js';
import { createModelClient, ModelBudgetError, ModelRefusalError, type ModelClient } from '../src/model.js';

const cassetteDir = fileURLToPath(new URL('./fixtures/cassette', import.meta.url));
const ctx: AreaContext = {
  tests: [{ file: 'tests/dashboard.spec.ts', text: '...' }],
  source: [],
  walk: {
    pages: [{ path: '/dashboard', aria: '- heading "Pro" [level=1]' }],
    responses: [{ method: 'GET', path: '/api/plan', status: 200, contentType: 'application/json', json: { plan: 'pro', seats: 5 } }],
  },
  truncated: [],
  sources: ['tests/dashboard.spec.ts', 'walk:/dashboard'],
};

const saved = { mode: process.env.GREENPROOF_MODEL_MODE, dir: process.env.GREENPROOF_MODEL_CASSETTE };
afterEach(() => {
  for (const [k, v] of [['GREENPROOF_MODEL_MODE', saved.mode], ['GREENPROOF_MODEL_CASSETTE', saved.dir]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

const fake = (laws: unknown): ModelClient => ({
  spentUsd: 0,
  async generate<T>(req: { schema: z.ZodType<T> }) { return req.schema.parse({ laws }); },
});

describe('draftLaws', () => {
  it('кассета: два закона остаются, закон без наблюдений отброшен', async () => {
    process.env.GREENPROOF_MODEL_MODE = 'replay';
    process.env.GREENPROOF_MODEL_CASSETTE = cassetteDir;
    const model = createModelClient({ model: { id: 'claude-opus-5-5', effort: 'high' }, budgetUsd: 5, secrets: [] });
    const { drafts, dropped } = await draftLaws(ctx, model, 'dashboard');
    expect(drafts).toHaveLength(2);
    expect(drafts[0]!.observes).toEqual([{ net: 'GET /api/plan', json: '$.plan' }, { screen: { role: 'heading', name: 'Pro' } }]);
    expect(drafts[1]!.source).toBe('walk:/dashboard');
    expect(dropped).toEqual([{ text: 'Цена тарифа берётся из ответа /api/plan', reason: 'no-observable-facts' }]);
  });

  it('source вне контекста отбрасывается', async () => {
    const { drafts, dropped } = await draftLaws(ctx, fake([
      { text: 'Закон из ниоткуда', endpoints: [], observes: [{ net: 'GET /api/plan', json: '$.plan' }], source: 'docs/nowhere.md' },
    ]), 'dashboard');
    expect(drafts).toEqual([]);
    expect(dropped).toEqual([{ text: 'Закон из ниоткуда', reason: 'source-not-in-context' }]);
  });

  it('screen-наблюдение с неизвестным именем и net не из обхода убираются', async () => {
    const { drafts, dropped } = await draftLaws(ctx, fake([
      { text: 'A', endpoints: ['get /api/plan?x=1', 'GET /api/plan'], observes: [{ screen: { role: 'heading', name: 'Нет такого' } }, { net: 'get /api/plan', json: '$.seats' }, { net: 'GET /api/other', json: '$.a' }], source: 'walk:/dashboard' },
      { text: 'B', endpoints: [], observes: [{ screen: { role: 'heading', name: 'Нет такого' } }, { net: 'GET /api/plan', json: 'plan' }], source: 'walk:/dashboard' },
    ]), 'dashboard');
    expect(drafts).toEqual([{ text: 'A', endpoints: ['GET /api/plan'], observes: [{ net: 'GET /api/plan', json: '$.seats' }], source: 'walk:/dashboard' }]);
    expect(dropped).toEqual([{ text: 'B', reason: 'no-observable-facts' }]);
  });

  it('ошибки клиента модели пробрасываются', async () => {
    const budget: ModelClient = { spentUsd: 5, async generate() { throw new ModelBudgetError('бюджет'); } };
    await expect(draftLaws(ctx, budget, 'dashboard')).rejects.toBeInstanceOf(ModelBudgetError);
    const refusal: ModelClient = { spentUsd: 0, async generate() { throw new ModelRefusalError('отказ'); } };
    await expect(draftLaws(ctx, refusal, 'dashboard')).rejects.toBeInstanceOf(ModelRefusalError);
  });

  it('resolveJsonPath', () => {
    const v = { a: { b: [{ c: 0 }] }, n: null };
    expect(resolveJsonPath(v, '$.a.b[0].c')).toBe(0);
    expect(resolveJsonPath(v, '$.n')).toBeNull();
    expect(resolveJsonPath(v, '$.a.x')).toBeUndefined();
    expect(resolveJsonPath(v, '$.a.b[1]')).toBeUndefined();
    expect(resolveJsonPath(v, '$')).toBe(v);
  });
});
