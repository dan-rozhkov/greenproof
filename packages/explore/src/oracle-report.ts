import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { REPORT_CSS } from '@greenproof/engine';
import { z } from 'zod';
import { AREA_NAME_RE } from './config.js';
import { factSchema } from './findings.js';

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
  rule: z.string().optional(),
  evidence: z.string().optional(),
  output: z.string().optional(),
});

const locator = z.union([
  z.object({ kind: z.literal('testid'), value: z.string() }).strict(),
  z.object({ kind: z.literal('attr'), name: z.enum(['data-test', 'data-qa']), value: z.string() }).strict(),
  z.object({ kind: z.literal('role'), role: z.string(), name: z.string().optional() }).strict(),
  z.object({ kind: z.enum(['placeholder', 'label', 'alt', 'text', 'title', 'css']), value: z.string() }).strict(),
]);

export const stepSchema = z.union([
  z.object({ kind: z.literal('goto'), path: z.string() }),
  z.object({ kind: z.literal('click'), role: z.string(), name: z.string() }),
  z.object({ kind: z.literal('click'), locator }),
  z.object({ kind: z.literal('fill'), role: z.string(), name: z.string(), value: z.string() }),
  z.object({ kind: z.literal('fill'), locator, value: z.string() }),
  z.object({ kind: z.literal('select'), locator, value: z.string() }),
  z.object({ kind: z.literal('press'), key: z.string(), locator: locator.optional() }),
  z.object({ kind: z.literal('back') }),
  z.object({ kind: z.literal('reload') }),
  z.object({ kind: z.literal('wait'), ms: z.number() }),
]);

export const suiteVerdictSchema = z.union([
  z.object({ kind: z.literal('catches'), tests: z.array(z.string()) }),
  z.object({ kind: z.literal('misses') }),
  z.object({ kind: z.literal('unverifiable'), reason: z.enum(['screen-only', 'not-applicable', 'sensitivity-unavailable', 'incomplete']) }),
]);

const finding = z.object({
  id: z.string(),
  law: z.string(),
  story: z.string(),
  step: z.number(),
  expected: z.string(),
  actual: z.string(),
  facts: z.array(factSchema),
  evidence: z.array(z.string()),
  status: z.enum(['new', 'confirmed', 'false_alarm', 'fixed']),
  reason: z.string().optional(),
  /** Шаги истории: баг = история, ожидание, факт. */
  steps: z.array(stepSchema),
  /** Found on a draft relation law that is not accepted yet. */
  provisional: z.literal(true).optional(),
  repeat: z.enum(['confirmed', 'doubtful']),
  /** Только у подтверждённых повтором: сомнительные набор не проверяют. */
  suite: suiteVerdictSchema.optional(),
  /** В `--replay`: известная находка или регрессия (нет в файле). */
  replay: z.enum(['known', 'regressed']).optional(),
});

