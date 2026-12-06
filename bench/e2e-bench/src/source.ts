// Источник бенчмарка e2e-bench: закреплённый коммит, чтение их случаев и наш манифест.
// Данные бенчмарка в git не попадают: клон живёт в .cache/, в репозитории только наши скрипты и манифест.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { parse } from 'yaml';
import { z } from 'zod';

export const BENCH_REPO = 'https://github.com/e2e-inc/e2e-bench';
export const BENCH_COMMIT = '4fcb6522f094eb9bbd86bfed1e548b9156b8ebb2';

/** Запуск внешней команды; подменяется в тестах. Возвращает stdout. */
export type Exec = (cmd: string, args: string[]) => Promise<string>;

const execFileAsync = promisify(execFile);
export const defaultExec: Exec = async (cmd, args) => (await execFileAsync(cmd, args, { maxBuffer: 64 * 1024 * 1024 })).stdout;

/** Клонирует e2e-bench в `dir` (если клона нет), ставит BENCH_COMMIT и проверяет HEAD. Возвращает `dir`. */
export async function fetchBench(dir: string, exec: Exec = defaultExec): Promise<string> {
  if (!existsSync(join(dir, '.git'))) await exec('git', ['clone', '--quiet', BENCH_REPO, dir]);
  await exec('git', ['-C', dir, 'checkout', '--quiet', BENCH_COMMIT]);
  const head = (await exec('git', ['-C', dir, 'rev-parse', 'HEAD'])).trim();
  if (head !== BENCH_COMMIT) throw new Error(`HEAD клона ${dir} — ${head}, ожидался ${BENCH_COMMIT}`);
  return dir;
}

export type BenchCase = { id: string; app: string; title: string; bug: string; decoy: string; context: string };

/** Их `cases.ts` без импортов: Node снимает типы, берём `REAL_WORLD_CASES`. */
export async function loadBenchCases(root: string): Promise<BenchCase[]> {
  const file = join(root, 'apps/runner/src/real-world/cases.ts');
  const mod = (await import(pathToFileURL(file).href)) as { REAL_WORLD_CASES: BenchCase[] };
  return mod.REAL_WORLD_CASES.map(({ id, app, title, bug, decoy, context }) => ({ id, app, title, bug, decoy, context }));
}

/** Разбирает строковый литерал в `src[i]` (', " или ` без подстановок); возвращает значение и позицию после него. */
function readLiteral(src: string, i: number): { value: string; end: number } | undefined {
  const quote = src[i];
  if (quote !== "'" && quote !== '"' && quote !== '`') return undefined;
  let value = '';
  for (let j = i + 1; j < src.length; j++) {
    const ch = src[j]!;
    if (ch === '\\') {
      const next = src[++j] ?? '';
      value += next === 'n' ? '\n' : next === 't' ? '\t' : next;
    } else if (ch === quote) return { value, end: j + 1 };
    else value += ch;
  }
  return undefined;
}

const skipSpace = (src: string, i: number): number => {
  while (i < src.length && /\s/.test(src[i]!)) i++;
  return i;
};

/** Литерал или цепочка `'a' + "b"` с позиции i; не-литералы обрывают разбор. */
function readConcat(src: string, i: number): string | undefined {
  let out = '';
  let pos = skipSpace(src, i);
  for (;;) {
    const lit = readLiteral(src, pos);
    if (!lit) return out === '' ? undefined : out;
    out += lit.value;
    pos = skipSpace(src, lit.end);
    if (src[pos] !== '+') return out;
    pos = skipSpace(src, pos + 1);
  }
}

/** Блок `test("<title>", …)` из тестов приложения, сжатый до строковых литералов agent.act/assert/extract. */
export function extractCaseTest(root: string, c: BenchCase): string {
  const src = readFileSync(join(root, 'apps/real-world', c.app, 'tests.e2e.ts'), 'utf8');
  const head = `test(${JSON.stringify(c.title)}`;
  const start = src.indexOf(head);
  if (start < 0) throw new Error(`в ${c.app}/tests.e2e.ts нет теста «${c.title}»`);
  const endMark = src.indexOf('\n});', start);
  const block = src.slice(start, endMark < 0 ? undefined : endMark);
  const lines: string[] = [];
  for (const m of block.matchAll(/agent\.(act|assert|extract)\(\s*/g)) {
    const text = readConcat(block, m.index + m[0].length);
    if (text !== undefined) lines.push(`agent.${m[1]}: ${text}`);
  }
  return lines.join('\n');
}

const LoginSchema = z.union([
  z.object({ form: z.object({ url: z.string(), user: z.string(), password: z.string() }).strict() }).strict(),
  z.object({ storage_state_command: z.string(), storage_state: z.string() }).strict(),
]);

const ManifestCaseSchema = z
  .object({
    id: z.string(),
    app: z.string(),
    entry: z.string().startsWith('/'),
    login: LoginSchema,
    split: z.enum(['dev', 'heldout']),
    status: z.enum(['ok', 'unbootable']),
    note: z.string().optional(),
    /** The app's own public repository and the release of each variant: explore reads its tests and docs (`explore.repo`). */
    repo: z
      .object({
        url: z.string().url(),
        refs: z.object({ buggy: z.string().min(1), clean: z.string().min(1), decoy: z.string().min(1) }).strict(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type ManifestCase = z.infer<typeof ManifestCaseSchema>;

export function loadManifest(path: string): ManifestCase[] {
  return z.array(ManifestCaseSchema).parse(parse(readFileSync(path, 'utf8')));
}

const sha = (id: string) => createHash('sha256').update(`greenproof-e2e-bench-v1:${id}`).digest('hex');

/** Решение 9: 8 id с наименьшим sha256("greenproof-e2e-bench-v1:" + id) среди `allIds` — dev, остальные heldout. */
export function splitOf(id: string, allIds: readonly string[]): 'dev' | 'heldout' {
  const dev = [...allIds].sort((a, b) => (sha(a) < sha(b) ? -1 : 1)).slice(0, 8);
  return dev.includes(id) ? 'dev' : 'heldout';
}
