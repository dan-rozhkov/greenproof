import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { REPORT_CSS, reasonRu as engineReasonRu } from '@greenproof/engine';
import { z } from 'zod';
import { AREA_NAME_RE } from './config.js';
import type { Law } from './laws.js';
import type { LawMapRow, LawMapStatus } from './map.js';

const law = z.object({
  id: z.string(),
  text: z.string(),
  status: z.enum(['draft', 'accepted', 'rejected']),
  endpoints: z.array(z.string()),
  observes: z.array(
    z.union([
      z.object({ net: z.string(), json: z.string() }),
      z.object({ screen: z.object({ role: z.string(), name: z.string() }) }),
    ]),
  ),
  source: z.string(),
  kind: z.literal('relation').optional(),
  conflicts: z.array(z.string()).optional(),
});

const row = z.object({
  lawId: z.string(),
  text: z.string(),
  status: z.enum(['caught', 'caught_accidental', 'touched', 'touched_unverifiable', 'hole', 'unknown', 'indeterminate']),
  tests: z.array(z.string()),
  caughtBy: z.array(z.string()),
  accidentalBy: z.array(z.string()),
  rules: z.array(z.string()),
  dropped: z.array(z.object({ observe: z.string(), reason: z.string() })),
});

export const ExploreReportSchema = z.object({
  schemaVersion: z.literal(1),
  kind: z.literal('laws'),
  area: z.string(),
  startedAt: z.string(),
  finishedAt: z.string(),
  durationMs: z.number(),
  model: z.object({
    id: z.string(),
    spentUsd: z.number(),
    budgetUsd: z.number(),
    called: z.boolean(),
    costKnown: z.boolean().default(false),
    spentTokens: z.number().default(0),
    budgetTokens: z.number().default(0),
    warnings: z.array(z.string()).default([]),
  }),
  partial: z.boolean(),
  degraded: z.array(z.enum(['model-budget', 'no-accepted-laws', 'context-truncated'])),
  laws: z.array(law),
  dropped: z.array(z.object({ text: z.string(), reason: z.string() })),
  /** Наблюдения, отброшенные при черновике (draftLaws). Отброшенное при построении карты лежит в `map[].dropped`. */
  droppedObserves: z.array(z.object({ law: z.string(), observe: z.string(), reason: z.string() })).default([]),
  map: z.array(row).nullable(),
  sensitivity: z.object({ status: z.enum(['available', 'unavailable']), reason: z.string().optional() }),
  context: z.object({ truncated: z.array(z.string()) }),
});
export type ExploreReport = z.input<typeof ExploreReportSchema>;
type Row = z.infer<typeof row>;

// Проверки на этапе компиляции: схема отчёта и типы laws.ts/map.ts не должны расходиться.
type Eq<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const lawSame: Eq<z.infer<typeof law>, Law> = true;
const rowSame: Eq<Omit<Row, 'status'>, Omit<LawMapRow, 'status'>> = true;
// статусы карты должны входить в схему (схема может знать больше, пока map.ts догоняет)
const statusCovered: [LawMapStatus] extends [Row['status']] ? true : false = true;
void [lawSame, rowSame, statusCovered];

const esc = (s: unknown): string =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const REASON_RU: Record<string, string> = {
  'source-not-in-context': 'источника закона нет в контексте',
  'json-path-not-observed': 'JSON-пути нет в образцах обхода',
  'screen-not-observed': 'элемента нет на снимках экрана обхода',
  'no-observable-facts': 'у закона нет наблюдаемых фактов',
  'endpoint-not-observed': 'эндпоинта нет в образцах обхода',
  'over-limit': 'сверх лимита законов',
  'json-path-unsupported': 'JSON-путь такого вида не поддерживается',
  'snapshot-literal': 'в законе конкретное значение со снимка обхода, а не правило',
  'input-not-observed': 'шага ввода нет в проигранных историях',
  'no-save': 'после ввода не было сохранения',
  duplicate: 'повторяет существующий закон или черновое отношение того же поля',
};
const reasonRu = (r: string): string => REASON_RU[r] ?? r;

