import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import {
  createModelClient, ModelBudgetError, ModelOutputError, ModelRefusalError, type Transport,
} from '../src/model.js';

const schema = z.object({ answer: z.string() });
const model = { id: 'claude-opus-5-5', effort: 'high' as const };
const ok = (value: unknown, i = 10, o = 10): ReturnType<Transport> =>
  Promise.resolve({ value, inputTokens: i, outputTokens: o, stop: 'end_turn' as const });

let dir: string;
const saved = { mode: process.env.GREENPROOF_MODEL_MODE, cas: process.env.GREENPROOF_MODEL_CASSETTE };
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'gp-model-')); });
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  for (const [k, v] of [['GREENPROOF_MODEL_MODE', saved.mode], ['GREENPROOF_MODEL_CASSETTE', saved.cas]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

describe('createModelClient', () => {
  it('маскирует payload перед транспортом и сериализует с отступом 2', async () => {
    const spy = vi.fn<Transport>(() => ok({ answer: 'a' }));
    const c = createModelClient({ model, budgetUsd: 5, secrets: ['hunter2'], transport: spy });
    await c.generate({ purpose: 'p', system: 'S', payload: { note: 'pw hunter2', session: 'abc' }, schema });
    const body = spy.mock.calls[0]![0];
    expect(body.user).not.toContain('hunter2');
    expect(body.user).not.toContain('abc');
    expect(body.user).toBe(JSON.stringify({ note: 'pw ***', session: '***' }, null, 2));
    expect(body).toMatchObject({ model: 'claude-opus-5-5', effort: 'high', maxTokens: 16000, system: 'S' });
  });
  it('refusal -> ModelRefusalError с категорией', async () => {
    const t: Transport = () => Promise.resolve({ value: null, inputTokens: 1, outputTokens: 1, stop: 'refusal', refusalCategory: 'cyber' });
    const c = createModelClient({ model, budgetUsd: 5, secrets: [], transport: t });
    const p = c.generate({ purpose: 'p', system: 's', payload: {}, schema });
    await expect(p).rejects.toBeInstanceOf(ModelRefusalError);
    await expect(p).rejects.toThrow(/cyber/);
  });
  it('max_tokens и невалидное значение -> ModelOutputError', async () => {
    const t1: Transport = () => Promise.resolve({ value: null, inputTokens: 1, outputTokens: 1, stop: 'max_tokens' });
    await expect(createModelClient({ model, budgetUsd: 5, secrets: [], transport: t1 }).generate({ purpose: 'p', system: 's', payload: {}, schema })).rejects.toBeInstanceOf(ModelOutputError);
    const c = createModelClient({ model, budgetUsd: 5, secrets: [], transport: () => ok({ wrong: 1 }) });
    await expect(c.generate({ purpose: 'p', system: 's', payload: {}, schema })).rejects.toBeInstanceOf(ModelOutputError);
  });
  it('бюджет: второй вызов после исчерпания -> ModelBudgetError', async () => {
    const c = createModelClient({ model, budgetUsd: 0.001, secrets: [], transport: () => ok({ answer: 'a' }, 1000, 1000) });
    await c.generate({ purpose: 'p', system: 's', payload: {}, schema });
    expect(c.spentUsd).toBeCloseTo(0.024, 6);
    await expect(c.generate({ purpose: 'p', system: 's', payload: {}, schema })).rejects.toBeInstanceOf(ModelBudgetError);
  });
  it('неизвестная модель -> ошибка с перечнем', () => {
    expect(() => createModelClient({ model: { id: 'foo', effort: 'high' }, budgetUsd: 1, secrets: [] }))
      .toThrow(/нет цены для модели foo, укажите одну из .*claude-opus-5-5/);
  });
  it('replay читает кассету; нет файла -> ошибка с путём', async () => {
    process.env.GREENPROOF_MODEL_MODE = 'replay';
    process.env.GREENPROOF_MODEL_CASSETTE = dir;
    const t = vi.fn<Transport>(() => ok({ answer: 'live' }));
    await writeFile(join(dir, 'p.json'), JSON.stringify({ promptHash: 'x', value: { answer: 'cass' }, inputTokens: 100, outputTokens: 50 }));
    const warn = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const c = createModelClient({ model, budgetUsd: 5, secrets: [], transport: t });
    expect(await c.generate({ purpose: 'p', system: 's', payload: {}, schema })).toEqual({ answer: 'cass' });
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
    expect(t).not.toHaveBeenCalled();
    expect(c.spentUsd).toBeGreaterThan(0);
    await expect(c.generate({ purpose: 'missing', system: 's', payload: {}, schema })).rejects.toThrow(/нет записи кассеты .*missing\.json/);
  });
  it('record пишет кассету, replay потом её читает без предупреждения', async () => {
    process.env.GREENPROOF_MODEL_MODE = 'record';
    process.env.GREENPROOF_MODEL_CASSETTE = dir;
    const rec = createModelClient({ model, budgetUsd: 5, secrets: [], transport: () => ok({ answer: 'rec' }, 7, 3) });
    await rec.generate({ purpose: 'q', system: 's', payload: { a: 1 }, schema });
    const file = JSON.parse(await readFile(join(dir, 'q.json'), 'utf8'));
    expect(file).toMatchObject({ value: { answer: 'rec' }, inputTokens: 7, outputTokens: 3 });
    expect(file.promptHash).toMatch(/^[0-9a-f]{64}$/);
    process.env.GREENPROOF_MODEL_MODE = 'replay';
    const warn = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const rep = createModelClient({ model, budgetUsd: 5, secrets: [], transport: () => { throw new Error('no'); } });
    expect(await rep.generate({ purpose: 'q', system: 's', payload: { a: 1 }, schema })).toEqual({ answer: 'rec' });
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
