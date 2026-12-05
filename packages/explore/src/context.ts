import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { matchGlob } from '@greenproof/engine';
import type { ExploreConfig } from './config.js';
import type { WalkResult } from './walk.js';

export interface AreaContext {
  tests: { file: string; text: string }[];
  hints?: string;
  openapi?: string;
  source: { file: string; text: string }[];
  walk: WalkResult;
  /** Урезанное и не вошедшее в контекст (попадает в отчёт). */
  truncated: string[];
  /** Допустимые значения `source` закона. */
  sources: string[];
}

export const MAX_FILE_CHARS = 8_000;
export const MAX_TOTAL_CHARS = 120_000;

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist']);
const TEST_RE = /\.(spec|test)\.(ts|js|mjs)$/;
const OPENAPI_RE = /^openapi\.(json|ya?ml)$/;

async function listFiles(root: string, maxDepth = Infinity): Promise<string[]> {
  const out: string[] = [];
  async function go(rel: string, depth: number): Promise<void> {
    let entries;
    try {
      entries = await readdir(join(root, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name) && depth < maxDepth) await go(r, depth + 1);
      } else if (e.isFile()) out.push(r);
    }
  }
  await go('', 0);
  return out.sort();
}

export async function collectContext(opts: {
  dir: string;
  area: string;
  areaCfg: ExploreConfig['areas'][string];
  walk: WalkResult;
}): Promise<AreaContext> {
  const { dir, areaCfg, walk } = opts;
  const truncated: string[] = [];
  let total = 0;

  const needles = [areaCfg.entry, ...walk.responses.map((r) => r.path)].filter((n) => n !== '/');
  const all = await listFiles(dir);

  const read = async (file: string): Promise<string | null> => {
    let text: string;
    try {
      text = await readFile(join(dir, file), 'utf8');
    } catch {
      return null;
    }
    return text;
  };

  const load = async (files: string[]): Promise<{ file: string; text: string }[]> => {
    const res: { file: string; text: string }[] = [];
    for (const file of files) {
      const text = await read(file);
      if (text === null) continue;
      if (total >= MAX_TOTAL_CHARS) {
        truncated.push(`${file}: не вошёл в контекст (лимит ${MAX_TOTAL_CHARS} символов)`);
        continue;
      }
      let body = text;
      if (body.length > MAX_FILE_CHARS) {
        body = body.slice(0, MAX_FILE_CHARS);
        truncated.push(`${file}: урезан до ${MAX_FILE_CHARS} символов`);
      }
      if (total + body.length > MAX_TOTAL_CHARS) {
        body = body.slice(0, MAX_TOTAL_CHARS - total);
        if (!truncated.includes(`${file}: урезан до ${MAX_FILE_CHARS} символов`)) truncated.push(`${file}: урезан по общему лимиту ${MAX_TOTAL_CHARS} символов`);
      }
      total += body.length;
      res.push({ file, text: body });
    }
    return res;
  };

  // Тесты: сначала упоминающие entry или путь из ответов, затем по алфавиту.
  const testFiles: { file: string; score: number }[] = [];
  for (const file of all.filter((f) => TEST_RE.test(f))) {
    const text = (await read(file)) ?? '';
    testFiles.push({ file, score: needles.some((n) => text.includes(n)) ? 1 : 0 });
  }
  testFiles.sort((a, b) => b.score - a.score || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  const tests = await load(testFiles.map((t) => t.file));

  const globs = areaCfg.source ?? [];
  const sourceFiles = all.filter((f) => !TEST_RE.test(f) && globs.some((g) => matchGlob(g, f)));
  const source = await load(sourceFiles);

  let openapi: string | undefined;
  const oaFile = (await listFiles(dir, 2)).find((f) => OPENAPI_RE.test(f.split('/').pop()!));
  if (oaFile) {
    const text = await read(oaFile);
    if (text !== null) {
      let body = text;
      if (body.length > MAX_FILE_CHARS) {
        body = body.slice(0, MAX_FILE_CHARS);
        truncated.push(`${oaFile}: урезан до ${MAX_FILE_CHARS} символов`);
      }
      openapi = body;
    }
  }

  const sources = [
    ...tests.map((t) => t.file),
    ...source.map((s) => s.file),
    ...(areaCfg.hints ? ['hints'] : []),
    ...(openapi !== undefined ? ['openapi'] : []),
    ...walk.pages.map((p) => `walk:${p.path}`),
  ];

  return {
    tests,
    ...(areaCfg.hints ? { hints: areaCfg.hints } : {}),
    ...(openapi !== undefined ? { openapi } : {}),
    source,
    walk,
    truncated,
    sources,
  };
}
