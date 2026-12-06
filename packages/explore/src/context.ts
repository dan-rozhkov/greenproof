import { readdir, readFile } from 'node:fs/promises';
import { join, normalize } from 'node:path';
import type { SpecExcerpt } from './spec.js';
import { matchGlob } from '@greenproof/engine';
import type { ExploreConfig } from './config.js';
import type { WalkResult } from './walk.js';

export interface AreaContext {
  tests: { file: string; text: string }[];
  hints?: string;
  openapi?: string;
  source: { file: string; text: string }[];
  walk: WalkResult;
  /** Урезанное и не вошедшее в контекст (попадает в отчёт): одна запись на файл. */
  truncated: string[];
  /** Допустимые значения `source` закона. */
  sources: string[];
  /** Spec excerpts of the app's own repository for the input fields (filled before relation drafting). */
  spec?: SpecExcerpt[];
  /** Absolute root of the app's repository (`explore.repo`) where specs are searched. */
  repoRoot?: string;
  /** Fields the cached `spec` was searched for (a later request for other fields searches again). */
  specFields?: { key: string; keywords: string[] }[];
  /** Absolute paths inside the repository that spec search skips (greenproof's own output). */
  specExclude?: string[];
  /** Absolute path of the login storage_state file: never read as a spec. */
  specStateFile?: string;
}

export const MAX_FILE_CHARS = 8_000;
export const MAX_TOTAL_CHARS = 120_000;
/** Доля общего лимита, отведённая под снимки и JSON обхода. */
export const MAX_WALK_CHARS = 60_000;

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist']);
const TEST_RE = /\.(spec|test)\.(ts|js|mjs)$/;
const OPENAPI_RE = /^openapi\.(json|ya?ml)$/;
/** Файлы с учётными данными в модель не уходят. */
export const SECRET_GLOBS = [
  '**/.auth/**', '**/.env*', '**/*.env', '**/*.pem', '**/*.key', '**/*.p12', '**/id_rsa*', '**/credentials*.json',
  '**/secrets.*', '**/*.secret*', '**/.npmrc', '**/.pypirc', '**/docker-compose*', '**/compose.y*ml',
];
/** Any file whose name says it holds secrets or credentials. */
export const SECRET_NAME_RE = /secret|credential/i;

/** A file that must never reach the model: credential globs, secret-looking names and the login storage_state file. */
export function isSecretFile(rel: string, stateFile?: string): boolean {
  const base = rel.split('/').pop()!;
  return rel === stateFile || SECRET_NAME_RE.test(base) || SECRET_GLOBS.some((g) => matchGlob(g, rel));
}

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

/** `a/{b,c}/d` → `a/b/d`, `a/c/d`. */
export function expandBraces(glob: string): string[] {
  const m = /\{([^{}]*)\}/.exec(glob);
  if (!m) return [glob];
  return m[1]!.split(',').flatMap((alt) => expandBraces(glob.slice(0, m.index) + alt + glob.slice(m.index + m[0].length)));
}

const stripDot = (p: string): string => normalize(p).replace(/^(\.\/)+/, '').replace(/\\/g, '/');

