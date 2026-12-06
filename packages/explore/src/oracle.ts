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

const CALL_TIMEOUT_MS = 1000;
/** Жёсткий предел на весь дочерний процесс: страховка, если таймаут vm не сработал. */
const HARD_TIMEOUT_MS = 15_000;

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
const ctx = vm.createContext(vm.constants.DONT_CONTEXTIFY, { codeGeneration: { strings: false, wasm: false } });
// permission model не ограничивает сигналы: убираем способы послать их родителю
process.kill = undefined; process._kill = undefined; process.binding = undefined; process.dlopen = undefined;
const run = (code) => vm.runInContext(code, ctx, { timeout: T });
try {
  run('var exports = {};');
  new vm.Script(input.script, { filename: 'oracle.ts', importModuleDynamically: undefined }).runInContext(ctx, { timeout: T });
} catch (e) {
  done({ phase: 'load', error: String((e && e.message) || e).split('\n')[0].slice(0, 300) });
  return;
}
let shape;
try {
  shape = run('(function(){var o = exports.default || exports.oracle; return !!o && typeof o.initial === "function" && typeof o.apply === "function" && typeof o.check === "function";})()');
  run('var __o = exports.default || exports.oracle; var __call = function (m, a) { try { var r = __o[m].apply(__o, JSON.parse(a)); return JSON.stringify({ ok: r === undefined ? null : r }); } catch (e) { var t; try { t = String((e && e.message) || e); } catch (_) { t = "ошибка"; } return JSON.stringify({ err: t.split("\\n")[0].slice(0, 300) }); } };');
} catch (e) {
  done({ phase: 'load', error: String((e && e.message) || e).split('\n')[0].slice(0, 300) });
  return;
}
if (shape !== true) { done({ phase: 'shape' }); return; }
if (input.mode === 'probe') { done({ phase: 'ok' }); return; }
const call = (m, args) => {
  let out;
  try { out = run('__call(' + JSON.stringify(m) + ', ' + JSON.stringify(JSON.stringify(args)) + ')'); }
  catch (e) { throw new Error(m + ' упал: ' + String((e && e.message) || e).split('\n')[0].slice(0, 300)); }
  let r;
  try { r = JSON.parse(String(out)); } catch (e) { throw new Error(m + ' вернул значение, не совместимое с JSON'); }
  if (r.err !== undefined) throw new Error(m + ' упал: ' + r.err);
  return r.ok;
};
try {
  const { steps, observations } = input;
  const violations = [];
  if (observations.length > 0) {
    let state = call('initial', [observations[0]]);
    const add = (res, step) => { if (!Array.isArray(res)) throw new Error('check вернул не массив'); for (const v of res) violations.push({ v, step }); };
    add(call('check', [state, observations[0]]), 0);
    for (let i = 1; i < observations.length; i++) {
      if (!steps[i]) break;
      state = call('apply', [state, steps[i], observations[i]]);
      add(call('check', [state, observations[i]]), i);
    }
  }
  done({ phase: 'ok', violations });
} catch (e) {
  done({ phase: 'run', error: String(e.message) });
}
})();`;

interface ChildReply {
  phase: 'load' | 'shape' | 'ok' | 'run';
  error?: string;
  violations?: { v: unknown; step: number }[];
}

/** Один запуск изолированного дочернего процесса: пустое окружение, временный cwd, жёсткий таймаут с убийством. */
function runChild(input: unknown): ChildReply {
  const cwd = mkdtempSync(join(tmpdir(), 'greenproof-oracle-run-'));
  try {
    const r = spawnSync(process.execPath, ['--permission', '--disallow-code-generation-from-strings', '-e', CHILD_SOURCE], {
      input: JSON.stringify(input),
      env: {},
      cwd,
      timeout: HARD_TIMEOUT_MS,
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
 * без `eval`/`new Function`/`import()`; каждый вызов ограничен 1 с. Состояние и аргументы ходят через JSON.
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
    reply = runChild({ mode: 'probe', script });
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

/**
 * Прогоняет оракул по записанным наблюдениям: `initial` из первого, `apply` и `check` после каждого следующего.
 * Исключение, таймаут или неверный ответ → `error`, нарушений нет (закон «оракул не построен», прогон идёт дальше).
 * Одна история — один дочерний процесс.
 */
export function checkStory(
  oracle: CompiledOracle,
  steps: Step[],
  observations: Observation[],
): { violations: (Violation & { step: number })[]; error?: string } {
  try {
    const reply = runChild({ mode: 'story', script: oracle.script, steps, observations });
    if (reply.phase !== 'ok') throw new Error(reply.error ?? 'оракул не загрузился');
    const out: (Violation & { step: number })[] = [];
    for (const { v, step } of reply.violations ?? []) {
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
}