export const OracleReportSchema = z.object({
  schemaVersion: z.literal(1),
  kind: z.literal('oracle'),
  area: z.string(),
  replay: z.boolean(),
  startedAt: z.string(),
  finishedAt: z.string(),
  durationMs: z.number(),
  model: z.object({
    id: z.string(),
    spentUsd: z.number(),
    budgetUsd: z.number(),
    called: z.boolean(),
    costKnown: z.boolean(),
    spentTokens: z.number(),
    budgetTokens: z.number(),
    warnings: z.array(z.string()),
  }),
  partial: z.boolean(),
  degraded: z.array(z.enum(['model-budget', 'no-reset', 'browser-budget', 'stories-budget', 'stories-round2', 'oracle-round2', 'context-truncated', 'oracle-not-built', 'agent-unavailable', 'relations', 'code-reading'])),
  laws: z.array(law),
  oracle: z.object({ built: z.boolean(), attempts: z.number(), reused: z.boolean(),
    /** Оракул обновлён перед вторым раундом историй (по экранам, появившимся после действий) и использован дальше. */
    refreshed: z.boolean().default(false),
  }),
  blindLaws: z.array(z.object({ lawId: z.string(), reason: z.string() })),
  stories: z.object({
    total: z.number(),
    played: z.number(),
    /** Истории с шагами, которые не исполнились (forbid, нет элемента, таймаут): оракул смотрит только исполненную часть. */
    notExecuted: z.array(z.object({ id: z.string(), skipped: z.array(z.object({ index: z.number(), reason: z.string() })) })),
    oracleErrors: z.array(z.object({ id: z.string(), error: z.string() })),
  }),
  findings: z.array(finding),
  /** `--replay`: починенные находки (были `new`/`confirmed`, расхождения больше нет). */
  fixedFindings: z.array(z.object({ id: z.string(), law: z.string(), expected: z.string(), actual: z.string() })),
  counts: z.object({ known: z.number(), fixed: z.number(), regressed: z.number() }),
  /** Code reader (explore.code): how it ended and what it brought. `late` = not ready by the wait. */
  code: z
    .object({
      outcome: z.enum(['done', 'cached', 'off', 'failed', 'timeout', 'budget', 'no-answer', 'late', 'aborted']),
      seconds: z.number(),
      toolCalls: z.number(),
      blocked: z.number(),
      costUsd: z.number(),
      /** The reader's own tokens (input + cache + output); they never count toward budget.model_tokens. */
      tokens: z.number().default(0),
      facts: z.number(),
      suspicions: z.number(),
      dropped: z.number(),
    })
    .optional(),
  context: z.object({ truncated: z.array(z.string()) }),
});
export type OracleReport = z.input<typeof OracleReportSchema>;
export type ReportFinding = z.input<typeof finding>;

const esc = (s: unknown): string =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const BLIND_RU: Record<string, string> = {
  'no-observes': 'у закона нет наблюдаемых фактов',
  'no-consistent-detected': 'оракул не заметил согласованную порчу: ожидание берётся из ответа?',
  'oracle-error': 'оракул упал или не построен',
  'no-input-story': 'нет проигранной истории, где вводится поле закона',
};

const SUITE_REASON_RU: Record<string, string> = {
  'screen-only': 'баг не виден в сети',
  'not-applicable': 'поломка по этому факту не применилась к ответам стенда',
  'sensitivity-unavailable': 'чувствительность недоступна',
  incomplete: 'прогон проверки неполный',
};

const DEGRADED_RU: Record<OracleReport['degraded'][number], string> = {
  'model-budget': 'бюджет модели исчерпан',
  'no-reset': 'в конфиге нет reset: истории могли влиять друг на друга',
  'browser-budget': 'бюджет минут браузера исчерпан',
  'stories-budget': 'истории сверх лимита budget.stories не проиграны',
  'stories-round2': 'второй раунд историй не получен (ошибка модели): проиграны истории первого раунда',
  'oracle-round2': 'оракул не обновлён перед вторым раундом (ошибка модели): второй раунд историй пропущен, оракул первого раунда',
  'context-truncated': 'контекст урезан',
  'oracle-not-built': 'оракул не построен за 3 попытки',
  'agent-unavailable': 'модель браузерного агента недоступна: истории написала модель области (explore.stories: model)',
  'code-reading': 'чтение исходников не удалось или недоступно: отношения и цели строились без него',
  relations: 'новые законы-отношения в этом прогоне не составлены (ошибка модели); прежние черновые отношения и их пробы могли проиграться',
};

const STATUS_RU: Record<string, string> = { new: 'новый — проверьте', confirmed: 'подтверждён', fixed: 'починен', false_alarm: 'ложная тревога' };

export function suiteText(s: ReportFinding['suite']): string {
  if (!s) return 'не проверялся';
  if (s.kind === 'catches') return `ваш набор ловит: ${s.tests.join(', ')}`;
  if (s.kind === 'misses') return 'ваш набор это не ловит';
  return `проверить нельзя: ${SUITE_REASON_RU[s.reason] ?? s.reason}`;
}

function locatorText(l: z.infer<typeof locator>): string {
  if (l.kind === 'role') return l.name !== undefined ? `${l.role} «${l.name}»` : l.role;
  if (l.kind === 'attr') return `[${l.name}] «${l.value}»`;
  return `${l.kind} «${l.value}»`;
}

