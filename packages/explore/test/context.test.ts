import { describe, it, expect } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectContext, MAX_FILE_CHARS } from '../src/context.js';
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
      expect(ctx.tests.length).toBe(15);
      expect(ctx.truncated.some((t) => t.startsWith('t15.spec.ts') && t.includes('не вошёл'))).toBe(true);
      expect(ctx.sources).not.toContain('t15.spec.ts');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
