import { normalizePath } from '../ids.js';

/** Файл похож на тест: `*.spec.*`, `*.test.*`, `*_test.*`, `test_*.py`. */
export function isTestLike(path: string): boolean {
  const base = normalizePath(path).split('/').pop() ?? '';
  return /\.(spec|test)\.[^.]+$/i.test(base) || /_test\.[^.]+$/i.test(base) || /^test_.+\.py$/i.test(base);
}

/** Последний сегмент имени после `›`. */
export function testTitle(name: string): string {
  const parts = name.split('›');
  return (parts[parts.length - 1] ?? '').trim();
}

export interface TargetMatch {
  targetIds: Set<string>;
  /** id теста → путь изменённого файла. */
  byTest: Map<string, string>;
  /** Тестоподобные изменённые пути без совпадения с отчётом. */
  unmatched: string[];
}

const key = (p: string) => normalizePath(p).toLowerCase();

/**
 * Тест сопоставлен, если путь изменённого файла равен его `file` или оканчивается на `/<file>`.
 * Неоднозначность (несколько файлов на один `file`) — тест берётся: лишний в цели безопаснее пропущенного.
 */
export function matchTargets(changedFiles: string[], tests: { id: string; file: string }[]): TargetMatch {
  const targetIds = new Set<string>();
  const byTest = new Map<string, string>();
  const used = new Set<string>();
  const changed = changedFiles.map((p) => ({ path: p, k: key(p) }));
  for (const t of tests) {
    const f = key(t.file);
    if (f === '') continue;
    // junit с абсолютным путём вне корня набора (симлинки, /private/tmp): совпадение по суффиксу уже с его стороны
    const absolute = f.startsWith('/') || /^[a-z]:\//.test(f);
    for (const c of changed) {
      if (c.k === f || c.k.endsWith(`/${f}`) || (absolute && f.endsWith(`/${c.k}`))) {
        targetIds.add(t.id);
        if (!byTest.has(t.id)) byTest.set(t.id, c.path);
        used.add(c.path);
      }
    }
  }
  const unmatched = changedFiles.filter((p) => isTestLike(p) && !used.has(p));
  return { targetIds, byTest, unmatched };
}

/** `null` (файла нет в базе) — тест новый; иначе новый, если заголовок не встречается в тексте базы. */
export function isNewTest(testName: string, baseSource: string | null): boolean {
  if (baseSource === null) return true;
  return !baseSource.includes(testTitle(testName));
}
