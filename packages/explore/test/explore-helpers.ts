import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadConfig, stripVolatile, type GreenproofConfig } from '@greenproof/engine';
import { loadExploreConfig, type ExploreConfig } from '../src/config.js';
import type { ExploreRunOptions } from '../src/explore.js';
import type { Law } from '../src/laws.js';
import { createModelClient, type ModelClient } from '../src/model.js';
import type { OracleReport } from '../src/oracle-report.js';
// @ts-expect-error: фикстура на чистом JS без типов
import { startDemoApp } from '../../../fixtures/demo-app/server.mjs';

export const root = fileURLToPath(new URL('../../../', import.meta.url));
export const cassettes = fileURLToPath(new URL('./fixtures/cassette/', import.meta.url));

export type App = { url: string; stop(): Promise<void> };
export const apps: App[] = [];
export const copies: string[] = [];

/** Копия набора рядом с демо-приложением (путь reset `../demo-app/...` остаётся верным): explore пишет в неё greenproof/. */
export async function suiteCopy(): Promise<string> {
  const dir = await mkdtemp(join(root, 'fixtures', '.tmp-explore-'));
  const from = join(root, 'fixtures/suite-playwright');
  // Путь относительно источника: в CI репозиторий лежит в .../greenproof/greenproof/, полный путь совпал бы с шаблоном.
  await cp(from, dir, {
    recursive: true,
    filter: (src) => !/[\\/](greenproof|reports|test-results|\.auth)([\\/]|$)/.test(src.slice(from.length)),
  });
  copies.push(dir);
  return dir;
}

export async function start(fixed: number[]): Promise<App> {
  const a: App = await startDemoApp(0, { fixed });
  apps.push(a);
  return a;
}

export const laws = (ids: string[] = ['L1', 'L2', 'L3']): Law[] =>
  ([
    { id: 'L1', text: 'Итог корзины равен сумме позиций минус скидка', status: 'accepted', endpoints: ['GET /api/cart'], observes: [{ net: 'GET /api/cart', json: '$.total' }, { screen: { role: 'status', name: 'Итог' } }], source: 'walk:/cart' },
    { id: 'L2', text: 'Одна и та же позиция лежит в корзине один раз', status: 'accepted', endpoints: ['GET /api/cart', 'POST /api/cart/items'], observes: [{ net: 'GET /api/cart', json: '$.items' }], source: 'walk:/cart' },
    { id: 'L3', text: 'Счётчик позиций равен числу позиций в списке', status: 'accepted', endpoints: ['GET /api/cart'], observes: [{ net: 'GET /api/cart', json: '$.count' }, { screen: { role: 'status', name: 'Позиций' } }], source: 'walk:/cart' },
  ] as Law[]).filter((l) => ids.includes(l.id));

export interface Env { dir: string; app: App; config: GreenproofConfig; cfg: ExploreConfig }
export async function env(dir: string, app: App, patch?: (raw: Record<string, unknown>) => void): Promise<Env> {
  vi.stubEnv('BASE_URL', app.url);
  const config = await loadConfig(dir);
  const raw = structuredClone(config.explore) as Record<string, unknown>;
  // старые кассетные тесты идут прежним путём: истории пишет модель области
  raw.stories ??= 'model';
  patch?.(raw);
  return { dir, app, config, cfg: loadExploreConfig(raw) };
}

export function opts(e: Env, over: Partial<ExploreRunOptions> = {}): ExploreRunOptions {
  return { dir: e.dir, area: 'cart', areaCfg: e.cfg.areas.cart!, cfg: e.cfg, config: e.config, baseUrl: e.app.url, laws: laws(), secrets: [], stepTimeoutMs: 20_000, ...over };
}

export function cassetteModel(e: Env, name: string, extra: { budgetTokens?: number; spy?: (req: unknown) => void } = {}): ModelClient {
  vi.stubEnv('GREENPROOF_MODEL_MODE', 'replay');
  vi.stubEnv('GREENPROOF_MODEL_CASSETTE', join(cassettes, name));
  const real = createModelClient({ model: e.cfg.model, budgetUsd: 5, ...(extra.budgetTokens ? { budgetTokens: extra.budgetTokens } : {}), secrets: [] });
  const wrapped: ModelClient = {
    generate: (req) => {
      extra.spy?.(req);
      return real.generate(req);
    },
    charge: (u) => real.charge(u),
    exhausted: () => real.exhausted(),
    get spentUsd() { return real.spentUsd; },
    get spentTokens() { return real.spentTokens; },
    get costKnown() { return real.costKnown; },
    get warnings() { return real.warnings; },
  };
  return wrapped;
}

/** Копия кассеты oracle-cart, где исходник оракула раунда 2 правится `edit` (для проверок, что обновлённый оракул действительно используется). */
export async function cassetteWithOracle2(edit: (source: string) => string): Promise<string> {
  const tmp = await mkdtemp(join(tmpdir(), 'gp-cassette-'));
  copies.push(tmp);
  await cp(join(cassettes, 'oracle-cart'), tmp, { recursive: true });
  const file = join(tmp, 'oracle2-cart-1.json');
  const c = JSON.parse(await readFile(file, 'utf8')) as { value: { source: string } };
  const edited = edit(c.value.source);
  if (edited === c.value.source) throw new Error('правка исходника оракула ничего не изменила');
  c.value.source = edited;
  await writeFile(file, JSON.stringify(c));
  return tmp;
}

export function modelFromDir(e: Env, dir: string, spy?: (req: unknown) => void): ModelClient {
  vi.stubEnv('GREENPROOF_MODEL_MODE', 'replay');
  vi.stubEnv('GREENPROOF_MODEL_CASSETTE', dir);
  const real = createModelClient({ model: e.cfg.model, budgetUsd: 5, secrets: [] });
  return {
    generate: (req) => {
      spy?.(req);
      return real.generate(req);
    },
    charge: (u) => real.charge(u),
    exhausted: () => real.exhausted(),
    get spentUsd() { return real.spentUsd; },
    get spentTokens() { return real.spentTokens; },
    get costKnown() { return real.costKnown; },
    get warnings() { return real.warnings; },
  };
}

export const noModelEnv = () => {
  vi.stubEnv('GREENPROOF_MODEL_MODE', '');
  vi.stubEnv('GREENPROOF_MODEL_CASSETTE', '');
  for (const k of ['GREENPROOF_LLM_API_KEY', 'GREENPROOF_LLM_BASE_URL', 'GREENPROOF_LLM_MODEL', 'OPENROUTER_API_KEY']) vi.stubEnv(k, '');
};

/** Регистрирует в файле тестов подавление stderr и очистку приложений и копий наборов (у каждого файла своё состояние). */
export function useExploreLifecycle(): void {
  let stderr: ReturnType<typeof vi.spyOn>;
  beforeAll(() => {
    // «запрос не совпадает с кассетой»: рукописные кассеты, предупреждение ожидаемо
    stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });
  afterAll(async () => {
    stderr.mockRestore();
    vi.unstubAllEnvs();
    for (const a of apps) await a.stop();
    for (const c of copies) await rm(c, { recursive: true, force: true });
  });
}

export const byLaw = (r: OracleReport) => Object.fromEntries(r.findings.filter((f) => f.repeat === 'confirmed').map((f) => [f.law, f]));
