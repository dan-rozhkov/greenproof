import { resolveJsonPath } from './draft.js';
import type { Law, Observe } from './laws.js';
import { isRelation, parseObserveNet } from './laws.js';
import { shifted } from './map.js';
import type { CompiledOracle, Violation } from './oracle.js';
import { checkStories } from './oracle.js';
import type { NetEntry, Observation, Step } from './observe.js';
import { inputCorruptions } from './relation.js';

export interface Corruption {
  kind: 'single' | 'consistent';
  apply(o: Observation[]): Observation[];
}

export type BlindReason = 'no-observes' | 'no-input-story' | 'no-consistent-detected' | 'oracle-error';
export interface SelfCheckRow { lawId: string; sighted: boolean; reason?: BlindReason }

const JSON_PATH_PART = /\.(\w+)|\[(\d+)\]/g;
const NUMBER_RE = /-?\d+(?:\.\d+)?/;
export const SHIFT_MARK = 'greenproof-shifted';

/** Копия JSON со значением по пути `$.a[0].b`; `undefined`, если пути нет. */
function withValue(json: unknown, path: string, value: unknown): unknown {
  const parts = [...path.slice(1).matchAll(JSON_PATH_PART)].map((m) => (m[2] !== undefined ? Number(m[2]) : m[1]!));
  const clone = JSON.parse(JSON.stringify(json)) as unknown;
  if (parts.length === 0) return value;
  let cur: any = clone;
  for (const p of parts.slice(0, -1)) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = cur[p as never];
  }
  if (cur === null || typeof cur !== 'object') return undefined;
  cur[parts.at(-1) as never] = value;
  return clone;
}

function netMatches(n: NetEntry, method: string, path: string): boolean {
  return n.method.toUpperCase() === method && n.path === path && n.json !== undefined;
}

interface NetChange { entry: number; original: unknown; value: unknown }

/** Что менять в `net` наблюдения для факта `observe`: по записи на каждый подходящий ответ. */
function netChanges(o: Observation, observe: { net: string; json: string }): NetChange[] {
  const { method, path } = parseObserveNet(observe.net);
  const out: NetChange[] = [];
  o.net.forEach((n, entry) => {
    if (!netMatches(n, method, path)) return;
    const original = resolveJsonPath(n.json, observe.json);
    if (original === undefined) return;
    const s = shifted(original);
    if (s.ok) out.push({ entry, original, value: s.value });
  });
  return out;
}

const escapeName = (name: string): string => name.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

/** Строки блока элемента `- role "name"`: сама строка и вложенные (с большим отступом). */
function findBlock(lines: string[], role: string, name: string): { start: number; end: number; prefixLen: number } | undefined {
  const prefix = `- ${role} "${escapeName(name)}"`;
  const start = lines.findIndex((l) => l.trimStart().startsWith(prefix));
  if (start < 0) return undefined;
  const indent = lines[start]!.length - lines[start]!.trimStart().length;
  let end = start + 1;
  while (end < lines.length && lines[end]!.length - lines[end]!.trimStart().length > indent) end++;
  return { start, end, prefixLen: indent + prefix.length };
}

/** Меняет число в тексте элемента на экране (`from` → `to`, если задано и найдено; иначе первое число); без чисел — добавляет маркер. */
function corruptScreen(aria: string, role: string, name: string, change?: { from: string; to: string }): string | undefined {
  const lines = aria.split('\n');
  const b = findBlock(lines, role, name);
  if (!b) return undefined;
  const first = lines[b.start]!;
  const head = first.slice(0, b.prefixLen);
  const rest = first.slice(b.prefixLen);
  if (change && change.from !== '' && rest.includes(change.from)) {
    lines[b.start] = head + rest.split(change.from).join(change.to);
    return lines.join('\n');
  }
  for (let i = b.start; i < b.end; i++) {
    const text = i === b.start ? rest : lines[i]!;
    const m = NUMBER_RE.exec(text);
    if (!m) continue;
    const s = shifted(Number(m[0]));
    if (!s.ok) continue;
    const replaced = text.slice(0, m.index) + String(s.value) + text.slice(m.index + m[0].length);
    lines[i] = i === b.start ? head + replaced : replaced;
    return lines.join('\n');
  }
  lines[b.start] = `${head}: "${SHIFT_MARK}"`;
  return lines.join('\n');
}

