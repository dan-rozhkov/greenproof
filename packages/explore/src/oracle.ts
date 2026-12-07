import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { AREA_NAME_RE } from './config.js';
import type { Law } from './laws.js';
import type { Observation, Step } from './observe.js';
import { relationViolations } from './relation-check.js';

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
  /** Relation laws checked by host code (`relationViolations`) instead of the sandboxed script. */
  readonly relations?: Law[];
  /** Ids of every relation law (also those without an expected-output table): sandbox violations naming them are dropped. */
  readonly relationIds?: string[];
}

/** Wall-clock таймаут vm на один вызов initial/apply/check (разбор аргументов в него не входит). */
export const CALL_TIMEOUT_MS = 2000;
/** Бюджет одного прогона (все вызовы и повтор вместе): исчерпан — прогон завершается ошибкой без повтора. */
export const RUN_BUDGET_MS = 10_000;
/** Сколько прогонов отдаётся одному дочернему процессу. */
export const MAX_RUNS_PER_CHILD = 20;
/** Жёсткий предел на дочерний процесс (SIGKILL): страховка, если таймауты vm не сработали; растёт с числом прогонов в пакете. */
export const hardTimeoutMs = (runs: number): number => Math.min(300_000, 15_000 + 12_000 * runs);

/** Предел JSON нарушений одного прогона (символов): с запасом под maxBuffer порции из 20 прогонов. */
export const RUN_OUTPUT_MAX_CHARS = 2 * 1024 * 1024;
/**
 * Сбой процесса, после которого оставшиеся прогоны стоит один раз повторить в свежем процессе: процесс упал без ответа
 * или убит по общему пределу. Повтор отдельного вызова после таймаута vm делает сам дочерний процесс (в бюджете прогона);
 * ошибку запуска и исключение кода оракула повторять не нужно.
 */
export const isRetryableFailure = (message: string): boolean => /завершился без ответа|превысил общий лимит|ENOBUFS/.test(message);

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
 * Код, выполняемый в контексте vm ДО кода оракула. Каналы `__m`/`__s` объявлены заранее (var даёт неконфигурируемые
 * свойства: оракул не сделает из них аксессор с сеттером, который выполнился бы на хосте вне таймаута). Нативные
 * JSON.parse/stringify и состояние вызова спрятаны в замыкании: подмена глобальных значений оракулу ничего не даёт.
 */
const BOOT = String.raw`var exports = {}, __m, __s, __le, __prep, __call;
(function () {
  var JP = JSON.parse, JS = JSON.stringify, a, o;
  __prep = function () { a = JP(__s); return true; };
  __call = function () {
    try {
      if (!o) o = exports.default || exports.oracle;
      var r = o[__m].apply(o, a);
      return JS({ ok: r === undefined ? null : r });
    } catch (e) {
      var t; try { t = String((e && e.message) || e); } catch (_) { t = "ошибка"; }
      return JS({ err: t.split("\n")[0].slice(0, 300) });
    }
  };
})();`;

/** Исходник оракула исполняется внутри try: брошенное при загрузке (в т.ч. Proxy) не покидает vm, наружу идёт только строка в `__le`. */
const WRAP_HEAD = 'try {\n';
const WRAP_TAIL = String.raw`
} catch (__e) { try { __le = String((__e && __e.message) || __e).split("\n")[0].slice(0, 300) || "ошибка"; } catch (__x) { __le = "ошибка"; } }`;

/**
 * Код дочернего процесса (`node --permission -e`). Файлы, сеть, дочерние процессы, воркеры и аддоны запрещены моделью
 * разрешений Node (ни одного `--allow-*`), окружение пустое. Модельный код живёт в контексте `vm` без объекта-песочницы
 * хоста (`DONT_CONTEXTIFY`): ни одного объекта хоста внутри, наружу — только строки с JSON.
 * Хост не исполняет код оракула вне таймаута vm: в контекст пишет только через Reflect.defineProperty (без сеттеров),
 * от оракула принимает только строку, исключения читает лишь как примитивы или собственное data-свойство message.
 * Протокол stdout: по одной JSON-строке, генерируемой только хостом: `{start:i}` перед прогоном и `{i, violations}`
 * либо `{i, error}` сразу после (родитель сохраняет готовое, даже если процесс убит).
 */
