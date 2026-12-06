import { z } from 'zod';
import type { AreaContext } from './context.js';
import type { Law } from './laws.js';
import type { ModelClient } from './model.js';

const NET_RE = /^\s*([A-Za-z]+)\s+(\/[^\s?#]*)\s*$/;
const JSON_PATH_RE = /^\$(\.\w+|\[\d+\])*$/;

const observeSchema = z.union([
  z.object({ net: z.string(), json: z.string() }).strict(),
  z.object({ screen: z.object({ role: z.string().min(1), name: z.string().min(1) }).strict() }).strict(),
]);

const responseSchema = z.object({
  laws: z
    .array(
      z.object({
        text: z.string().min(1),
        endpoints: z.array(z.string()),
        observes: z.array(observeSchema),
        source: z.string().min(1),
        examples: z.array(z.string()).optional(),
      }),
    ),
});

/** Сколько законов берём из ответа: схема длину не ограничивает (API такие ограничения не принимает). */
export const MAX_LAWS = 15;

export const SYSTEM_PROMPT = `Ты помогаешь описать законы области веб-приложения. Закон — одно проверяемое утверждение о поведении области, по-русски.
Правила:
- Один закон — одно утверждение. Без визуала, скорости и безопасности.
- Предложи от 5 до 15 законов, только то, что подтверждается переданным контекстом.
- known.accepted и known.rejected — законы, которые человек уже принял или отклонил: не предлагай их и их перефразировки.
- observes.net — только эндпоинты из walk.responses в виде "METHOD /path" (без ? и #); observes.json — путь вида $.a.b или $.a[0].b в JSON-ответе этого эндпоинта.
- observes.screen — роль и имя элемента из снимков walk.pages[].aria.
- endpoints — эндпоинты вида "METHOD /path", которых касается закон.
- source — ровно одно значение из списка sources: путь файла теста или исходника, hints, openapi или walk:<путь страницы>.
- Закон — правило, которое должно выполняться и в исправленном приложении, а не снимок увиденного. Конкретные значения из обхода (числа, времена, даты) в text не пиши: примеры кладут в examples (массив строк).
- Не обобщай свойства набора данных («все записи X», «показано N записей», конкретный порядок дат): это не законы.
- Закон без наблюдаемых фактов (observes) бесполезен: не предлагай такие.
Ответ — JSON по схеме.`;

type Draft = Omit<Law, 'id' | 'status'>;

/** Разрешает путь `$.a[0].b` в значении; `undefined`, если пути нет. */
export function resolveJsonPath(value: unknown, path: string): unknown {
  if (!JSON_PATH_RE.test(path)) return undefined;
  let cur: unknown = value;
  for (const m of path.slice(1).matchAll(/\.(\w+)|\[(\d+)\]/g)) {
    if (cur === null || typeof cur !== 'object') return undefined;
    if (m[2] !== undefined) {
      if (!Array.isArray(cur)) return undefined;
      cur = cur[Number(m[2])];
    } else {
      if (Array.isArray(cur) || !Object.hasOwn(cur, m[1]!)) return undefined;
      cur = (cur as Record<string, unknown>)[m[1]!];
    }
    if (cur === undefined) return undefined;
  }
  return cur;
}

const LITERAL_RE = /\d{1,4}[./-]\d{1,2}[./-]\d{2,4}|\d{1,3}:\d{2}|\d+(?:[.,]\d+)?/g;

/** Literals (numbers of 2+ digits, times, dates) from `text` that occur in `walkText` but not in `otherText`. */
export function snapshotLiterals(text: string, walkText: string, otherText: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(LITERAL_RE)) {
    const lit = m[0];
    if (lit.replace(/\D/g, '').length < 2 || out.includes(lit)) continue;
    const re = new RegExp(`(?<!\\d)${lit.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&')}(?!\\d)`);
    if (re.test(walkText) && !re.test(otherText)) out.push(lit);
  }
  return out;
}

export interface DroppedObserve { law: string; observe: string; reason: string }

/** Строка снимка для роли и имени: `- heading "Pro"` (кавычки в имени экранируются, как в ariaSnapshot). */
function ariaHas(aria: string, role: string, name: string): boolean {
  const prefix = `- ${role} "${name.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  return aria.split('\n').some((line) => line.trimStart().startsWith(prefix));
}

export async function draftLaws(
  ctx: AreaContext,
  model: ModelClient,
  area: string,
  known?: { accepted: string[]; rejected: string[] },
): Promise<{ drafts: Draft[]; dropped: { text: string; reason: string }[]; droppedObserves: DroppedObserve[] }> {
  const res = await model.generate({
    purpose: `laws-${area}`,
    system: SYSTEM_PROMPT,
    payload: {
      area,
      sources: ctx.sources,
      known: known ?? { accepted: [], rejected: [] },
      tests: ctx.tests,
      hints: ctx.hints,
      openapi: ctx.openapi,
      source: ctx.source,
      walk: ctx.walk,
      truncated: ctx.truncated,
    },
    schema: responseSchema,
  });

  const allowed = new Set(ctx.sources);
  const observed = new Set(ctx.walk.responses.map((r) => `${r.method.toUpperCase()} ${r.path}`));
  const walkText = JSON.stringify(ctx.walk.responses) + ctx.walk.pages.map((p) => p.aria).join('\n');
  const otherText = JSON.stringify({ hints: ctx.hints, tests: ctx.tests, openapi: ctx.openapi, source: ctx.source });
  const drafts: Draft[] = [];
  const dropped: { text: string; reason: string }[] = [];
  const droppedObserves: DroppedObserve[] = [];

  res.laws.slice(MAX_LAWS).forEach((l) => dropped.push({ text: l.text, reason: 'over-limit' }));
  for (const l of res.laws.slice(0, MAX_LAWS)) {
    if (!allowed.has(l.source)) {
      dropped.push({ text: l.text, reason: 'source-not-in-context' });
      continue;
    }
    const fromWalk = l.source.startsWith('walk:');
    if (fromWalk && snapshotLiterals(l.text, walkText, otherText).length > 0) {
      dropped.push({ text: l.text, reason: 'snapshot-literal' });
      continue;
    }
    const drop = (observe: string, reason: string): void => {
      droppedObserves.push({ law: l.text, observe, reason });
    };
    const observes: Draft['observes'] = [];
    for (const o of l.observes) {
      if ('screen' in o) {
        const label = `${o.screen.role} "${o.screen.name}"`;
        if (ctx.walk.pages.some((p) => ariaHas(p.aria, o.screen.role, o.screen.name))) observes.push(o);
        // Expectations from hints, tests, etc. may name elements the walk never reached.
        else if (!fromWalk) observes.push({ screen: o.screen, unseen: true });
        else drop(label, 'screen-not-observed');
        continue;
      }
      const label = `${o.net} ${o.json}`;
      const m = NET_RE.exec(o.net);
      if (!m || !JSON_PATH_RE.test(o.json)) {
        drop(label, 'observe-invalid');
        continue;
      }
      const method = m[1]!.toUpperCase();
      const seen = ctx.walk.responses.some((r) => r.method.toUpperCase() === method && r.path === m[2] && r.json !== undefined && resolveJsonPath(r.json, o.json) !== undefined);
      if (seen) observes.push({ net: `${method} ${m[2]}`, json: o.json });
      else drop(label, 'json-path-not-observed');
    }
    if (observes.length === 0) {
      dropped.push({ text: l.text, reason: 'no-observable-facts' });
      continue;
    }
    const endpoints: string[] = [];
    for (const e of l.endpoints) {
      const m = NET_RE.exec(e);
      if (!m) {
        drop(e, 'endpoint-invalid');
        continue;
      }
      const key = `${m[1]!.toUpperCase()} ${m[2]}`;
      if (!observed.has(key)) drop(key, 'endpoint-not-observed');
      else if (!endpoints.includes(key)) endpoints.push(key);
    }
    drafts.push({ text: l.text, endpoints, observes, source: l.source, ...(l.examples?.length ? { examples: l.examples } : {}) });
  }
  return { drafts, dropped, droppedObserves };
}
