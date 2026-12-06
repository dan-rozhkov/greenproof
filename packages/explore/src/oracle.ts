import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { AREA_NAME_RE } from './config.js';
import type { Observation, Step } from './observe.js';

export type Fact =
  | { kind: 'net'; method: string; path: string; json: string; expected: unknown; actual: unknown }
  | { kind: 'screen'; role: string; name: string; expected: string; actual: string };

export interface Violation {
  law: string;
  /** Для человека. */
  expected: string;
  actual: string;
  /** Для движка: где именно расхождение. */
  facts: Fact[];
  evidence: string[];
}

/** Модель области (интерфейс, который реализует код оракула): из действий и прошлого состояния вычисляет, что должно быть, и сверяет с наблюдением. */
export interface AreaOracle<S> {
  initial(obs: Observation): S;
  apply(state: S, step: Step, obs: Observation): S;
  check(state: S, obs: Observation): Violation[];
}

/** Скомпилированный (стёртые типы) оракул; выполняется только в дочернем процессе, см. `checkStory`. */
export interface CompiledOracle {
  readonly script: string;
}

/** Wall-clock таймаут vm на один вызов initial/apply/check (разбор аргументов в него не входит). */
export const CALL_TIMEOUT_MS = 2000;
/** Жёсткий предел на весь дочерний процесс (SIGKILL): страховка, если таймаут vm не сработал; растёт с числом прогонов в пакете. */
export const hardTimeoutMs = (runs: number): number => Math.min(120_000, 15_000 + 500 * runs);

/** Сбой стоит повторить один раз: таймаут или процесс без ответа (под нагрузкой). Исключение из кода оракула — нет. */
export const isRetryableFailure = (message: string): boolean => /Script execution timed out|завершился без ответа/.test(message);

const factSchema = z.union([
  z.object({ kind: z.literal('net'), method: z.string(), path: z.string(), json: z.string(), expected: z.unknown(), actual: z.unknown() }),
  z.object({ kind: z.literal('screen'), role: z.string(), name: z.string(), expected: z.string(), actual: z.string() }),
]);
const violationSchema = z.object({
  law: z.string(),
  expected: z.string(),
  actual: z.string(),
  facts: z.array(factSchema),
  evidence: z.array(z.string()).default([]),
});

export function oraclePath(dir: string, area: string): string {
  if (!AREA_NAME_RE.test(area)) throw new Error(`Недопустимое имя области "${area}": латиница, цифры, _ и -`);
  return join(dir, 'greenproof', 'oracles', `${area}.ts`);
}

/** Node убирает типы без ts-компилятора (в TS 7 нет JS-API транспиляции); enum и прочий не стираемый синтаксис не поддерживается. */
function stripTypes(source: string): string {
  const orig = process.emitWarning;
  process.emitWarning = (() => undefined) as typeof process.emitWarning;
  try {
    return stripTypeScriptTypes(source, { mode: 'strip' });
  } finally {
    process.emitWarning = orig;
  }
}

/** ESM-экспорты → присваивания в `exports`: `export default x` и `export const|let|var|function|class name`. */
function toScript(js: string): string {
  const names: string[] = [];
  const body = js
    .replace(/^[ \t]*export\s+default\s+/m, 'exports.default = ')
    .replace(/^([ \t]*)export\s+(const|let|var|function\*?|class)\s+([A-Za-z_$][\w$]*)/gm, (_m, ind: string, kw: string, name: string) => {
      names.push(name);
      return `${ind}${kw} ${name}`;
    });
  return `${body}\n${names.map((n) => `exports.${n} = ${n};`).join('\n')}`;
}

export class OracleError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'OracleError';
  }
}

const oneLine = (e: unknown): string => String((e as Error)?.message ?? e).split('\n')[0]!.slice(0, 300);

/**
 * Код дочернего процесса (`node --permission -e`). Файлы, сеть, дочерние процессы, воркеры и аддоны запрещены моделью
 * разрешений Node (ни одного `--allow-*`), окружение пустое. Модельный код живёт в контексте `vm` без объекта-песочницы
 * хоста (`DONT_CONTEXTIFY`): ни одного объекта хоста внутри, строки наружу — только JSON.
 */
