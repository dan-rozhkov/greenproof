import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MAX_ARIA_CHARS, TRUNCATED_MARK, truncateAria } from '../src/observe.js';
import { playStory, type PlayOptions, type Story } from '../src/player.js';
// @ts-expect-error: фикстура на чистом JS без типов
import { startDemoApp } from '../../../fixtures/demo-app/server.mjs';

const suiteDir = fileURLToPath(new URL('../../../fixtures/suite-playwright', import.meta.url));
let app: { url: string; stop(): Promise<void> };
let tmp: string;
beforeAll(async () => {
  app = await startDemoApp(0, { fixed: [] });
  tmp = await mkdtemp(join(tmpdir(), 'gp-player-'));
});
afterAll(async () => {
  await app?.stop();
  await rm(tmp, { recursive: true, force: true });
});

const stateLogin = { storage_state_command: 'node scripts/login-state.mjs', storage_state: 'playwright/.auth/user.json' };
const opts = (story: Story, extra: Partial<PlayOptions> = {}): PlayOptions => ({
  story,
  baseUrl: app.url,
  entry: '/cart',
  login: stateLogin,
  reset: 'node ../demo-app/scripts/reset.mjs',
  forbid: [],
  secrets: [],
  insecureTls: false,
  timeoutMs: 15_000,
  dir: suiteDir,
  ...extra,
});

describe('playStory', () => {
  it('goto, добавить, удалить: три наблюдения, в последнем пустая корзина', { timeout: 120_000 }, async () => {
    const story: Story = {
      id: 'S1',
      laws: ['L1'],
      steps: [
        { kind: 'goto', path: '/cart' },
        { kind: 'click', role: 'button', name: 'Добавить яблоко' },
        { kind: 'click', role: 'button', name: 'Удалить' },
      ],
    };
    const seen: number[] = [];
    const r = await playStory(opts(story, { onObservation: (_o, i) => seen.push(i) }));
    expect(r.observations).toHaveLength(3);
    expect(seen).toEqual([0, 1, 2]);
    expect(r.executed).toBe(3);
    expect(r.skipped).toEqual([]);
    const last = r.observations[2]!;
    const cart = last.net.find((n) => n.method === 'GET' && n.path === '/api/cart');
    expect((cart!.json as { items: unknown[] }).items).toHaveLength(0);
    expect(r.observations[1]!.aria).toContain('Яблоко');
    expect(r.proxyLog.some((l) => l.method === 'POST' && l.path === '/api/cart/items')).toBe(true);
  });

  it('forbid: шаг не исполняется, запрос DELETE не уходит на стенд', { timeout: 120_000 }, async () => {
    const story: Story = {
      id: 'S2',
      laws: [],
      steps: [
        { kind: 'goto', path: '/cart' },
        { kind: 'click', role: 'button', name: 'Добавить яблоко' },
        { kind: 'click', role: 'button', name: 'Удалить' },
      ],
    };
    const r = await playStory(opts(story, { forbid: [{ role: 'button', name: '/удалить/i' }] }));
    expect(r.skipped[0]).toEqual({ index: 2, reason: 'forbid' });
    expect(r.proxyLog.some((l) => l.method === 'DELETE')).toBe(false);
    expect(r.observations).toHaveLength(3);
  });

  it('forbid по пути: запрос отменяется до прокси, шаг помечен forbid', { timeout: 120_000 }, async () => {
    const story: Story = {
      id: 'S2b',
      laws: [],
      steps: [
        { kind: 'goto', path: '/cart' },
        { kind: 'click', role: 'button', name: 'Добавить яблоко' },
      ],
    };
    const r = await playStory(opts(story, { forbid: [{ path: '/api/cart/items', method: 'POST' }] }));
    expect(r.skipped).toContainEqual({ index: 1, reason: 'forbid' });
    expect(r.proxyLog.some((l) => l.method === 'POST')).toBe(false);
  });

  it('несуществующая кнопка: locator-not-found, история не падает', { timeout: 120_000 }, async () => {
    const story: Story = {
      id: 'S3',
      laws: [],
      steps: [
        { kind: 'goto', path: '/cart' },
        { kind: 'click', role: 'button', name: 'Такой кнопки нет' },
      ],
    };
    const r = await playStory(opts(story));
    expect(r.skipped).toEqual([{ index: 1, reason: 'locator-not-found' }]);
    expect(r.executed).toBe(1);
    expect(r.observations).toHaveLength(2);
  });

  it('reset вызывается перед каждой историей; секреты входа не попадают в наблюдения', { timeout: 120_000 }, async () => {
    const counter = join(tmp, 'resets.txt');
    process.env.GREENPROOF_SECRET_E2E_USER = 'demo';
    process.env.GREENPROOF_SECRET_E2E_PASSWORD = 'pw-secret-777';
    try {
      const story: Story = { id: 'S4', laws: [], steps: [{ kind: 'goto', path: '/cart' }] };
      const form = { form: { url: '/login', user: 'secret:e2e-user', password: 'secret:e2e-password' } };
      const common = { reset: `echo x >> ${counter}; node ../demo-app/scripts/reset.mjs`, login: form, secrets: ['pw-secret-777'] };
      const a = await playStory(opts(story, common));
      await playStory(opts(story, common));
      expect((await readFile(counter, 'utf8')).trim().split('\n')).toHaveLength(2);
      expect(JSON.stringify(a.observations)).not.toContain('pw-secret-777');
      expect(a.observations[0]!.aria).toContain('Корзина');
    } finally {
      delete process.env.GREENPROOF_SECRET_E2E_USER;
      delete process.env.GREENPROOF_SECRET_E2E_PASSWORD;
    }
  });

  it('длинный aria обрезается до лимита с маркером', () => {
    const long = 'x'.repeat(MAX_ARIA_CHARS + 500);
    const t = truncateAria(long);
    expect(t.length).toBe(MAX_ARIA_CHARS + TRUNCATED_MARK.length);
    expect(t.endsWith(TRUNCATED_MARK)).toBe(true);
    expect(truncateAria('коротко')).toBe('коротко');
  });
});

describe('playStory: локальный режим', () => {
  const story: Story = { id: 'S1', laws: [], steps: [{ kind: 'goto', path: '/cart' }] };
  const probeCmd = (file: string) => `node -e "require('fs').writeFileSync(process.argv[1], process.env.GP_LOCAL_PROBE ?? 'ABSENT')" ${file}`;

  it('inheritEnv=true: reset видит переменную окружения процесса', { timeout: 120_000 }, async () => {
    process.env.GP_LOCAL_PROBE = 'visible-42';
    try {
      const f = join(tmp, 'env-on.txt');
      await playStory(opts(story, { login: undefined, reset: probeCmd(f), inheritEnv: true }));
      expect(await readFile(f, 'utf8')).toBe('visible-42');
    } finally {
      delete process.env.GP_LOCAL_PROBE;
    }
  });

  it('inheritEnv не задан: reset окружение процесса не видит (хостед как в main)', { timeout: 120_000 }, async () => {
    process.env.GP_LOCAL_PROBE = 'visible-42';
    try {
      const f = join(tmp, 'env-off.txt');
      await playStory(opts(story, { login: undefined, reset: probeCmd(f) }));
      expect(await readFile(f, 'utf8')).toBe('ABSENT');
    } finally {
      delete process.env.GP_LOCAL_PROBE;
    }
  });
});