const asText = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(v));

function applyNet(o: Observation, observe: { net: string; json: string }): { obs: Observation; changes: NetChange[] } {
  const changes = netChanges(o, observe);
  if (changes.length === 0) return { obs: o, changes };
  const net = o.net.slice();
  for (const c of changes) {
    const n = net[c.entry]!;
    net[c.entry] = { ...n, json: withValue(n.json, observe.json, c.value) };
  }
  return { obs: { ...o, net }, changes };
}

function applyScreen(o: Observation, observe: { screen: { role: string; name: string } }, link?: NetChange): Observation {
  const aria = corruptScreen(o.aria, observe.screen.role, observe.screen.name, link ? { from: asText(link.original), to: asText(link.value) } : undefined);
  return aria === undefined ? o : { ...o, aria };
}

function applicable(o: Observe, recorded: Observation[]): boolean {
  if ('net' in o) return recorded.some((r) => netChanges(r, o).length > 0);
  return recorded.some((r) => findBlock(r.aria.split('\n'), o.screen.role, o.screen.name) !== undefined);
}

/**
 * Порчи наблюдения (не приложения) по `observes` закона.
 * `single` — один источник: число в JSON или текст на экране. `consistent` — все источники сразу, как при настоящем баге:
 * ответ сервера и экран согласны друг с другом, но не с моделью. Порча — чистая функция над записанным наблюдением.
 */
export function corruptions(law: Law, recorded: Observation[]): Corruption[] {
  const observes = law.observes.filter((o) => applicable(o, recorded));
  const out: Corruption[] = [];
  for (const o of observes) {
    out.push({
      kind: 'single',
      apply: (obs) => obs.map((x) => ('net' in o ? applyNet(x, o).obs : applyScreen(x, o))),
    });
  }
  if (observes.length > 0) {
    out.push({
      kind: 'consistent',
      apply: (obs) =>
        obs.map((x) => {
          let cur = x;
          let link: NetChange | undefined;
          for (const o of observes) {
            if (!('net' in o)) continue;
            const r = applyNet(cur, o);
            cur = r.obs;
            link ??= r.changes[0];
          }
          for (const o of observes) if (!('net' in o)) cur = applyScreen(cur, o, link);
          return cur;
        }),
    });
  }
  return out;
}

/** Сколько локальных порч пробуем на закон и запись (после полной согласованной). */
export const MAX_LOCAL_CORRUPTIONS = 24;

/**
 * Локальные согласованные порчи: порченый массив наблюдений, где испорчены не все шаги.
 * Суффиксы (с шага k до конца) и одиночные шаги чередуются: суффикс k=1, одиночный k=0, суффикс k=2, одиночный k=1, ...,
 * чтобы и на длинных записях доходить до одиночных шагов. Берём только шаги, где порча реально меняет наблюдение и которые
 * оракул вообще выполнит (если передан `steps`: прогон обрывается на первом шаге i >= 1 без `steps[i]`).
 * Порча, совпадающая с полной (по числу изменённых шагов), не нужна: полная проверяется отдельно.
 */