const CHILD_SOURCE = String.raw`(() => {
const vm = require('node:vm');
const fs = require('node:fs');
const T = ${CALL_TIMEOUT_MS};
const done = (o) => { process.stdout.write(JSON.stringify(o), () => process.exit(0)); };
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
// permission model не ограничивает сигналы: убираем способы послать их родителю
process.kill = undefined; process._kill = undefined; process.binding = undefined; process.dlopen = undefined;
const msg = (e) => String((e && e.message) || e).split('\n')[0].slice(0, 300);
// Свежий контекст на каждый прогон: состояние модуля оракула не перетекает между прогонами пакета.
// До кода оракула сохраняем нативные JSON.parse/stringify: разбор аргументов идёт вне таймаута, но не подменяем его модельным кодом.
const load = () => {
  const ctx = vm.createContext(vm.constants.DONT_CONTEXTIFY, { codeGeneration: { strings: false, wasm: false } });
  const run = (code, timeout) => vm.runInContext(code, ctx, { timeout: timeout || T });
  try {
    run('var exports = {}; var __JP = JSON.parse, __JS = JSON.stringify;');
    new vm.Script(input.script, { filename: 'oracle.ts', importModuleDynamically: undefined }).runInContext(ctx, { timeout: T });
  } catch (e) { return { phase: 'load', error: msg(e) }; }
  let shape;
  try {
    shape = run('(function(){var o = exports.default || exports.oracle; return !!o && typeof o.initial === "function" && typeof o.apply === "function" && typeof o.check === "function";})()');
    run('var __o = exports.default || exports.oracle, __m, __s, __a; var __call = function () { try { var r = __o[__m].apply(__o, __a); return __JS({ ok: r === undefined ? null : r }); } catch (e) { var t; try { t = String((e && e.message) || e); } catch (_) { t = "ошибка"; } return __JS({ err: t.split("\\n")[0].slice(0, 300) }); } };');
  } catch (e) { return { phase: 'load', error: msg(e) }; }
  if (shape !== true) return { phase: 'shape' };
  return { phase: 'ok', ctx, run };
};
const call = (L, m, args) => {
  let out;
  try {
    L.ctx.__m = m; L.ctx.__s = JSON.stringify(args);
    L.run('__a = __JP(__s);', 10000); // без таймаута вызова
    out = L.run('__call()'); // таймаут только на выполнение кода оракула
  } catch (e) { const x = new Error(m + ' упал: ' + msg(e)); x.retry = true; throw x; }
  let r;
  try { r = JSON.parse(String(out)); } catch (e) { throw new Error(m + ' вернул значение, не совместимое с JSON'); }
  if (r.err !== undefined) throw new Error(m + ' упал: ' + r.err);
  return r.ok;
};
const story = (steps, observations) => {
  const L = load();
  if (L.phase !== 'ok') throw new Error(L.phase === 'shape' ? 'оракул не загрузился' : L.error);
  const violations = [];
  if (observations.length > 0) {
    let state = call(L, 'initial', [observations[0]]);
    const add = (res, step) => { if (!Array.isArray(res)) throw new Error('check вернул не массив'); for (const v of res) violations.push({ v, step }); };
    add(call(L, 'check', [state, observations[0]]), 0);
    for (let i = 1; i < observations.length; i++) {
      if (!steps[i]) break;
      state = call(L, 'apply', [state, steps[i], observations[i]]);
      add(call(L, 'check', [state, observations[i]]), i);
    }
  }
  return violations;
};
if (input.mode === 'probe') {
  const L = load();
  done(L.phase === 'ok' ? { phase: 'ok' } : L);
  return;
}
const results = input.runs.map((r) => {
  for (let attempt = 0; ; attempt++) {
    try { return { violations: story(r.steps, r.observations) }; }
    catch (e) { if (e.retry && attempt === 0) continue; return { error: msg(e) }; }
  }
});
done({ phase: 'ok', results });
})();`;

interface ChildReply {
  phase: 'load' | 'shape' | 'ok';
  error?: string;
  results?: ({ violations: { v: unknown; step: number }[] } | { error: string })[];
}