export async function collectContext(opts: {
  dir: string;
  area: string;
  areaCfg: ExploreConfig['areas'][string];
  walk: WalkResult;
  login?: ExploreConfig['login'];
}): Promise<AreaContext> {
  const { dir, areaCfg } = opts;
  const truncated: string[] = [];

  // Hints и обход идут первыми: они нужны для заземления целиком, файлам остаётся остаток лимита.
  let hints = areaCfg.hints;
  if (hints !== undefined && hints.length > MAX_FILE_CHARS) {
    truncated.push(`hints: урезан до ${MAX_FILE_CHARS} символов`);
    hints = hints.slice(0, MAX_FILE_CHARS);
  }
  const walk = fitWalk(opts.walk, truncated);
  let remaining = MAX_TOTAL_CHARS - (hints?.length ?? 0) - JSON.stringify(walk).length;

  const entryPath = areaCfg.entry.replace(/[?#].*$/, '');
  const needles = [entryPath, ...walk.responses.map((r) => r.path)].filter((n) => n !== '/' && n !== '');
  const all = await listFiles(dir);

  const stateFile = opts.login && !('form' in opts.login) ? stripDot(opts.login.storage_state) : undefined;
  const isSecret = (f: string): boolean => isSecretFile(f, stateFile);

  const read = async (file: string): Promise<string | null> => {
    if (isSecret(file)) return null;
    let buf: Buffer;
    try {
      buf = await readFile(join(dir, file));
    } catch {
      return null;
    }
    if (buf.subarray(0, 8192).includes(0)) return null;
    return buf.toString('utf8');
  };

  const load = async (files: string[]): Promise<{ file: string; text: string }[]> => {
    const res: { file: string; text: string }[] = [];
    for (const file of files) {
      const text = await read(file);
      if (text === null) continue;
      if (remaining <= 0) {
        truncated.push(`${file}: не вошёл в контекст (лимит ${MAX_TOTAL_CHARS} символов)`);
        continue;
      }
      const len = Math.min(text.length, MAX_FILE_CHARS, remaining);
      if (len < text.length) truncated.push(`${file}: урезан до ${len} символов`);
      remaining -= len;
      res.push({ file, text: text.slice(0, len) });
    }
    return res;
  };

  // openapi: ближайший к корню, при равной глубине — по имени.
  let openapi: string | undefined;
  const oaCandidates = (await listFiles(dir, 2))
    .filter((f) => OPENAPI_RE.test(f.split('/').pop()!))
    .sort((a, b) => a.split('/').length - b.split('/').length || (a < b ? -1 : a > b ? 1 : 0));
  const oa = await load(oaCandidates.slice(0, 1));
  if (oa[0]) openapi = oa[0].text;
  const oaFile = oa[0]?.file;

  // Тесты: сначала упоминающие entry или путь из ответов, затем по алфавиту.
  const testFiles: { file: string; score: number }[] = [];
  for (const file of all.filter((f) => TEST_RE.test(f))) {
    const text = (await read(file)) ?? '';
    testFiles.push({ file, score: needles.some((n) => text.includes(n)) ? 1 : 0 });
  }
  testFiles.sort((a, b) => b.score - a.score || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  const tests = await load(testFiles.map((t) => t.file));

  const globs = (areaCfg.source ?? []).flatMap((g) => expandBraces(g).map(stripDot).map((x) => ({ orig: g, glob: x })));
  const origins = new Map<string, boolean>();
  const sourceFiles = new Set<string>();
  for (const { orig, glob } of globs) {
    const hit = all.filter((f) => !TEST_RE.test(f) && matchGlob(glob, f));
    origins.set(orig, (origins.get(orig) ?? false) || hit.length > 0);
    hit.forEach((f) => sourceFiles.add(f));
  }
  for (const [g, ok] of origins) if (!ok) truncated.push(`${g}: нет файлов`);
  const source = await load([...sourceFiles].sort());

  const sources = [
    ...tests.map((t) => t.file),
    ...source.map((s) => s.file),
    ...(hints ? ['hints'] : []),
    ...(oaFile !== undefined ? ['openapi'] : []),
    ...walk.pages.map((p) => `walk:${p.path}`),
  ];

  return {
    tests,
    ...(hints ? { hints } : {}),
    ...(openapi !== undefined ? { openapi } : {}),
    source,
    walk,
    truncated,
    sources,
  };
}

/** Снимки режутся до MAX_FILE_CHARS, JSON-тела выбрасываются с конца, пока обход не влезет в MAX_WALK_CHARS. */
function fitWalk(w: WalkResult, truncated: string[]): WalkResult {
  const pages = w.pages.map((p) => {
    if (p.aria.length <= MAX_FILE_CHARS) return p;
    truncated.push(`walk:${p.path}: урезан до ${MAX_FILE_CHARS} символов`);
    return { ...p, aria: p.aria.slice(0, MAX_FILE_CHARS) };
  });
  const responses = w.responses.map((r) => ({ ...r }));
  let size = JSON.stringify({ pages, responses }).length;
  for (let i = responses.length - 1; i >= 0 && size > MAX_WALK_CHARS; i--) {
    const r = responses[i]!;
    if (r.json === undefined) continue;
    size -= JSON.stringify(r.json).length;
    delete r.json;
    truncated.push(`walk:${r.method} ${r.path}: JSON не вошёл в контекст (лимит ${MAX_WALK_CHARS} символов на обход)`);
  }
  return { pages, responses };
}