export function localCorruptions(law: Law, recorded: Observation[], steps?: Step[]): Observation[][] {
  const full = corruptions(law, recorded).find((c) => c.kind === 'consistent')?.apply(recorded);
  if (!full) return [];
  const n = recorded.length;
  let limit = n;
  if (steps) for (let i = 1; i < n; i++) if (!steps[i]) { limit = i; break; }
  const changed = recorded.map((o, i) => i < limit && JSON.stringify(o) !== JSON.stringify(full[i]));
  const changedCount = changed.filter(Boolean).length;
  const out: Observation[][] = [];
  const seen = new Set<string>();
  const add = (idx: number[]): void => {
    if (idx.length === 0 || idx.length === changedCount) return;
    const key = idx.join(',');
    if (seen.has(key)) return;
    seen.add(key);
    const set = new Set(idx);
    out.push(recorded.map((o, i) => (set.has(i) ? full[i]! : o)));
  };
  for (let t = 0; t < n && out.length < MAX_LOCAL_CORRUPTIONS; t++) {
    const k = t + 1;
    if (k < n && changed[k]) add(Array.from({ length: n - k }, (_, j) => k + j).filter((i) => changed[i]));
    if (out.length < MAX_LOCAL_CORRUPTIONS && changed[t]) add([t]);
  }
  return out.slice(0, MAX_LOCAL_CORRUPTIONS);
}

/**
 * Общий бюджет итоговой самопроверки (по всем записям прогона), мс. Без него «записи × законы × локальные порчи» с медленным
 * оракулом тянутся десятки минут, а синхронные прогоны не дают обработать SIGINT/SIGTERM.
 */
export const FINAL_SELF_CHECK_BUDGET_MS = 180_000;

type Vio = Violation & { step: number };
const slot = (v: Vio): string => `${v.step}|${v.law}`;

/**
 * Нарушение «новое» относительно записи: на этом шаге по закону раньше нарушений не было, либо ожидание то же,
 * а факт изменился вслед за порчей (модель не зависит от порченого источника). Если поменялось и ожидание, оракул
 * лишь пересчитал его из порченых данных, то есть тавтологичен, и зрячим не считается.
 */
function isNew(v: Vio, baseline: Map<string, Vio[]>): boolean {
  const old = baseline.get(slot(v));
  if (!old) return true;
  return old.some((b) => b.expected === v.expected) && !old.some((b) => b.actual === v.actual);
}

/**
 * Novelty for relation laws: the input moves, the recorded observation stays, so the ACTUAL stays and the EXPECTED moves.
 * A violation is new if its slot had no baseline violation or its expectation differs from every baseline one.
 */
function isNewRelation(v: Vio, baseline: Map<string, Vio[]>): boolean {
  const old = baseline.get(slot(v));
  return !old || old.every((b) => b.expected !== v.expected);
}

/**
 * Закон зрячий, если оракул заметил хотя бы одну согласованную порчу (новое нарушение этого закона по сравнению с записью).
 * Законы без `observes` слепые по построению. Все прогоны оракула идут пакетами в одном процессе: первый пакет — запись и
 * полная порча каждого закона, второй — локальные порчи законов, которых полная не решила. От последовательной проверки
 * (полная порча, затем локальные по очереди с остановкой на первой находке) это осознанно отличается: (1) сбой отдельной
 * локальной попытки пропускается, а не обрывает закон; (2) суффиксы и одиночные шаги чередуются под лимитом
 * MAX_LOCAL_CORRUPTIONS (на длинной записи в лимит попадает другой набор порч, чем при «все суффиксы, затем все одиночные»); локальные порчи
 * пробуются для любого незамеченного закона: «поплывшее» на полной порче ожидание не доказывает тавтологию (модель могла
 * взять его из истории других шагов). Вердикт по закону от порядка внутри пакета не зависит.
 * `deadline`: прогоны, не начатые до него, считаются ошибкой оракула (закон слепой с `oracle-error`, если не решён раньше).
 */
