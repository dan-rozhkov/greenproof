import { z } from 'zod';
import type { AreaContext } from './context.js';
import type { Law } from './laws.js';
import type { ModelClient } from './model.js';

const NET_RE = /^\s*([A-Za-z]+)\s+(\/[^\s?#]*)\s*$/;
const JSON_PATH_RE = /^\$(\.\w+|\[\d+\])*$/;

const observeSchema = z.union([
  z.object({ net: z.string(), json: z.string() }).strict(),
  z.object({ screen: z.object({ role: z.string(), name: z.string() }).strict() }).strict(),
]);

const responseSchema = z.object({
  laws: z
    .array(
      z.object({
        text: z.string().min(1),
        endpoints: z.array(z.string()),
        observes: z.array(observeSchema),
        source: z.string().min(1),
      }),
    )
    .min(1)
    .max(15),
});

export const SYSTEM_PROMPT = `Ты помогаешь описать законы области веб-приложения. Закон — одно проверяемое утверждение о поведении области, по-русски.
Правила:
- Один закон — одно утверждение. Без визуала, скорости и безопасности.
- Предложи от 5 до 15 законов, только то, что подтверждается переданным контекстом.
- observes.net — только эндпоинты из walk.responses в виде "METHOD /path" (без ? и #); observes.json — путь вида $.a.b или $.a[0].b в JSON-ответе этого эндпоинта.
- observes.screen — роль и имя элемента из снимков walk.pages[].aria.
- endpoints — эндпоинты вида "METHOD /path", которых касается закон.
- source — ровно одно значение из списка sources: путь файла теста или исходника, hints, openapi или walk:<путь страницы>.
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

export async function draftLaws(
  ctx: AreaContext,
  model: ModelClient,
  area: string,
): Promise<{ drafts: Draft[]; dropped: { text: string; reason: string }[] }> {
  const res = await model.generate({
    purpose: `laws-${area}`,
    system: SYSTEM_PROMPT,
    payload: {
      area,
      sources: ctx.sources,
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
  const drafts: Draft[] = [];
  const dropped: { text: string; reason: string }[] = [];

  for (const l of res.laws) {
    if (!allowed.has(l.source)) {
      dropped.push({ text: l.text, reason: 'source-not-in-context' });
      continue;
    }
    const observes: Draft['observes'] = [];
    for (const o of l.observes) {
      if ('screen' in o) {
        if (ctx.walk.pages.some((p) => p.aria.includes(o.screen.name))) observes.push(o);
        continue;
      }
      const m = NET_RE.exec(o.net);
      if (!m || !JSON_PATH_RE.test(o.json)) continue;
      const method = m[1]!.toUpperCase();
      const seen = ctx.walk.responses.some((r) => r.method.toUpperCase() === method && r.path === m[2] && r.json !== undefined && resolveJsonPath(r.json, o.json) !== undefined);
      if (seen) observes.push({ net: `${method} ${m[2]}`, json: o.json });
    }
    if (observes.length === 0) {
      dropped.push({ text: l.text, reason: 'no-observable-facts' });
      continue;
    }
    const endpoints = l.endpoints.flatMap((e) => {
      const m = NET_RE.exec(e);
      return m ? [`${m[1]!.toUpperCase()} ${m[2]}`] : [];
    });
    drafts.push({ text: l.text, endpoints, observes, source: l.source });
  }
  return { drafts, dropped };
}