export function stepText(s: ReportFinding['steps'][number]): string {
  switch (s.kind) {
    case 'goto': return `перейти на ${s.path}`;
    case 'click': return `нажать ${'locator' in s ? locatorText(s.locator) : `${s.role} «${s.name}»`}`;
    case 'fill': return `ввести «${s.value}» в ${'locator' in s ? locatorText(s.locator) : `${s.role} «${s.name}»`}`;
    case 'select': return `выбрать «${s.value}» в ${locatorText(s.locator)}`;
    case 'press': return s.locator ? `нажать клавишу ${s.key} в ${locatorText(s.locator)}` : `нажать клавишу ${s.key}`;
    case 'back': return 'назад';
    case 'reload': return 'перезагрузить страницу';
    case 'wait': return `подождать ${s.ms} мс`;
  }
}

function factText(f: ReportFinding['facts'][number]): string {
  return f.kind === 'net'
    ? `${f.method} ${f.path} ${f.json}: ожидалось ${JSON.stringify(f.expected)}, получено ${JSON.stringify(f.actual)}`
    : `экран ${f.role} «${f.name}»: ожидалось «${f.expected}», показано «${f.actual}»`;
}

function findingHtml(f: ReportFinding, laws: z.input<typeof law>[]): string {
  const l = laws.find((x) => x.id === f.law);
  const lawInfo = l
    ? `<p class="mut">Закон ${esc(l.id)}: ${esc(l.text)}${l.rule ? `<br>Правило: ${esc(l.rule)}` : ''}<br>Источник: ${esc(l.source)}${l.evidence ? `<br>Цитата: ${esc(l.evidence)}` : ''}</p>`
    : '';
  const prov = f.provisional ? ' · <span class="mut">закон не принят</span>' : '';
  const steps = f.steps.map((s, i) => `<li${i === f.step ? ' aria-current="step"' : ''}>${esc(stepText(s))}${i === f.step ? ' <strong>← здесь расхождение</strong>' : ''}</li>`).join('');
  const facts = f.facts.map((x) => `<li>${esc(factText(x))}</li>`).join('');
  const ev = f.evidence.length ? `<p class="mut">Наблюдения: ${f.evidence.map(esc).join('; ')}</p>` : '';
  return `<article class="finding"><h3>${esc(f.id)} · закон ${esc(f.law)} · ${esc(STATUS_RU[f.status] ?? f.status)}${f.replay === 'regressed' ? ' · регрессия' : ''}${prov}</h3>
${lawInfo}
<p><strong>Ожидалось:</strong> ${esc(f.expected)}<br><strong>Получено:</strong> ${esc(f.actual)}</p>
<p><strong>${esc(suiteText(f.suite))}</strong></p>
<details open><summary>История ${esc(f.story)}</summary><ol>${steps}</ol></details>
<ul>${facts}</ul>${ev}${f.reason ? `<p class="mut">Причина (человек): ${esc(f.reason)}</p>` : ''}</article>`;
}

