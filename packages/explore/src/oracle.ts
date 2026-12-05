import { stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import vm from 'node:vm';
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

/** Модель области: из действий и прошлого состояния вычисляет, что должно быть, и сверяет с наблюдением. */
export interface AreaOracle<S> {
  initial(obs: Observation): S;
  apply(state: S, step: Step, obs: Observation): S;
  check(state: S, obs: Observation): Violation[];
}

const CALL_TIMEOUT_MS = 1000;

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
 * Компилирует исходник оракула (TS) и запускает его в изолированном `node:vm`: без `require`, `process`, `fetch`, `import()`,
 * без `eval`/`new Function`; каждый вызов ограничен 1 с. Состояние и аргументы ходят через JSON, поэтому состояние должно быть JSON-совместимым.
 */
export async function compileOracle(source: string): Promise<AreaOracle<unknown>> {
  let script: vm.Script;
  try {
    const js = stripTypes(source);
    // import() в vm даёт отклонённый промис без владельца (unhandledRejection), поэтому запрещён на входе
    if (/\bimport\s*\(|\bimport\.meta\b/.test(js)) throw new Error('import() и import.meta в оракуле запрещены');
    script = new vm.Script(toScript(js), { filename: 'oracle.ts', importModuleDynamically: undefined });
  } catch (e) {
    throw new OracleError(`Оракул не компилируется: ${oneLine(e)}`, { cause: e });
  }
  const sandbox: Record<string, unknown> = { exports: {} };
  const ctx = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
  try {
    script.runInContext(ctx, { timeout: CALL_TIMEOUT_MS });
  } catch (e) {
    throw new OracleError(`Оракул упал при загрузке: ${oneLine(e)}`, { cause: e });
  }
  const exported = vm.runInContext(
    '(function(){var o = exports.default || exports.oracle; return o && typeof o.initial === "function" && typeof o.apply === "function" && typeof o.check === "function";})()',
    ctx,
    { timeout: CALL_TIMEOUT_MS },
  );
  if (exported !== true) throw new OracleError('Оракул должен экспортировать объект с методами initial, apply, check (export default или export const oracle)');
  vm.runInContext(
    'var __o = exports.default || exports.oracle; var __call = function (m, a) { var r = __o[m].apply(__o, JSON.parse(a)); return r === undefined ? "null" : JSON.stringify(r); };',
    ctx,
    { timeout: CALL_TIMEOUT_MS },
  );

  const call = (method: 'initial' | 'apply' | 'check', args: unknown[]): unknown => {
    sandbox.__m = method;
    sandbox.__a = JSON.stringify(args);
    let out: unknown;
    try {
      out = vm.runInContext('__call(__m, __a)', ctx, { timeout: CALL_TIMEOUT_MS });
    } catch (e) {
      throw new OracleError(`Оракул: ${method} упал: ${oneLine(e)}`, { cause: e });
    }
    try {
      return JSON.parse(String(out));
    } catch (e) {
      throw new OracleError(`Оракул: ${method} вернул значение, не совместимое с JSON`, { cause: e });
    }
  };

  return {
    initial: (obs) => call('initial', [obs]),
    apply: (state, step, obs) => call('apply', [state, step, obs]),
    check: (state, obs) => {
      const raw = call('check', [state, obs]);
      const res = z.array(violationSchema).safeParse(raw);
      if (!res.success) {
        throw new OracleError(`Оракул: check вернул нарушения неверного вида: ${res.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`);
      }
      return res.data as Violation[];
    },
  };
}

/**
 * Прогоняет оракул по записанным наблюдениям: `initial` из первого, `apply` и `check` после каждого следующего.
 * Исключение, таймаут или неверный ответ → `error`, нарушений нет (закон «оракул не построен», прогон идёт дальше).
 */
export function checkStory(
  oracle: AreaOracle<unknown>,
  steps: Step[],
  observations: Observation[],
): { violations: (Violation & { step: number })[]; error?: string } {
  const violations: (Violation & { step: number })[] = [];
  try {
    if (observations.length === 0) return { violations };
    let state = oracle.initial(observations[0]!);
    for (const v of oracle.check(state, observations[0]!)) violations.push({ ...v, step: 0 });
    for (let i = 1; i < observations.length; i++) {
      const step = steps[i];
      if (!step) break;
      state = oracle.apply(state, step, observations[i]!);
      for (const v of oracle.check(state, observations[i]!)) violations.push({ ...v, step: i });
    }
    return { violations };
  } catch (e) {
    return { violations: [], error: oneLine(e) };
  }
}
