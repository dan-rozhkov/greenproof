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
  charge() {}, exhausted: () => false,
  async generate<T>(req: { schema: z.ZodType<T> }) { return req.schema.parse({ laws }); },
});

describe('draftLaws', () => {
  it('зовёт модель через новый клиент; промпт не упоминает конкретного вендора', async () => {
    const seen: { system?: string; structured?: string; purpose?: string } = {};
    const model = createModelClient({
      model: { api_key_env: 'K', structured: 'prompt', base_url: 'https://x.example/v1', id: 'm' },
      budgetUsd: 5,
      secrets: [],
      transport: async (b) => {
        Object.assign(seen, { system: b.system, structured: b.structured, purpose: b.purpose });
        return { text: '{"laws":[]}', inputTokens: 1, outputTokens: 1, stop: 'end_turn' };
      },
    });
    await draftLaws(ctx, model, 'dashboard');
    expect(seen).toMatchObject({ structured: 'prompt', purpose: 'laws-dashboard' });
    expect(seen.system).not.toMatch(/claude|anthropic/i);
  });
  it('кассета: два закона остаются, закон без наблюдений отброшен', async () => {
    process.env.GREENPROOF_MODEL_MODE = 'replay';
    process.env.GREENPROOF_MODEL_CASSETTE = cassetteDir;
    const model = createModelClient({ model: { api_key_env: 'K', structured: 'json_schema' }, budgetUsd: 5, secrets: [] });
    const { drafts, dropped, droppedObserves } = await draftLaws(ctx, model, 'dashboard');
    expect(drafts).toHaveLength(2);
    expect(drafts[0]!.observes).toEqual([{ net: 'GET /api/plan', json: '$.plan' }, { screen: { role: 'heading', name: 'Pro' } }]);
    expect(drafts[1]!.source).toBe('walk:/dashboard');
    expect(dropped).toEqual([{ text: 'Цена тарифа берётся из ответа /api/plan', reason: 'no-observable-facts' }]);
    expect(droppedObserves).toEqual([{ law: 'Цена тарифа берётся из ответа /api/plan', observe: 'GET /api/plan $.price', reason: 'json-path-not-observed' }]);
  });

  it('source вне контекста отбрасывается', async () => {
    const { drafts, dropped } = await draftLaws(ctx, fake([
      { text: 'Закон из ниоткуда', endpoints: [], observes: [{ net: 'GET /api/plan', json: '$.plan' }], source: 'docs/nowhere.md' },
    ]), 'dashboard');
    expect(drafts).toEqual([]);
    expect(dropped).toEqual([{ text: 'Закон из ниоткуда', reason: 'source-not-in-context' }]);
  });

  it('screen-наблюдение с неизвестным именем и net не из обхода убираются', async () => {
    const { drafts, dropped, droppedObserves } = await draftLaws(ctx, fake([
      { text: 'A', endpoints: ['get /api/plan?x=1', 'GET /api/plan'], observes: [{ screen: { role: 'heading', name: 'Нет такого' } }, { net: 'get /api/plan', json: '$.seats' }, { net: 'GET /api/other', json: '$.a' }], source: 'walk:/dashboard' },
      { text: 'B', endpoints: [], observes: [{ screen: { role: 'heading', name: 'Нет такого' } }, { net: 'GET /api/plan', json: 'plan' }], source: 'walk:/dashboard' },
    ]), 'dashboard');
    expect(drafts).toEqual([{ text: 'A', endpoints: ['GET /api/plan'], observes: [{ net: 'GET /api/plan', json: '$.seats' }], source: 'walk:/dashboard' }]);
    expect(dropped).toEqual([{ text: 'B', reason: 'no-observable-facts' }]);
    expect(droppedObserves.filter((d) => d.law === 'A')).toEqual([
      { law: 'A', observe: 'heading "Нет такого"', reason: 'screen-not-observed' },
      { law: 'A', observe: 'GET /api/other $.a', reason: 'json-path-not-observed' },
      { law: 'A', observe: 'get /api/plan?x=1', reason: 'endpoint-invalid' },
    ]);
  });

  it('endpoint не из обхода убирается с причиной', async () => {
    const { drafts, droppedObserves } = await draftLaws(ctx, fake([
      { text: 'A', endpoints: ['GET /api/plan', 'POST /api/nope', 'GET /api/plan'], observes: [{ net: 'GET /api/plan', json: '$.plan' }], source: 'walk:/dashboard' },
    ]), 'dashboard');
    expect(drafts[0]!.endpoints).toEqual(['GET /api/plan']);
    expect(droppedObserves).toEqual([{ law: 'A', observe: 'POST /api/nope', reason: 'endpoint-not-observed' }]);
  });

  it('screen сверяется по роли и имени вместе, кавычки экранируются', async () => {
    const c: AreaContext = { ...ctx, walk: { ...ctx.walk, pages: [{ path: '/dashboard', aria: '- heading "Pro" [level=1]\n  - button "Say \\"hi\\""' }] } };
    const { drafts, droppedObserves } = await draftLaws(c, fake([
      { text: 'A', endpoints: [], observes: [{ screen: { role: 'button', name: 'Pro' } }, { screen: { role: 'button', name: 'Say "hi"' } }, { screen: { role: 'heading', name: 'Pro' } }], source: 'walk:/dashboard' },
    ]), 'dashboard');
    expect(drafts[0]!.observes).toEqual([{ screen: { role: 'button', name: 'Say "hi"' } }, { screen: { role: 'heading', name: 'Pro' } }]);
    expect(droppedObserves).toEqual([{ law: 'A', observe: 'button "Pro"', reason: 'screen-not-observed' }]);
  });

  it('пустой ответ — пустой черновик; больше 15 — over-limit', async () => {
    expect(await draftLaws(ctx, fake([]), 'dashboard')).toEqual({ drafts: [], dropped: [], droppedObserves: [] });
    const many = Array.from({ length: 17 }, (_, i) => ({ text: `Закон ${i}`, endpoints: [], observes: [{ net: 'GET /api/plan', json: '$.plan' }], source: 'walk:/dashboard' }));
    const r = await draftLaws(ctx, fake(many), 'dashboard');
    expect(r.drafts).toHaveLength(15);
    expect(r.dropped).toEqual([{ text: 'Закон 15', reason: 'over-limit' }, { text: 'Закон 16', reason: 'over-limit' }]);
  });

  it('схема ответа без minItems/maxItems; known уходит в payload', async () => {
    let seen: { schema: z.ZodType; payload: any } | undefined;
    const spy: ModelClient = { spentUsd: 0, charge() {}, exhausted: () => false, async generate<T>(req: { schema: z.ZodType<T>; payload: unknown }) { seen = { schema: req.schema, payload: req.payload }; return req.schema.parse({ laws: [] }); } };
    await draftLaws(ctx, spy, 'dashboard', { accepted: ['принят'], rejected: ['отклонён'] });
    expect(JSON.stringify(z.toJSONSchema(seen!.schema))).not.toMatch(/maxItems|minItems/);
    expect(seen!.payload.known).toEqual({ accepted: ['принят'], rejected: ['отклонён'] });
  });

  it('ошибки клиента модели пробрасываются', async () => {
    const budget: ModelClient = { spentUsd: 5, charge() {}, exhausted: () => false, async generate() { throw new ModelBudgetError('бюджет'); } };
    await expect(draftLaws(ctx, budget, 'dashboard')).rejects.toBeInstanceOf(ModelBudgetError);
    const refusal: ModelClient = { spentUsd: 0, charge() {}, exhausted: () => false, async generate() { throw new ModelRefusalError('отказ'); } };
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
