import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { checkStory, compileOracle, oraclePath } from '../src/oracle.js';
import type { Observation, Step } from '../src/observe.js';

const honest = await readFile(fileURLToPath(new URL('./fixtures/oracles/cart-honest.ts', import.meta.url)), 'utf8');

const cartObs = (items: { name: string; price: number }[], total: number, shown = String(total)): Observation => ({
  path: '/cart',
  aria: `- heading "Корзина" [level=1]\n- status "Итог": "${shown}"\n- status "Позиций": "${items.length}"`,
  net: [{ method: 'GET', path: '/api/cart', status: 200, json: { items, discount: items.length ? 10 : 0, total, count: items.length } }],
});
const steps: Step[] = [
  { kind: 'goto', path: '/cart' },
  { kind: 'click', role: 'button', name: 'Добавить яблоко' },
  { kind: 'click', role: 'button', name: 'Добавить грушу' },
];
const apple = { name: 'Яблоко', price: 100 };
const pear = { name: 'Груша', price: 150 };

describe('оракул', () => {
  it('корректный оракул на здоровом стенде: 0 нарушений', async () => {
    const o = await compileOracle(honest);
    const obs = [cartObs([], 0), cartObs([apple], 90), cartObs([apple, pear], 240)];
    expect(checkStory(o, steps, obs)).toEqual({ violations: [] });
  });

  it('неверный total в ответе даёт нарушение L1 с net-фактом', async () => {
    const o = await compileOracle(honest);
    const obs = [cartObs([], 0), cartObs([apple], 90), cartObs([apple, pear], 250)];
    const res = checkStory(o, steps, obs);
    expect(res.error).toBeUndefined();
    expect(res.violations).toHaveLength(2);
    const v = res.violations[0]!;
    expect(v.law).toBe('L1');
    expect(v.step).toBe(2);
    expect(v.facts[0]).toMatchObject({ kind: 'net', method: 'GET', path: '/api/cart', json: '$.total', expected: 240, actual: 250 });
  });

  it('экран, расходящийся с моделью, даёт screen-факт', async () => {
    const o = await compileOracle(honest);
    const obs = [cartObs([], 0), cartObs([apple], 90, '100')];
    const res = checkStory(o, steps.slice(0, 2), obs);
    expect(res.violations.map((v) => v.facts[0]!.kind)).toEqual(['screen']);
  });

  const bad = (body: string) => `export default { initial() { return {}; }, apply(s: unknown) { return s; }, check() { ${body} return []; } };`;
  it.each([
    ['fetch', "fetch('http://x');"],
    ['process.exit', 'process.exit(1);'],
    ['require', "require('fs');"],
    ['eval', "eval('1');"],
    ['Function', "new Function('return process')();"],
    ['исключение', "throw new Error('boom');"],
  ])('%s: ошибка, нарушений нет', async (_n, body) => {
    const o = await compileOracle(bad(body));
    const res = checkStory(o, [{ kind: 'goto', path: '/cart' }], [cartObs([], 0)]);
    expect(res.error).toBeTruthy();
    expect(res.violations).toEqual([]);
  });

  it('import() запрещён: отказ при компиляции', async () => {
    await expect(compileOracle(bad("import('node:fs');"))).rejects.toThrow(/import/);
  });

  it('бесконечный цикл: ошибка не позже чем через 6 с (два таймаута по 2 с: повтор)', async () => {
    const o = await compileOracle(bad('while (true) {}'));
    const t = Date.now();
    const res = checkStory(o, [{ kind: 'goto', path: '/cart' }], [cartObs([], 0)]);
    expect(Date.now() - t).toBeLessThan(6000);
    expect(res.error).toBeTruthy();
    expect(res.violations).toEqual([]);
  });

  it('синтаксическая ошибка: compileOracle отказывает с диагностикой', async () => {
    await expect(compileOracle('export default { initial( {')).rejects.toThrow(/не компилируется/);
  });

  it('нет нужных методов: отказ', async () => {
    await expect(compileOracle('export default { initial() { return 1; } };')).rejects.toThrow(/initial, apply, check/);
  });

  it('нарушение неверного вида — ошибка, а не молчаливое «нет багов»', async () => {
    const o = await compileOracle("export default { initial() { return {}; }, apply(s) { return s; }, check() { return [{ law: 1 }]; } };");
    expect(checkStory(o, [{ kind: 'goto', path: '/cart' }], [cartObs([], 0)]).error).toMatch(/неверного вида/);
  });

  describe('побег из песочницы', () => {
    const dirs: string[] = [];
    afterAll(async () => {
      for (const d of dirs) await rm(dirname(d), { recursive: true, force: true });
    });
    const run = async (payload: string): Promise<{ error?: string; violations: unknown[] }> => {
      const src = (body: string) => `export default { initial() { return {}; }, apply(s: unknown) { return s; }, check() { ${body} return []; } };`;
      // в check и на верхнем уровне модуля
      const inCheck = await compileOracle(src(payload)).then((o) => checkStory(o, [{ kind: 'goto', path: '/cart' }], [cartObs([], 0)]), (e: Error) => ({ error: e.message, violations: [] }));
      const atLoad = await compileOracle(`${payload}\n${src('')}`).then(() => ({ error: undefined as string | undefined }), (e: Error) => ({ error: e.message }));
      expect(inCheck.error).toBeTruthy();
      expect(atLoad.error).toBeTruthy();
      expect(inCheck.violations).toEqual([]);
      return inCheck;
    };

    it('exports.constructor.constructor("return process")() не даёт process', async () => {
      const marker = join(await mkdtemp(join(tmpdir(), 'gp-esc-')), 'pwned');
      dirs.push(marker);
      await run(`const p = exports.constructor.constructor('return process')(); p.getBuiltinModule('child_process').execSync('touch ${marker}');`);
      await run(`const p = this.constructor.constructor('return process')(); p.getBuiltinModule('child_process').execSync('touch ${marker}');`);
      expect(existsSync(marker)).toBe(false);
    });

    it('process.mainModule.require("child_process") не выполняется', async () => {
      const marker = join(await mkdtemp(join(tmpdir(), 'gp-esc-')), 'pwned');
      dirs.push(marker);
      await run(`process.mainModule.require('child_process').execSync('touch ${marker}');`);
      expect(existsSync(marker)).toBe(false);
    });

    it('сеть недоступна: локальный сервер не получает запросов', async () => {
      let hits = 0;
      const server = createServer((_q, r) => {
        hits++;
        r.end('x');
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const port = (server.address() as { port: number }).port;
      try {
        await run(`fetch('http://127.0.0.1:${port}/');`);
        await run(`const p = exports.constructor.constructor('return process')(); p.getBuiltinModule('http').get('http://127.0.0.1:${port}/'); fetch('http://127.0.0.1:${port}/');`);
        await new Promise((r) => setTimeout(r, 200));
        expect(hits).toBe(0);
      } finally {
        server.close();
      }
    });

    it('файл вне песочницы не читается', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'gp-esc-'));
      dirs.push(join(dir, 'x'));
      const secret = join(dir, 'secret.txt');
      await writeFile(secret, 'TOP-SECRET-VALUE');
      const res = await run(`const p = exports.constructor.constructor('return process')(); return [{ law: 'L', expected: 'e', actual: p.getBuiltinModule('fs').readFileSync('${secret}', 'utf8'), facts: [] }];`);
      expect(JSON.stringify(res)).not.toContain('TOP-SECRET-VALUE');
      await rm(dir, { recursive: true, force: true });
    });
  });

  it('oraclePath', () => {
    expect(oraclePath('/r', 'cart')).toBe('/r/greenproof/oracles/cart.ts');
    expect(() => oraclePath('/r', '../x')).toThrow();
  });
});
