import { describe, expect, it, vi } from 'vitest';
import { createAgentModel } from '../src/agent-model.js';
import { loadStories, runExplore } from '../src/explore.js';
import { act, done, scripted, type Turn } from './agent-script.js';
import { byLaw, cassetteModel, env, opts, start, suiteCopy, useExploreLifecycle } from './explore-helpers.js';

useExploreLifecycle();

/** Цель «добавь яблоко дважды и удали»: два нажатия подряд (баг 2 — двойное добавление), затем удаление. Четыре вызова модели. */
const CART_TURNS: Turn[] = [
  act({ actions: [{ action: 'click', target: 'Добавить яблоко' }, { action: 'click', target: 'Добавить яблоко' }] }),
  act({ action: 'wait', text: 'Удалить Яблоко' }),
  act({ action: 'click', target: 'Удалить Яблоко' }),
  done('Яблоко добавлено дважды и удалено'),
];
/** Вторая цель «добавь грушу»: до неё дело не доходит, если бюджет кончился. */
const PEAR_TURNS: Turn[] = [act({ action: 'click', target: 'Добавить грушу' }), done('Груша добавлена')];

const recordedLines = (lines: string[]): string[] => lines.filter((l) => /^История S\d+: записана/.test(l));

describe('explore.stories: agent на демо-корзине', () => {
  it('агент записывает цель, отчёт находит баг двойного добавления; stories.total — число записанных целей', { timeout: 900_000 }, async () => {
    const dir = await suiteCopy();
    // открыт только баг 2 (двойное добавление): удаление не даёт других находок
    const app = await start([1, 3]);
    const e = await env(dir, app, (raw) => {
      raw.stories = 'agent';
      raw.budget = { stories: 1 };
    });
    const lines: string[] = [];
    const r = await runExplore(opts(e, { model: cassetteModel(e, 'oracle-cart-agent'), agentModel: scripted(CART_TURNS), onProgress: (l) => lines.push(l) }));

    expect(lines).toContain('Цели: модель предлагает');
    expect(lines.some((l) => l.startsWith('Цель G1: Добавь яблоко'))).toBe(true);
    expect(recordedLines(lines)).toHaveLength(1);
    expect(r.stories.total).toBe(recordedLines(lines).length);
    expect(r.degraded).not.toContain('agent-unavailable');
    expect(r.degraded).not.toContain('model-budget');
    expect(byLaw(r).L2, JSON.stringify(r.findings)).toBeDefined();
    // в корпусе история с шагами локаторов, а не role/name модели
    const corpus = await loadStories(dir, 'cart');
    const s1 = corpus.find((s) => s.id === byLaw(r).L2!.story)!;
    expect(s1.steps.filter((s) => s.kind === 'click' && 'locator' in s && JSON.stringify(s.locator).includes('Добавить яблоко'))).toHaveLength(2);
  });

  it('бюджет модели кончился на второй цели: partial, model-budget, первая история сыграна, третьей цели нет', { timeout: 900_000 }, async () => {
    const dir = await suiteCopy();
    const app = await start([1, 3]);
    vi.stubEnv('GREENPROOF_LLM_BASE_URL', 'http://127.0.0.1:9/v1');
    vi.stubEnv('GREENPROOF_LLM_MODEL', 'agent-test');
    vi.stubEnv('GREENPROOF_LLM_API_KEY', 'test-key');
    const e = await env(dir, app, (raw) => {
      raw.stories = 'agent';
      raw.budget = { stories: 2 };
    });
    // оракул и цели из кассеты — 3000 токенов; первая цель — 4 вызова по 7 токенов (3028). На 3029 вторая цель упирается в бюджет первым же вызовом.
    const client = cassetteModel(e, 'oracle-cart-agent', { budgetTokens: 3029 });
    const agentModel = createAgentModel({ model: e.cfg.model, client, secrets: [], baseModel: scripted([...CART_TURNS, ...PEAR_TURNS]) });
    const lines: string[] = [];
    const r = await runExplore(opts(e, { model: client, agentModel, onProgress: (l) => lines.push(l) }));

    expect(r.partial).toBe(true);
    expect(r.degraded).toContain('model-budget');
    expect(recordedLines(lines)).toHaveLength(1);
    expect(lines.some((l) => l.startsWith('Цель G2 не записана'))).toBe(true);
    expect(lines.some((l) => l.startsWith('Цель G3'))).toBe(false);
    const first = recordedLines(lines)[0]!.match(/^История (S\d+)/)![1]!;
    expect(lines.some((l) => l.startsWith(`История ${first}: `) && /шагов$/.test(l) && !l.includes('записана'))).toBe(true);
    expect(r.stories.played).toBeGreaterThanOrEqual(1);
    expect(byLaw(r).L2).toBeDefined();
  });
});