/** Один запуск изолированного дочернего процесса: пустое окружение, временный cwd, жёсткий таймаут с убийством. */
function runChild(input: unknown, timeoutMs: number): ChildReply {
  const cwd = mkdtempSync(join(tmpdir(), 'greenproof-oracle-run-'));
  try {
    const r = spawnSync(process.execPath, ['--permission', '--disallow-code-generation-from-strings', '-e', CHILD_SOURCE], {
      input: JSON.stringify(input),
      env: {},
      cwd,
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      maxBuffer: 64 * 1024 * 1024,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    if (r.error) throw new Error(`процесс оракула не отработал: ${oneLine(r.error)}`);
    try {
      return JSON.parse(r.stdout) as ChildReply;
    } catch {
      throw new Error(`процесс оракула завершился без ответа (код ${r.status ?? r.signal})`);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

/**
 * Компилирует исходник оракула (TS) и проверяет его загрузку в дочернем процессе. Сам оракул исполняется только там:
 * процесс под моделью разрешений Node (`--permission` без `--allow-*`: нет файлов, сети, дочерних процессов), с пустым
 * окружением, временным cwd и жёстким таймаутом; внутри процесса модельный код живёт в контексте `vm` без объектов хоста,
 * без `eval`/`new Function`/`import()`; каждый вызов ограничен CALL_TIMEOUT_MS. Состояние и аргументы ходят через JSON.
 */
export async function compileOracle(source: string): Promise<CompiledOracle> {
  let script: string;
  try {
    const js = stripTypes(source);
    // import() даёт отклонённый промис без владельца, поэтому запрещён на входе
    if (/\bimport\s*\(|\bimport\.meta\b/.test(js)) throw new Error('import() и import.meta в оракуле запрещены');
    script = toScript(js);
  } catch (e) {
    throw new OracleError(`Оракул не компилируется: ${oneLine(e)}`, { cause: e });
  }
  let reply: ChildReply;
  try {
    reply = runChild({ mode: 'probe', script }, hardTimeoutMs(1));
  } catch (e) {
    throw new OracleError(`Оракул не загрузился: ${oneLine(e)}`, { cause: e });
  }
  if (reply.phase === 'load') {
    const msg = reply.error ?? '';
    throw new OracleError(/SyntaxError|Unexpected|Invalid|missing/i.test(msg) ? `Оракул не компилируется: ${msg}` : `Оракул упал при загрузке: ${msg}`);
  }
  if (reply.phase !== 'ok') throw new OracleError('Оракул должен экспортировать объект с методами initial, apply, check (export default или export const oracle)');
  return { script };
}

export type CheckResult = { violations: (Violation & { step: number })[]; error?: string };

/**
 * Прогоняет оракул по пакету историй в ОДНОМ дочернем процессе (тот же песок: --permission без грантов, пустое окружение,
 * временный cwd, vm без объектов хоста, SIGKILL по общему пределу). Каждая история — свежий контекст vm и свой результат:
 * сбой одной (исключение, таймаут, неверный ответ) даёт `error` только ей. Сбой по таймауту повторяется один раз;
 * если процесс не дал ответа, повторяется весь пакет один раз.
 */
export function checkStories(oracle: CompiledOracle, runs: { steps: Step[]; observations: Observation[] }[]): CheckResult[] {
  if (runs.length === 0) return [];
  const fail = (e: unknown): CheckResult[] => runs.map(() => ({ violations: [], error: oneLine(e) }));
  let reply: ChildReply;
  try {
    const input = { mode: 'story', script: oracle.script, runs };
    try {
      reply = runChild(input, hardTimeoutMs(runs.length));
    } catch (e) {
      if (!isRetryableFailure(oneLine(e))) throw e;
      reply = runChild(input, hardTimeoutMs(runs.length));
    }
    if (reply.phase !== 'ok') throw new Error(reply.error ?? 'оракул не загрузился');
    if (!reply.results || reply.results.length !== runs.length) throw new Error('процесс оракула вернул неполный ответ');
  } catch (e) {
    return fail(e);
  }
  return reply.results.map((r): CheckResult => {
    if ('error' in r) return { violations: [], error: r.error };
    try {
      const out: (Violation & { step: number })[] = [];
      for (const { v, step } of r.violations) {
        const res = violationSchema.safeParse(v);
        if (!res.success) {
          throw new OracleError(`Оракул: check вернул нарушения неверного вида: ${res.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`);
        }
        out.push({ ...(res.data as Violation), step });
      }
      return { violations: out };
    } catch (e) {
      return { violations: [], error: oneLine(e) };
    }
  });
}

/**
 * Прогоняет оракул по записанным наблюдениям: `initial` из первого, `apply` и `check` после каждого следующего.
 * Исключение, таймаут или неверный ответ → `error`, нарушений нет (закон «оракул не построен», прогон идёт дальше).
 */
export function checkStory(oracle: CompiledOracle, steps: Step[], observations: Observation[]): CheckResult {
  return checkStories(oracle, [{ steps, observations }])[0]!;
}