const CHILD_SOURCE = String.raw`(() => {
const vm = require('node:vm');
const fs = require('node:fs');
const types = require('node:util').types;
const T = ${CALL_TIMEOUT_MS}, RUN_MS = ${RUN_BUDGET_MS}, RUN_OUT_MAX = ${RUN_OUTPUT_MAX_CHARS};
const BOOT = ${JSON.stringify(BOOT)}, WRAP_HEAD = ${JSON.stringify(WRAP_HEAD)}, WRAP_TAIL = ${JSON.stringify(WRAP_TAIL)};
const HJP = JSON.parse, HJS = JSON.stringify, defProp = Reflect.defineProperty, gopd = Object.getOwnPropertyDescriptor;
const emit = (o) => {
  const b = Buffer.from(HJS(o) + '\n');
  let off = 0;
  while (off < b.length) { try { off += fs.writeSync(1, b, off); } catch (e) { if (e.code !== 'EAGAIN') throw e; } }
};
const input = HJP(fs.readFileSync(0, 'utf8'));
// permission model не ограничивает сигналы: убираем способы послать их родителю
process.kill = undefined; process._kill = undefined; process.binding = undefined; process.dlopen = undefined;
// Исключение пришло из кода оракула: Proxy и геттеры исполнили бы его на хосте без таймаута, поэтому читаем только примитивы и собственные data-свойства.
const own = (e, k) => {
  if (e === null || typeof e !== 'object' || types.isProxy(e)) return undefined;
  try { const d = gopd(e, k); return d && 'value' in d ? d.value : undefined; } catch (_) { return undefined; }
};
const msg = (e) => {
  let t;
  if (typeof e === 'string') t = e;
  else if (typeof e === 'number' || typeof e === 'boolean') t = String(e);
  else { const m = own(e, 'message'); t = typeof m === 'string' ? m : 'ошибка оракула'; }
  return t.split('\n')[0].slice(0, 300);
};
// Всё, что хост запускает в vm, обёрнуто в try: исключение (в т.ч. Proxy) не должно пересекать границу, иначе Node
// трогает его свойства вне таймаута. Бросок превращается в undefined; таймаут vm try не перехватывает и приходит как ошибка хоста.
const guard = (expr) => '(function(){try{return ' + expr + '}catch(_){return undefined}})()';
const isTimeout = (e) => own(e, 'code') === 'ERR_SCRIPT_EXECUTION_TIMEOUT';
// Дедлайн текущего прогона; таймаут vm = min(лимит вызова, остаток бюджета).
let deadline = 0;
const tmo = (cap) => {
  const left = deadline - Date.now();
  if (left <= 0) throw new Error('бюджет времени прогона исчерпан');
  return Math.min(cap, left);
};
// Свежий контекст на каждый прогон: состояние модуля оракула не перетекает между прогонами пакета.
const load = () => {
  const ctx = vm.createContext(vm.constants.DONT_CONTEXTIFY, { codeGeneration: { strings: false, wasm: false }, microtaskMode: 'afterEvaluate' });
  const run = (code, timeout) => vm.runInContext(code, ctx, { timeout });
  let shape;
  try {
    run(BOOT, T);
    new vm.Script(WRAP_HEAD + input.script + WRAP_TAIL, { filename: 'oracle.ts', importModuleDynamically: undefined }).runInContext(ctx, { timeout: tmo(T) });
    const le = run('typeof __le === "string" ? __le : undefined', T);
    if (typeof le === 'string') return { phase: 'load', error: le.slice(0, 300) };
    shape = run(guard('(function(){var o = exports.default || exports.oracle; return !!o && typeof o.initial === "function" && typeof o.apply === "function" && typeof o.check === "function";})()'), tmo(T));
  } catch (e) { return { phase: 'load', error: msg(e) }; }
  if (shape !== true) return { phase: 'shape' };
  return { phase: 'ok', ctx, run };
};
const call = (L, m, args) => {
  let out;
  try {
    if (!defProp(L.ctx, '__m', { value: m }) || !defProp(L.ctx, '__s', { value: HJS(args) })) throw new Error('канал вызова заблокирован оракулом');
    if (L.run(guard('__prep()'), tmo(5000)) !== true) throw new Error('разбор аргументов не удался'); // вне таймаута вызова, но в бюджете прогона
    out = L.run(guard('__call()'), tmo(T)); // таймаут только на выполнение кода оракула
  } catch (e) {
    const timeout = isTimeout(e);
    const x = new Error(m + ' упал: ' + (timeout && deadline - Date.now() <= 0 ? 'бюджет времени прогона исчерпан' : msg(e)));
    x.retry = timeout;
    throw x;
  }
  if (typeof out !== 'string') throw new Error(m + ' вернул не строку');
  if (out.length > 16000000) throw new Error(m + ' вернул слишком большой ответ');
  let r;
  try { r = HJP(out); } catch (e) { throw new Error(m + ' вернул значение, не совместимое с JSON'); }
  if (r === null || typeof r !== 'object') throw new Error(m + ' вернул значение, не совместимое с JSON');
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
  deadline = Date.now() + RUN_MS;
  const L = load();
  emit(L.phase === 'ok' ? { phase: 'ok' } : { phase: L.phase, error: L.error });
  process.exit(0);
}
input.runs.forEach((r, i) => {
  emit({ start: i });
  deadline = Date.now() + RUN_MS;
  let res;
  for (let attempt = 0; ; attempt++) {
    try { res = { violations: story(r.steps, r.observations) }; break; }
    catch (e) {
      // повтор один раз и только после таймаута vm, пока бюджет прогона не исчерпан
      if (e.retry && attempt === 0 && deadline - Date.now() > 0) continue;
      res = { error: msg(e) }; break;
    }
  }
  // ответ одного прогона ограничен: огромный вывод не должен переполнить буфер родителя и стереть соседние прогоны
  if (res.violations !== undefined && HJS(res.violations).length > RUN_OUT_MAX) res = { error: 'слишком большой ответ оракула' };
  emit({ i, ...res });
});
process.exit(0);
})();`;

