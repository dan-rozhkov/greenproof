// Смоук: каждый случай на buggy и clean поднимается, вход проходит, `walkArea` обходит область. Без модели.
// Запуск: node bench/e2e-bench/src/smoke.ts [--variants clean,buggy] [--ids a,b] [--out results/smoke-x.log]
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { walkArea } from '@greenproof/explore';
import { startCase, type SpawnFn, type Variant } from './host.ts';
import { fetchBench, loadManifest, type ManifestCase } from './source.ts';

export type SmokeResult = { id: string; variant: Variant; ok: boolean; reason?: string; bootMs: number };

export type SmokeOptions = {
  /** Корень репозитория greenproof: от него запускается storage_state_command. */
  repoRoot: string;
  variants?: Variant[];
  timeoutMs?: number;
  spawn?: SpawnFn;
  /** Вызывается после каждого результата (запись в журнал). */
  onResult?: (r: SmokeResult) => void;
};

const oneLine = (e: unknown): string => String((e as Error)?.message ?? e).split('\n').slice(0, 3).join(' | ').slice(0, 400);

export async function smoke(root: string, cases: ManifestCase[], opts: SmokeOptions): Promise<SmokeResult[]> {
  const variants = opts.variants ?? ['buggy', 'clean'];
  const results: SmokeResult[] = [];
  const push = (r: SmokeResult) => {
    results.push(r);
    opts.onResult?.(r);
  };
  for (const c of cases) {
    if (c.status === 'unbootable') continue;
    for (const variant of variants) {
      const t0 = Date.now();
      let host: Awaited<ReturnType<typeof startCase>>;
      try {
        host = await startCase(root, c, variant, {
          ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
          ...(opts.spawn ? { spawn: opts.spawn } : {}),
        });
      } catch (e) {
        push({ id: c.id, variant, ok: false, reason: `boot: ${oneLine(e)}`, bootMs: Date.now() - t0 });
        continue;
      }
      const bootMs = Date.now() - t0;
      try {
        const res = await walkArea({
          dir: opts.repoRoot,
          baseUrl: host.url,
          entry: c.entry,
          login: c.login,
          forbid: [],
          secrets: [],
          insecureTls: false,
          inheritEnv: true,
          timeoutMs: 60_000,
        });
        if (res.pages.length === 0) push({ id: c.id, variant, ok: false, reason: 'walk: нет страниц', bootMs });
        else push({ id: c.id, variant, ok: true, bootMs });
      } catch (e) {
        push({ id: c.id, variant, ok: false, reason: `walk: ${oneLine(e)}`, bootMs });
      } finally {
        await host.stop().catch(() => undefined);
      }
    }
  }
  return results;
}

const here = dirname(fileURLToPath(import.meta.url));

/** Entry point shared with `cli.ts smoke`: `args` are the flags after the command name. */
export async function main(args: string[] = process.argv.slice(2)): Promise<void> {
  const opt = (name: string): string | undefined => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const benchDir = resolve(here, '..');
  const repoRoot = resolve(benchDir, '../..');
  const root = await fetchBench(join(benchDir, '.cache/e2e-bench'));
  const ids = opt('ids')?.split(',');
  const cases = loadManifest(join(benchDir, 'cases.yml')).filter((c) => !ids || ids.includes(c.id));
  const variants = (opt('variants')?.split(',') ?? ['clean', 'buggy']) as Variant[];
  const out = resolve(opt('out') ?? join(benchDir, 'results', `smoke-${new Date().toISOString().replace(/[:.]/g, '-')}.log`));
  mkdirSync(dirname(out), { recursive: true });
  const log = (line: string) => {
    console.log(line);
    appendFileSync(out, `${line}\n`);
  };
  log(`# смоук ${cases.length} случаев × ${variants.join(',')}`);
  // Порядок: сначала все случаи на первой версии, затем на следующей — при нехватке времени clean закрыт целиком.
  for (const variant of variants) {
    await smoke(root, cases, {
      repoRoot,
      variants: [variant],
      onResult: (r) => log(JSON.stringify(r)),
    });
  }
  log('# готово');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) await main();