export function selfCheck(
  oracle: CompiledOracle,
  laws: Law[],
  story: { steps: Step[]; observations: Observation[] },
  opts: { deadline?: number } = {},
): SelfCheckRow[] {
  const blind = (lawId: string, reason: BlindReason): SelfCheckRow => ({ lawId, sighted: false, reason });
  const relations = laws.filter(isRelation);
  const active = laws.filter((l) => !isRelation(l) && l.observes.length > 0);
  // Relation laws: corrupt the input in the steps, keep the recorded observations.
  const relRuns = relations.map((law) => ({ law, variants: inputCorruptions(law, story) }));
  const fulls = new Map<string, Observation[]>();
  for (const law of active) {
    const c = corruptions(law, story.observations).find((x) => x.kind === 'consistent');
    if (c) fulls.set(law.id, c.apply(story.observations));
  }
  const relFlat = relRuns.flatMap((r) => r.variants.map((steps) => ({ steps, observations: story.observations })));
  const phase1 = [
    { steps: story.steps, observations: story.observations },
    ...[...fulls.values()].map((observations) => ({ steps: story.steps, observations })),
    ...relFlat,
  ];
  const res1 = active.length > 0 || relFlat.length > 0 ? checkStories(oracle, phase1, opts) : [];
  const base = res1[0];
  const fullRes = new Map([...fulls.keys()].map((id, i) => [id, res1[i + 1]!]));
  const relRes = res1.slice(1 + fulls.size);
  const verdict = new Map<string, SelfCheckRow>();
  let at1 = 0;
  for (const { law, variants } of relRuns) {
    const mine = relRes.slice(at1, at1 + variants.length);
    at1 += variants.length;
    if (variants.length === 0) { verdict.set(law.id, blind(law.id, 'no-input-story')); continue; }
    // relation violations come from host code, so they are present even when the sandbox run errored
    const k = new Map<string, Vio[]>();
    for (const v of base!.violations.filter((x) => x.law === law.id)) k.set(slot(v), [...(k.get(slot(v)) ?? []), v]);
    const ok = mine.filter((r) => r.error === undefined);
    if (mine.some((r) => r.violations.some((v) => v.law === law.id && isNewRelation(v, k)))) verdict.set(law.id, { lawId: law.id, sighted: true });
    else verdict.set(law.id, blind(law.id, ok.length === 0 ? 'oracle-error' : 'no-consistent-detected'));
  }

  const known = new Map<string, Map<string, Vio[]>>();
  const localRuns: { law: Law; runs: Observation[][] }[] = [];
  for (const law of active) {
    if (base!.error !== undefined) { verdict.set(law.id, blind(law.id, 'oracle-error')); continue; }
    const k = new Map<string, Vio[]>();
    for (const v of base!.violations.filter((x) => x.law === law.id)) k.set(slot(v), [...(k.get(slot(v)) ?? []), v]);
    known.set(law.id, k);
    const full = fullRes.get(law.id);
    if (!full) { verdict.set(law.id, blind(law.id, 'no-consistent-detected')); continue; }
    if (full.error !== undefined) { verdict.set(law.id, blind(law.id, 'oracle-error')); continue; }
    const own = full.violations.filter((v) => v.law === law.id);
    if (own.some((v) => isNew(v, k))) { verdict.set(law.id, { lawId: law.id, sighted: true }); continue; }
    // Оракул, который после первого расхождения с наблюдением перестаёт доверять своей модели, полную порчу не заметит:
    // пробуем порчу только части шагов (чередуем суффиксы и одиночные шаги).
    const runs = localCorruptions(law, story.observations, story.steps);
    if (runs.length === 0) verdict.set(law.id, blind(law.id, 'no-consistent-detected'));
    else localRuns.push({ law, runs });
  }

  if (localRuns.length > 0) {
    const res2 = checkStories(oracle, localRuns.flatMap((x) => x.runs.map((observations) => ({ steps: story.steps, observations }))), opts);
    let at = 0;
    for (const { law, runs } of localRuns) {
      const mine = res2.slice(at, at + runs.length);
      at += runs.length;
      const k = known.get(law.id)!;
      // Сбой отдельной локальной попытки пропускаем; ошибка закона — только если не отработала ни одна.
      const ok = mine.filter((r) => r.error === undefined);
      if (ok.some((r) => r.violations.some((v) => v.law === law.id && isNew(v, k)))) verdict.set(law.id, { lawId: law.id, sighted: true });
      else verdict.set(law.id, blind(law.id, ok.length === 0 ? 'oracle-error' : 'no-consistent-detected'));
    }
  }
  return laws.map((law) => (!isRelation(law) && law.observes.length === 0 ? blind(law.id, 'no-observes') : verdict.get(law.id)!));
}