type RunReply = { violations: { v: unknown; step: number }[] } | { error: string };
interface ChildOut {
  /** Разобранные строки stdout (оборванная последняя и мусор пропускаются). */
  lines: Record<string, unknown>[];
  /** Почему процесс не завершился штатно (если не завершился). */
  failure?: string;
}

/** Один запуск изолированного дочернего процесса: пустое окружение, временный cwd, жёсткий таймаут с убийством. */
function runChild(input: unknown, timeoutMs: number): ChildOut {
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
    const lines: Record<string, unknown>[] = [];
    for (const line of (r.stdout ?? '').split('\n')) {
      if (!line) continue;
      try {
        const o: unknown = JSON.parse(line);
        if (o !== null && typeof o === 'object' && !Array.isArray(o)) lines.push(o as Record<string, unknown>);
      } catch {
        // оборванная при убийстве строка
      }
    }
    let failure: string | undefined;
    if (r.error) failure = (r.error as NodeJS.ErrnoException).code === 'ETIMEDOUT' ? 'процесс оракула превысил общий лимит времени' : `процесс оракула не отработал: ${oneLine(r.error)}`;
    else if (r.status !== 0) failure = `процесс оракула завершился без ответа (код ${r.status ?? r.signal})`;
    return { lines, failure };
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
  const probe = runChild({ mode: 'probe', script }, hardTimeoutMs(1));
  const reply = probe.lines[0] as { phase?: string; error?: string } | undefined;
  if (!reply) throw new OracleError(`Оракул не загрузился: ${probe.failure ?? 'процесс не дал ответа'}`);
  if (reply.phase === 'load') {
    const msg = String(reply.error ?? '');
    throw new OracleError(/SyntaxError|Unexpected|Invalid|missing/i.test(msg) ? `Оракул не компилируется: ${msg}` : `Оракул упал при загрузке: ${msg}`);
  }
  if (reply.phase !== 'ok') throw new OracleError('Оракул должен экспортировать объект с методами initial, apply, check (export default или export const oracle)');
  return { script };
}

/** Ошибка прогона, не запущенного из-за общего срока `deadline` в `checkStories`. */
export const DEADLINE_ERROR = 'общий срок проверки исчерпан';

export type CheckResult = { violations: (Violation & { step: number })[]; error?: string };

/** Одна порция прогонов (≤ MAX_RUNS_PER_CHILD): построчные результаты; убитый или упавший процесс не теряет готовое. */
function runChunk(script: string, runs: { steps: Step[]; observations: Observation[] }[], timeoutFor: (n: number) => number): RunReply[] {
  const results: (RunReply | undefined)[] = new Array(runs.length).fill(undefined);
  let pending = runs.map((_, i) => i);
  let why = '';
  for (let attempt = 0; attempt < 2 && pending.length > 0; attempt++) {
    const sub = pending;
    const { lines, failure } = runChild({ mode: 'story', script, runs: sub.map((i) => runs[i]) }, timeoutFor(sub.length));
    let started: number | undefined;
    for (const l of lines) {
      if (typeof l.start === 'number') started = l.start;
      else if (typeof l.i === 'number' && Number.isInteger(l.i) && l.i >= 0 && l.i < sub.length && results[sub[l.i]!] === undefined) {
        results[sub[l.i]!] = Array.isArray(l.violations) ? { violations: l.violations as { v: unknown; step: number }[] } : { error: String(l.error ?? 'процесс оракула вернул неверную строку') };
      }
    }
    pending = sub.filter((i) => results[i] === undefined);
    if (pending.length === 0) break;
    why = failure ?? 'процесс оракула завершился без ответа';
    // Прогон, который шёл в момент сбоя, считается виновником: повторно его не запускаем.
    const inProgress = started === undefined ? undefined : sub[started];
    if (inProgress !== undefined && results[inProgress] === undefined) {
      results[inProgress] = { error: `прогон не завершён: ${why}` };
      pending = pending.filter((i) => i !== inProgress);
    }
    if (!isRetryableFailure(why)) break;
  }
  return results.map((r) => r ?? { error: why || 'процесс оракула завершился без ответа' });
}