/** Причина недоступности чувствительности: перевод движка, сырой код — в скобках. */
const sensReason = (raw: string | undefined): string => {
  if (raw === undefined) return 'причина не указана';
  const ru = engineReasonRu(raw);
  return ru === raw ? raw : `${ru} (${raw})`;
};

const usd = (v: number): string => (v > 0 && v < 0.01 ? '<$0.01' : `$${v.toFixed(2)}`);

const STATUS_RU: Record<Row['status'], { cls: string; text: string }> = {
  caught: { cls: 'c', text: 'пойман' },
  caught_accidental: { cls: 'a', text: 'пойман случайно' },
  touched: { cls: 'i', text: 'тронут, не пойман' },
  touched_unverifiable: { cls: 'n', text: 'тронут, проверить нельзя без оракула' },
  hole: { cls: 'm', text: 'дыра' },
  unknown: { cls: 'u', text: 'неизвестно: чувствительность недоступна' },
  indeterminate: { cls: 'd', text: 'не определено: прогон неполный' },
};

const DEGRADED_RU: Record<ExploreReport['degraded'][number], string> = {
  'model-budget': 'бюджет модели исчерпан',
  'no-accepted-laws': 'нет принятых законов',
  'context-truncated': 'контекст урезан',
};

const EXTRA_CSS = `
:root{--u:#e8e0f0;--d:#d9ecf2}
@media(prefers-color-scheme:dark){:root{--u:#40344f;--d:#1f4350}}
td.u{background:var(--u)}td.d{background:var(--d)}
.legend .u{background:var(--u)}.legend .d{background:var(--d)}
table.laws td,table.laws th{white-space:normal;overflow-wrap:anywhere}
table.laws tbody th{max-width:none;overflow:visible;text-overflow:clip}
`;

function summary(r: ExploreReport): string {
  const n = (s: string): number => r.laws.filter((l) => l.status === s).length;
  let line = `Законов: ${n('accepted')} принято, ${n('draft')} черновиков, ${n('rejected')} отклонено`;
  if (r.map && r.map.length > 0 && r.sensitivity.status === 'available') {
    const c = (...s: Row['status'][]): number => r.map!.filter((x) => s.includes(x.status)).length;
    line += `; поймано тестами ${c('caught', 'caught_accidental')}, тронуто ${c('touched', 'touched_unverifiable')}, дыр ${c('hole')}`;
  }
  return `<p><strong>${esc(line)}</strong></p>`;
}

function mapTable(r: ExploreReport): string {
  if (!r.map || r.map.length === 0) return '<p class="mut">Нет принятых законов — карта не построена.</p>';
  const unavailable = r.sensitivity.status === 'unavailable';
  const legend = `<div class="legend" aria-label="Легенда">${(Object.keys(STATUS_RU) as Row['status'][])
    .map((k) => `<span class="${STATUS_RU[k].cls}">${esc(STATUS_RU[k].text)}</span>`)
    .join('')}</div>`;
  const body = r.map
    .map((x) => {
      const s = STATUS_RU[unavailable ? 'unknown' : x.status];
      const tests = x.tests.length ? x.tests.map(esc).join(', ') : '—';
      const conflicts = r.laws
        .filter((l) => l.kind === 'relation' && l.conflicts?.includes(x.lawId))
        .map((l) => ` <span class="mut">противоречит ${esc(l.id)} (источник ${esc(l.source)})</span>`)
        .join('');
      return `<tr><th scope="row">${esc(x.lawId)}: ${esc(x.text)}${conflicts}</th><td class="${s.cls}">${esc(s.text)}</td><td>${tests}</td></tr>`;
    })
    .join('');
  return `${legend}<div class="wrap"><table class="laws"><caption>Карта: закон × статус × тесты</caption><thead><tr><th scope="col">закон</th><th scope="col">статус</th><th scope="col">тесты</th></tr></thead><tbody>${body}</tbody></table></div>`;
}