export function renderOracleHtml(r: OracleReport): string {
  const banners: string[] = [];
  if (r.partial) banners.push('<div class="banner" role="status"><strong>проверено частично</strong></div>');
  for (const d of r.degraded) banners.push(`<div class="banner" role="status">Ограничение: ${esc(DEGRADED_RU[d] ?? d)}</div>`);
  const main = r.findings.filter((f) => f.repeat === 'confirmed');
  const doubtful = r.findings.filter((f) => f.repeat === 'doubtful');
  const m = r.model;
  const modelLine = m.called
    ? `модель ${esc(m.id)}: ${m.costKnown ? `$${m.spentUsd.toFixed(2)} из $${m.budgetUsd}` : 'стоимость неизвестна'}; ${esc(m.spentTokens)} токенов из ${esc(m.budgetTokens)}`
    : 'модель не вызывалась';
  const oracleLine = r.oracle.refreshed ? '<p class="mut">Оракул обновлён перед вторым раундом историй: учтены экраны, появившиеся после действий.</p>' : '';
  const withFindings = new Set(r.findings.map((f) => f.law));
  const lawsRows = r.laws
    .filter((l) => l.status === 'accepted' || (l.status === 'draft' && l.kind === 'relation' && withFindings.has(l.id)))
    .map((l) => {
      const blind = r.blindLaws.find((b) => b.lawId === l.id);
      const conflicts = r.laws
        .filter((x) => x.kind === 'relation' && x.conflicts?.includes(l.id))
        .map((x) => ` <span class="mut">противоречит ${esc(x.id)} (источник ${esc(x.source)})</span>`)
        .join('');
      return `<tr><th scope="row">${esc(l.id)}: ${esc(l.text)}${l.status === 'draft' ? ' <span class="mut">(черновик)</span>' : ''}${conflicts}</th><td>${blind ? 'слепой' : 'проверен оракулом'}</td></tr>`;
    })
    .join('');
  const list = (title: string, items: string[]): string => (items.length ? `<details><summary>${title}: ${items.length}</summary><ul>${items.join('')}</ul></details>` : '');
  const sum = `Законов принято: ${r.laws.filter((l) => l.status === 'accepted').length}; историй проиграно: ${r.stories.played} из ${r.stories.total}; багов: ${main.length}${r.replay ? `; известных ${r.counts.known}, починено ${r.counts.fixed}, регрессий ${r.counts.regressed}` : ''}`;
  return `<!DOCTYPE html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>greenproof: оракул области ${esc(r.area)}</title><style>${REPORT_CSS}
.finding{border:1px solid var(--bd,#8884);border-radius:8px;padding:12px 16px;margin:12px 0}table.laws td,table.laws th{white-space:normal;overflow-wrap:anywhere}</style></head><body>
<header><h1>Оракул области ${esc(r.area)}${r.replay ? ' (повтор без модели)' : ''}</h1><div class="mut">${modelLine}</div></header>
<main>
${banners.join('\n')}
<section aria-labelledby="h-sum"><h2 id="h-sum">Сводка</h2><p><strong>${esc(sum)}</strong></p>${oracleLine}</section>
<section aria-labelledby="h-bugs"><h2 id="h-bugs">Баги</h2>${main.length ? main.map((f) => findingHtml(f, r.laws)).join('') : '<p class="mut">Подтверждённых багов нет.</p>'}</section>
<section aria-labelledby="h-laws"><h2 id="h-laws">Законы</h2><div class="wrap"><table class="laws"><caption>Законы и зрячесть оракула</caption><thead><tr><th scope="col">закон</th><th scope="col">оракул</th></tr></thead><tbody>${lawsRows}</tbody></table></div></section>
<section aria-labelledby="h-more"><h2 id="h-more">Свёрнуто</h2>
${list('Сомнительно (не повторилось)', doubtful.map((f) => `<li>${esc(f.law)}: ${esc(f.expected)} → ${esc(f.actual)} <span class="mut">(история ${esc(f.story)})</span></li>`))}
${list('Слепые законы (оракул не прошёл самопроверку)', r.blindLaws.map((b) => `<li>${esc(b.lawId)} <span class="mut">— ${esc(BLIND_RU[b.reason] ?? b.reason)}</span></li>`))}
${list('Починено', r.fixedFindings.map((f) => `<li>${esc(f.id)} (${esc(f.law)}): ${esc(f.expected)} → ${esc(f.actual)}</li>`))}
${list('Истории с неисполненными шагами', r.stories.notExecuted.map((s) => `<li>${esc(s.id)}: ${s.skipped.map((k) => `шаг ${k.index + 1} (${esc(k.reason)})`).join(', ')}</li>`))}
${list('Сбои оракула на историях', r.stories.oracleErrors.map((s) => `<li>${esc(s.id)}: ${esc(s.error)}</li>`))}
${list('Урезанный контекст', r.context.truncated.map((t) => `<li>${esc(t)}</li>`))}
</section>
</main></body></html>
`;
}

export async function writeOracleReport(outDir: string, r: OracleReport): Promise<{ json: string; html: string }> {
  if (!AREA_NAME_RE.test(r.area)) throw new Error(`Недопустимое имя области: ${r.area}`);
  const dir = join(outDir, 'explore', r.area);
  await mkdir(dir, { recursive: true });
  const json = join(dir, 'oracle-report.json');
  const html = join(dir, 'oracle.html');
  await writeFile(json, `${JSON.stringify(OracleReportSchema.parse(r), null, 2)}\n`);
  await writeFile(html, renderOracleHtml(r));
  return { json, html };
}