/**
 * Версия вида шагов, который видит оракул: входит в отпечаток оракула, поэтому оракулы, сохранённые до шагов
 * с локаторами (версия 1), один раз переписываются.
 */
export const ORACLE_STEP_FORMAT = 2;

/**
 * Шаги, как их видит оракул. Оракулы, написанные до шагов с локаторами, читают `step.role` и `step.name`; у шага
 * с локатором их нет. Здесь шаг с `locator` и без `role`/`name` получает `role` из `locator.role` и `name` из
 * `locator.name ?? locator.value`. Сохранённые истории не меняются: это только вид для оракула и самопроверки.
 */
export function oracleSteps(steps: Step[]): Step[] {
  return steps.map((s) => {
    if (!('locator' in s) || !s.locator || 'role' in s || 'name' in s) return s;
    const l = s.locator as { kind: string; role?: string; name?: string; value?: string };
    // у attr-локатора `name` — имя атрибута (data-test), а имя элемента — `value`
    const name = l.kind === 'attr' ? l.value : (l.name ?? l.value);
    return { ...s, ...(l.role !== undefined ? { role: l.role } : {}), ...(name !== undefined ? { name } : {}) } as Step;
  });
}

/**
 * Прогоняет оракул по пакету историй (тот же песок: --permission без грантов, пустое окружение, временный cwd, vm без
 * объектов хоста). Пакет режется на порции ≤ MAX_RUNS_PER_CHILD по процессу. Каждая история — свежий контекст vm, свой
 * бюджет RUN_BUDGET_MS и своя строка результата в stdout: сбой одной (исключение, таймаут, неверный ответ, исчерпанный бюджет)
 * даёт `error` только ей. Если процесс убит по общему пределу или упал, готовые результаты сохраняются, прогон, шедший в
 * этот момент, получает ошибку, остальные один раз повторяются в свежем процессе. `deadline` (мс эпохи): порции, не начатые
 * до него, получают `error` = DEADLINE_ERROR без запуска.
 */
export function checkStories(
  oracle: CompiledOracle,
  runs: { steps: Step[]; observations: Observation[] }[],
  opts: { hardTimeoutMs?: (runs: number) => number; deadline?: number } = {},
): CheckResult[] {
  if (runs.length === 0) return [];
  const viewed = runs.map((r) => ({ steps: oracleSteps(r.steps), observations: r.observations }));
  const replies: RunReply[] = [];
  for (let at = 0; at < viewed.length; at += MAX_RUNS_PER_CHILD) {
    const chunk = viewed.slice(at, at + MAX_RUNS_PER_CHILD);
    // Общий срок вызывающего (самопроверка): порции, не начатые до него, не запускаются (spawnSync держит event loop).
    if (opts.deadline !== undefined && Date.now() >= opts.deadline) replies.push(...chunk.map((): RunReply => ({ error: DEADLINE_ERROR })));
    else replies.push(...runChunk(oracle.script, chunk, opts.hardTimeoutMs ?? hardTimeoutMs));
  }
  const rels = oracle.relations ?? [];
  const relIds = new Set([...(oracle.relationIds ?? []), ...rels.map((l) => l.id)]);
  return replies.map((r, i): CheckResult => {
    // relation laws are checked by code on every run, whether or not the sandbox run succeeded
    const code = rels.flatMap((l) => relationViolations(l, runs[i]!));
    if ('error' in r) return { violations: code, error: oneLine(r.error) };
    try {
      const out: (Violation & { step: number })[] = [];
      for (const { v, step } of r.violations) {
        const res = violationSchema.safeParse(v);
        if (!res.success) {
          throw new OracleError(`Оракул: check вернул нарушения неверного вида: ${res.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`);
        }
        if (!relIds.has(res.data.law)) out.push({ ...(res.data as Violation), step });
      }
      return { violations: [...out, ...code] };
    } catch (e) {
      return { violations: code, error: oneLine(e) };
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
