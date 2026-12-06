// Кассета браузерной части explore: обход, проигрывание историй и проверка набора.
// Запись (GREENPROOF_BROWSER_RECORD=1) идёт через настоящий браузер и набор клиента и сохраняет результаты;
// без записи результаты берутся из файлов, браузер не поднимается. Так тесты оркестрации (ошибки модели,
// бюджеты, раунд 2) идут за секунды. Ключ проигрывания: шаги истории и номер повтора тех же шагов в прогоне,
// чтобы повторы для подтверждения находки (стенд меняется между ними) воспроизводились по порядку.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ExploreRunOptions } from '../src/explore.js';
import { playStory, type PlayOptions, type PlayResult } from '../src/player.js';
import { checkSuite, type CheckSuiteOptions, type SuiteVerdict } from '../src/suitecheck.js';
import { walkArea, type WalkResult } from '../src/walk.js';

export const browserCassettes = fileURLToPath(new URL('./fixtures/browser-cassette/', import.meta.url));
const recording = (): boolean => process.env.GREENPROOF_BROWSER_RECORD === '1';
const hash = (x: unknown): string => createHash('sha256').update(JSON.stringify(x)).digest('hex').slice(0, 16);

/** Отдаёт ход циклу событий, как настоящий ввод-вывод: таймер теста setTimeout(…, 0), поставленный раньше (сдвиг часов посреди истории), срабатывает до возврата. */
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 5));

function load<T>(file: string, what: string): T {
  if (!existsSync(file)) {
    throw new Error(`Нет записи ${what}: ${file}. Перезапишите кассету: GREENPROOF_BROWSER_RECORD=1 npx vitest run <файл теста>`);
  }
  return JSON.parse(readFileSync(file, 'utf8')) as T;
}

function save(file: string, value: unknown): void {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 1)}\n`);
}

/**
 * Опции `runExplore`/`runReplay` с браузерной частью из кассеты `name` (по одной на прогон: состояние стенда
 * у каждого прогона своё). Обход берётся из записи только если в `opts` его ещё нет.
 */
export async function withBrowserCassette(name: string, o: ExploreRunOptions): Promise<ExploreRunOptions> {
  const dir = join(browserCassettes, name);
  const seen = new Map<string, number>();
  const play = async (p: PlayOptions): Promise<PlayResult> => {
    const k = hash(p.story.steps);
    const n = (seen.get(k) ?? 0) + 1;
    seen.set(k, n);
    const file = join(dir, `play-${k}-${n}.json`);
    if (!recording()) {
      await tick();
      return load<PlayResult>(file, `проигрывания ${p.story.id}`);
    }
    const r = await playStory(p);
    save(file, r);
    return r;
  };
  const suite = async (s: CheckSuiteOptions): Promise<SuiteVerdict> => {
    const file = join(dir, `suite-${hash({ law: s.finding.law, facts: s.finding.facts, actual: s.finding.actual })}.json`);
    if (!recording()) {
      await tick();
      return load<SuiteVerdict>(file, `проверки набора по ${s.finding.law}`);
    }
    const v = await checkSuite(s);
    save(file, v);
    return v;
  };
  let walk: WalkResult | undefined = o.walk;
  if (!walk) {
    const file = join(dir, 'walk.json');
    if (recording()) {
      walk = await walkArea({
        dir: o.dir,
        baseUrl: o.baseUrl,
        entry: o.areaCfg.entry,
        ...(o.cfg.login ? { login: o.cfg.login } : {}),
        forbid: o.cfg.forbid,
        secrets: o.secrets,
        env: o.config.env,
        insecureTls: o.config.app.insecure_tls,
        timeoutMs: o.stepTimeoutMs ?? 60_000,
      });
      save(file, walk);
    } else walk = load<WalkResult>(file, 'обхода');
  }
  return { ...o, walk, play, suite };
}