function dropped(r: ExploreReport): string {
  const laws = r.dropped.map((d) => `<li>${esc(d.text)} <span class="mut">— ${esc(reasonRu(d.reason))}</span></li>`);
  const list = (rows: { law: string; observe: string; reason: string }[]): string[] => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const d of rows) {
      const key = JSON.stringify([d.law, d.observe, d.reason]);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(`<li>${esc(d.law)}: <code>${esc(d.observe)}</code> <span class="mut">— ${esc(reasonRu(d.reason))}</span></li>`);
    }
    return out;
  };
  const obs = list(r.droppedObserves ?? []);
  const mapped = list((r.map ?? []).flatMap((x) => x.dropped.map((d) => ({ law: x.lawId, ...d }))));
  const part = (title: string, items: string[]): string =>
    items.length ? `<details><summary>${title}: ${items.length}</summary><ul>${items.join('')}</ul></details>` : '';
  return (
    part('Отброшенные законы', laws) +
      part('Отброшенные наблюдения черновика', obs) +
      part('Отброшено при построении карты', mapped) || '<p class="mut">Ничего не отброшено.</p>'
  );
}

export function renderExploreHtml(r: ExploreReport): string {
  const banners: string[] = [];
  if (r.sensitivity.status === 'unavailable') {
    banners.push(`<div class="banner" role="status"><strong>чувствительность недоступна: ${esc(sensReason(r.sensitivity.reason))}</strong></div>`);
  }
  if (r.partial) banners.push('<div class="banner" role="status"><strong>проверено частично</strong></div>');
  for (const d of r.degraded) banners.push(`<div class="banner" role="status">Ограничение: ${esc(DEGRADED_RU[d] ?? d)}</div>`);
  const trunc = r.context.truncated.length
    ? `<details><summary>Урезанный контекст: ${r.context.truncated.length}</summary><ul>${r.context.truncated.map((t) => `<li>${esc(t)}</li>`).join('')}</ul></details>`
    : '<p class="mut">Контекст не урезался.</p>';
  const m = r.model;
  const modelLine = m.called
    ? `модель ${esc(m.id)}: ${m.costKnown ? `${esc(usd(m.spentUsd))} из ${esc(usd(m.budgetUsd))}` : 'стоимость неизвестна'}; ${esc(m.spentTokens ?? 0)} токенов из ${esc(m.budgetTokens ?? 0)}`
    : 'модель не вызывалась';
  const warnings = (m.warnings ?? []).length
    ? `<details open><summary>Предупреждения модели: ${m.warnings!.length}</summary><ul>${m.warnings!.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></details>`
    : '';
  return `<!DOCTYPE html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>greenproof: законы области ${esc(r.area)}</title><style>${REPORT_CSS}${EXTRA_CSS}</style></head><body>
<header><h1>Законы области ${esc(r.area)}</h1>
<div class="mut">${modelLine}</div>${warnings}</header>
<main>
${banners.join('\n')}
<section aria-labelledby="h-sum"><h2 id="h-sum">Сводка</h2>${summary(r)}</section>
<section aria-labelledby="h-map"><h2 id="h-map">Карта законов</h2>${mapTable(r)}</section>
<section aria-labelledby="h-drop"><h2 id="h-drop">Отброшено</h2>${dropped(r)}</section>
<section aria-labelledby="h-ctx"><h2 id="h-ctx">Контекст</h2>${trunc}</section>
</main></body></html>
`;
}

export async function writeExploreReport(outDir: string, r: ExploreReport): Promise<{ json: string; html: string }> {
  if (!AREA_NAME_RE.test(r.area)) throw new Error(`Недопустимое имя области: ${r.area}`);
  const dir = join(outDir, 'explore', r.area);
  await mkdir(dir, { recursive: true });
  const json = join(dir, 'report.json');
  const html = join(dir, 'index.html');
  await writeFile(json, `${JSON.stringify(ExploreReportSchema.parse(r), null, 2)}\n`);
  await writeFile(html, renderExploreHtml(r));
  return { json, html };
}
