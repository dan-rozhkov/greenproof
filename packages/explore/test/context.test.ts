import { describe, it, expect } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectContext, expandBraces, MAX_FILE_CHARS, MAX_TOTAL_CHARS } from '../src/context.js';
import type { WalkResult } from '../src/walk.js';

const suiteDir = fileURLToPath(new URL('../../../fixtures/suite-playwright', import.meta.url));
const walk: WalkResult = {
  pages: [{ path: '/dashboard', aria: '- heading "Pro"' }],
  responses: [{ method: 'GET', path: '/api/plan', status: 200, contentType: 'application/json', json: { plan: 'pro' } }],
};

describe('collectContext', () => {
  it('тесты клиента: релевантный первым, sources включает walk', async () => {
    const ctx = await collectContext({ dir: suiteDir, area: 'dashboard', areaCfg: { entry: '/dashboard' }, walk });
    expect(ctx.tests[0]!.file).toBe('tests/dashboard.spec.ts');
    expect(ctx.tests.map((t) => t.file)).toContain('tests/broken.spec.ts');
    expect(ctx.sources).toContain('walk:/dashboard');
    expect(ctx.sources).toContain('tests/dashboard.spec.ts');
    expect(ctx.truncated).toEqual([]);
  });

  it('большой файл урезается и попадает в truncated; hints, openapi и source', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gp-ctx-'));
    try {
      await mkdir(join(dir, 'tests'));
      await mkdir(join(dir, 'src'));
      await writeFile(join(dir, 'tests/big.spec.ts'), '// /dashboard\n' + 'x'.repeat(MAX_FILE_CHARS + 100));
      await writeFile(join(dir, 'src/plan.ts'), 'export const plan = 1;');
      await writeFile(join(dir, 'openapi.yaml'), 'openapi: 3.0.0');
      await mkdir(join(dir, 'node_modules'));
      await writeFile(join(dir, 'node_modules/x.spec.ts'), 'nope');
      const ctx = await collectContext({ dir, area: 'dashboard', areaCfg: { entry: '/dashboard', hints: 'подсказка', source: ['src/**'] }, walk });
      expect(ctx.tests[0]!.text.length).toBe(MAX_FILE_CHARS);
      expect(ctx.truncated.some((t) => t.startsWith('tests/big.spec.ts'))).toBe(true);
      expect(ctx.tests.map((t) => t.file)).toEqual(['tests/big.spec.ts']);
      expect(ctx.source.map((s) => s.file)).toEqual(['src/plan.ts']);
      expect(ctx.openapi).toBe('openapi: 3.0.0');
      expect(ctx.sources).toEqual(expect.arrayContaining(['tests/big.spec.ts', 'src/plan.ts', 'hints', 'openapi', 'walk:/dashboard']));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('общий лимит: не вошедшие файлы перечисляются', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gp-ctx-'));
    try {
      for (let i = 0; i < 16; i++) await writeFile(join(dir, `t${String(i).padStart(2, '0')}.spec.ts`), 'y'.repeat(MAX_FILE_CHARS));
      const ctx = await collectContext({ dir, area: 'a', areaCfg: { entry: '/x' }, walk });
      const used = ctx.tests.reduce((n, t) => n + t.text.length, 0) + JSON.stringify(ctx.walk).length;
      expect(used).toBeLessThanOrEqual(MAX_TOTAL_CHARS);
      expect(ctx.truncated.some((t) => t.startsWith('t15.spec.ts') && t.includes('не вошёл'))).toBe(true);
      expect(ctx.sources).not.toContain('t15.spec.ts');
      const names = ctx.truncated.map((t) => t.split(':')[0]);
      expect(new Set(names).size).toBe(names.length);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('учётные данные и бинарные файлы не читаются', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gp-ctx-'));
    try {
      await mkdir(join(dir, 'playwright/.auth'), { recursive: true });
      await mkdir(join(dir, 'src'));
      await writeFile(join(dir, 'playwright/.auth/user.spec.ts'), 'SECRET-A');
      await writeFile(join(dir, 'state.test.js'), 'SECRET-B');
      await writeFile(join(dir, '.env.spec.ts'), 'SECRET-C');
      await writeFile(join(dir, 'src/k.pem'), 'SECRET-D');
      await writeFile(join(dir, 'src/a.key'), 'SECRET-E');
      await writeFile(join(dir, 'src/bin.ts'), Buffer.from([65, 0, 66]));
      await writeFile(join(dir, 'src/ok.ts'), 'ok');
      const ctx = await collectContext({
        dir, area: 'a', walk, login: { storage_state: './state.test.js' },
        areaCfg: { entry: '/x', source: ['src/**', 'playwright/**'] },
      });
      const all = JSON.stringify(ctx);
      expect(all).not.toContain('SECRET');
      expect(ctx.source.map((s) => s.file)).toEqual(['src/ok.ts']);
      expect(ctx.tests).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('общий лимит считает walk и hints', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gp-ctx-'));
    try {
      await writeFile(join(dir, 'a.spec.ts'), 'z'.repeat(MAX_FILE_CHARS));
      const big: WalkResult = { pages: [], responses: [{ method: 'GET', path: '/api/x', status: 200, contentType: 'application/json', json: { d: 'q'.repeat(100_000) } }] };
      const ctx = await collectContext({ dir, area: 'a', areaCfg: { entry: '/x', hints: 'h'.repeat(MAX_FILE_CHARS + 5) }, walk: big });
      expect(ctx.hints!.length).toBe(MAX_FILE_CHARS);
      expect(ctx.truncated).toContain(`hints: урезан до ${MAX_FILE_CHARS} символов`);
      expect(ctx.truncated.some((t) => t.startsWith('walk:GET /api/x'))).toBe(true);
      expect(ctx.walk.responses[0]!.json).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('openapi: ближайший к корню; entry с query; ./ и {a,b} в глобах, пустой глоб в truncated', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gp-ctx-'));
    try {
      await mkdir(join(dir, 'docs'));
      await mkdir(join(dir, 'src'));
      await writeFile(join(dir, 'docs/openapi.json'), 'deep');
      await writeFile(join(dir, 'openapi.yml'), 'root');
      await writeFile(join(dir, 'a.spec.ts'), 'nothing');
      await writeFile(join(dir, 'b.spec.ts'), "goto('/billing')");
      await writeFile(join(dir, 'src/x.ts'), 'x');
      await writeFile(join(dir, 'src/y.js'), 'y');
      const ctx = await collectContext({ dir, area: 'a', walk, areaCfg: { entry: '/billing?tab=1', source: ['./src/*.{ts,js}', 'nope/**'] } });
      expect(ctx.openapi).toBe('root');
      expect(ctx.tests[0]!.file).toBe('b.spec.ts');
      expect(ctx.source.map((s) => s.file)).toEqual(['src/x.ts', 'src/y.js']);
      expect(ctx.truncated).toEqual(['nope/**: нет файлов']);
      expect(expandBraces('a/{b,c}/{d,e}')).toEqual(['a/b/d', 'a/b/e', 'a/c/d', 'a/c/e']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
