import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Attempt, Report, TestReport, Verdict } from './model.js';

const esc = (s: unknown): string =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** Причины попыток и тестов по-русски. Неизвестные коды показываем как есть. */
export const REASON_RU: Record<string, string> = {
  marker: 'в тексте ошибки есть признак поломки',
  'assertion-mismatch': 'утверждение не сошлось',
  assertion: 'упало утверждение',
  'assertion-timeout': 'таймаут ожидания утверждения',
  timeout: 'таймаут',
  'error-after-corruption': 'ошибка после поломки',
  'hits-no-message': 'упал без сообщения',
  'no-corrupted-hits': 'поломка не затронула запросы теста',
  'clean-rerun-failed': 'контрольный прогон без поломки тоже упал',
  'clean-rerun-skipped': 'контрольный прогон пропущен: бюджет',
  'test-not-selected': 'команда не выбрала этот тест',
  skipped_budget: 'не проверено: бюджет',
  stopped_by_user: 'остановлено пользователем',
  'skipped-in-baseline': 'пропущен в наборе',
  'fails-in-baseline': 'падает уже без поломок',
  'fails-in-isolation': 'падает при одиночном запуске',
  'no-traffic-through-proxy': 'трафик не шёл через прокси',
  'proxy-failed': 'не удалось поднять прокси',
  'install-failed': 'не удалась установка зависимостей',
  'no-tests-found': 'тесты не найдены',
  'no-single-command': 'не задана команда одиночного запуска',
};
export const reasonRu = (r: string): string => {
  const known = REASON_RU[r];
  if (known !== undefined) return known;
  const head = r.split(':')[0]!;
  return REASON_RU[head] !== undefined ? `${REASON_RU[head]}${r.slice(head.length)}` : r;
};

const VERDICT_RU: Record<Verdict, { sym: string; text: string }> = {
  strong: { sym: '✓', text: 'сильный' },
  partial: { sym: '½', text: 'частичный' },
  catches_nothing: { sym: '✗', text: 'ничего не ловит' },
  harmful: { sym: '!', text: 'вредный: падает без поломок' },
  indeterminate: { sym: '?', text: 'неопределённо' },
  unavailable: { sym: '—', text: 'недоступно' },
  not_targeted: { sym: '—', text: 'поломки не затрагивали тест' },
};

const CELL: Record<Attempt['status'], { cls: string; text: string; title: string }> = {
  caught: { cls: 'c', text: '✓ поймал', title: 'поймал' },
  accidental: { cls: 'a', text: '½ случайно', title: 'поймал случайно' },
  missed: { cls: 'm', text: '✗ промолчал', title: 'промолчал' },
  not_applicable: { cls: 'n', text: '— не применимо', title: 'не применимо' },
  indeterminate: { cls: 'i', text: '? неопределённо', title: 'неопределённо' },
  skipped_budget: { cls: 'b', text: '⏸ бюджет', title: 'не проверено (бюджет)' },
};

const DEGRADED_RU: Record<Report['degraded'][number], string> = {
  'no-junit': 'нет junit: весь набор считается одним тестом',
  'no-single': 'нет команды одиночного запуска',
  'workers-clamped': 'параллельность снижена до 1',
  'stand-suspect': 'нет подтверждения, что на стенде нужное приложение',
  'loopback-third-party': 'запросы к другому локальному хосту сочтены сторонними: добавьте его в app.origins',
};

export const REPORT_CSS = `
:root{--bg:#fff;--fg:#1d2330;--mut:#5b6475;--line:#d9dde5;--card:#f5f6f9;--c:#d6f2dd;--a:#fff0c2;--m:#ffd9d6;--n:#eceff3;--i:#e3dcf7;--b:#dbe8f8;--warn:#fff0c2}
@media(prefers-color-scheme:dark){:root{--bg:#14171d;--fg:#e6e9ef;--mut:#9aa3b5;--line:#2c323f;--card:#1c2029;--c:#1f4a2c;--a:#5a4a14;--m:#5e2622;--n:#262b35;--i:#3a3162;--b:#223a5c;--warn:#5a4a14}}
*{box-sizing:border-box}
body{margin:0;padding:24px;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;max-width:1200px;margin-inline:auto}
h1{font-size:22px;margin:0 0 4px}h2{font-size:18px;margin:32px 0 12px}
.mut{color:var(--mut)}
.banner{background:var(--warn);padding:10px 14px;border-radius:8px;margin:12px 0;border:1px solid var(--line)}
.big{display:flex;flex-wrap:wrap;gap:12px;margin:16px 0}
.big div{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 18px;min-width:180px}
.big strong{display:block;font-size:34px;line-height:1.1}
ul.tests{list-style:none;padding:0;margin:0}
ul.tests li{padding:10px 0;border-top:1px solid var(--line)}
.tag{display:inline-block;border-radius:6px;padding:1px 8px;font-size:13px;background:var(--n)}
.wrap{overflow:auto;max-height:80vh;border:1px solid var(--line);border-radius:8px}
table{border-collapse:separate;border-spacing:0;font-size:13px}
caption{text-align:left;padding:8px;font-weight:600}
th,td{border-bottom:1px solid var(--line);border-right:1px solid var(--line);padding:4px 8px;white-space:nowrap}
thead th{position:sticky;top:0;background:var(--card);z-index:2;text-align:left;vertical-align:bottom}
tbody th{position:sticky;left:0;background:var(--card);z-index:1;text-align:left;font-weight:500;max-width:340px;overflow:hidden;text-overflow:ellipsis}
thead th:first-child{left:0;z-index:3}
td.c{background:var(--c)}td.a{background:var(--a)}td.m{background:var(--m)}td.n{background:var(--n)}td.i{background:var(--i)}td.b{background:var(--b)}
.legend{display:flex;flex-wrap:wrap;gap:8px;margin:8px 0;font-size:13px}.legend span{padding:2px 8px;border-radius:6px}
.legend .c{background:var(--c)}.legend .a{background:var(--a)}.legend .m{background:var(--m)}.legend .n{background:var(--n)}.legend .i{background:var(--i)}.legend .b{background:var(--b)}
details{border:1px solid var(--line);border-radius:8px;padding:6px 12px;margin:8px 0}summary{cursor:pointer}
pre{white-space:pre-wrap;word-break:break-word;background:var(--card);padding:8px;border-radius:6px;font-size:12px}
table.req td,table.req th{white-space:normal;word-break:break-all}
`;

function describeRule(r: Report['corruptions'][number]['rule']): string {
  const a = r.action;
  const what =
    'fail' in a ? `ответ ${a.fail}`
    : 'body' in a ? 'подмена тела ответа'
    : 'json_path' in a ? `${a.json_path} = ${JSON.stringify(a.value)}`
    : 'delay_ms' in a ? `задержка ${a.delay_ms} мс`
    : 'strip_header' in a ? `убран заголовок ${a.strip_header}`
    : `редирект на ${a.redirect}`;
  return `${r.match.method} ${r.match.path}: ${what}`;
}

function testLine(t: TestReport, attempts: Attempt[], unavailable: boolean): string {
  const mine = attempts.filter((a) => a.testId === t.id);
  const v = VERDICT_RU[t.verdict];
  const parts: string[] = [];
  if (!unavailable && t.score.applicable > 0) {
    const missed = mine.filter((a) => a.status === 'missed').map((a) => a.corruptionId);
    const acc = mine.filter((a) => a.status === 'accidental');
    parts.push(`<strong>поймал ${t.score.caught} из ${t.score.applicable}</strong>`);
    if (missed.length) parts.push(`не поймал: ${missed.map(esc).join(', ')}`);
    if (acc.length) parts.push(`случайно: ${acc.map((a) => `${esc(a.corruptionId)}${a.reason ? ` (${esc(reasonRu(a.reason))})` : ''}`).join(', ')}`);
    if (t.score.value !== null) parts.push(`чувствительность ${Math.round(t.score.value * 100)}%`);
  } else if (t.reason) parts.push(esc(reasonRu(t.reason)));
  return `<li><span class="tag">${v.sym} ${esc(v.text)}</span> <strong>${esc(t.name)}</strong> <span class="mut">${esc(t.file)}</span><br>${parts.join(' · ')}</li>`;
}

function matrix(r: Report): string {
  if (r.corruptions.length === 0 || r.attempts.length === 0) return '<p class="mut">Проверок не было, матрицу строить не из чего.</p>';
  const by = new Map(r.attempts.map((a) => [`${a.testId}\u0000${a.corruptionId}`, a]));
  const rows = r.tests.filter((t) => r.attempts.some((a) => a.testId === t.id));
  const head = r.corruptions.map((c) => `<th scope="col" title="${esc(describeRule(c.rule))}">${esc(c.id)}</th>`).join('');
  const body = rows
    .map((t) => {
      const cells = r.corruptions
        .map((c) => {
          const a = by.get(`${t.id}\u0000${c.id}`);
          if (!a) return '<td class="n" title="пара не проверялась">·</td>';
          const m = CELL[a.status];
          const why = a.reason ? `: ${reasonRu(a.reason)}` : '';
          return `<td class="${m.cls}" title="${esc(m.title + why)}">${esc(m.text)}</td>`;
        })
        .join('');
      return `<tr><th scope="row" title="${esc(t.id)}">${esc(t.name)}</th>${cells}</tr>`;
    })
    .join('');
  const legend = (Object.keys(CELL) as Attempt['status'][])
    .map((k) => `<span class="${CELL[k].cls}">${esc(k === 'skipped_budget' ? '⏸ не проверено: бюджет' : CELL[k].text)}</span>`)
    .join('');
  return `<div class="legend" aria-label="Легенда">${legend}<span class="n">· пара не проверялась</span></div>
<div class="wrap"><table><caption>Матрица: тест × поломка</caption><thead><tr><th scope="col">тест</th>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

function evidence(r: Report): string {
  const failing = r.attempts.filter(
    (a) =>
      a.status === 'caught' ||
      a.status === 'accidental' ||
      a.status === 'indeterminate' ||
      (a.status === 'skipped_budget' && (a.evidence.requests.length > 0 || a.evidence.failureMessage !== undefined)),
  );
  if (failing.length === 0) return '<p class="mut">Падений с поломкой не было.</p>';
  const name = new Map(r.tests.map((t) => [t.id, t.name]));
  return failing
    .map((a) => {
      const reqs = a.evidence.requests;
      const table = reqs.length
        ? `<table class="req"><thead><tr><th scope="col">метод</th><th scope="col">путь</th><th scope="col">статус</th><th scope="col">поломка</th></tr></thead><tbody>${reqs
            .map((q) => `<tr><td>${esc(q.method)}</td><td>${esc(q.host)}${esc(q.path)}</td><td>${q.status}</td><td>${q.corruptedBy ? esc(q.corruptedBy) : '—'}</td></tr>`)
            .join('')}</tbody></table>`
        : '<p class="mut">Запросов через прокси не было.</p>';
      const msg = a.evidence.failureMessage ? `<h4>Текст ошибки</h4><pre>${esc(a.evidence.failureMessage)}</pre>` : '';
      return `<details><summary>${esc(name.get(a.testId) ?? a.testId)} × ${esc(a.corruptionId)}: ${esc(CELL[a.status].title)}${a.reason ? `, ${esc(reasonRu(a.reason))}` : ''}</summary><h4>Запросы прокси</h4>${table}${msg}</details>`;
    })
    .join('\n');
}

export function renderHtml(r: Report): string {
  const unavailable = r.sensitivity.status === 'unavailable';
  const scored = r.tests.filter((t) => t.verdict === 'strong' || t.verdict === 'partial' || t.verdict === 'catches_nothing');
  const banners: string[] = [];
  if (unavailable) banners.push(`<div class="banner" role="status"><strong>чувствительность недоступна:</strong> ${esc(reasonRu(r.sensitivity.reason ?? 'причина не указана'))}</div>`);
  if (r.partial) banners.push(`<div class="banner" role="status"><strong>проверено частично:</strong> ${r.partial_reason === 'stopped_by_user' ? 'прогон остановлен пользователем до проверки всех пар.' : 'бюджет закончился раньше, чем проверены все пары.'}</div>`);
  if (r.degraded.includes('stand-suspect')) {
    banners.push(`<div class="banner" role="alert"><strong>Похоже, на ${esc(r.config.base_url)} отвечает не то приложение.</strong> Базовый прогон не дошёл до стенда или упал целиком; результаты ниже ненадёжны. Проверьте base_url или задайте <code>app.expect</code> в greenproof.yml.</div>`);
  }
  for (const d of r.degraded.filter((x) => x !== 'stand-suspect')) banners.push(`<div class="banner" role="status">Ограничение: ${esc(DEGRADED_RU[d as Report['degraded'][number]] ?? d)}</div>`);

  const nothingScored = !r.tests.some((t) => t.score.applicable > 0);
  const whyNothing = [...new Set(r.tests.filter((t) => t.reason).map((t) => reasonRu(t.reason!)))].join('; ') || 'нет применимых проверок';
  const summary = unavailable
    ?  `<p>Проверка чувствительности не состоялась, поэтому оценок тестам нет.</p>${r.summary.harmful ? `<div class="big"><div><strong>${r.summary.harmful}</strong>тестов падают без поломок</div></div>` : ''}`
    : nothingScored
    ? `<p>Ничего не проверено: ${esc(whyNothing)}.</p>${r.summary.harmful ? `<div class="big"><div><strong>${r.summary.harmful}</strong>тестов падают без поломок</div></div>` : ''}`
    : `<div class="big">
<div><strong>${r.summary.catchesNothing} из ${scored.length}</strong>тестов ничего не ловят</div>
<div><strong>${r.summary.uncaughtCorruptions.length}</strong>поломок, которые не поймал никто</div>
<div><strong>${r.summary.harmful}</strong>тестов падают без поломок</div>
</div>${r.summary.uncaughtCorruptions.length ? `<p>Не пойманы: ${r.summary.uncaughtCorruptions.map(esc).join(', ')}</p>` : ''}`;

  const signals = r.signals.map((s) => `<li>${esc(s.name)}: <span class="mut">в V1 не считается</span></li>`).join('');

  return `<!DOCTYPE html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>greenproof: отчёт</title><style>${REPORT_CSS}</style></head><body>
<header><h1>Ловят ли ваши тесты поломки?</h1>
<div class="mut">${esc(r.config.base_url)} · режим прокси: ${esc(r.config.mode)} · каталог поломок ${esc(r.catalogVersion)} · ${esc(r.startedAt)}</div></header>
<main>
${banners.join('\n')}
<section aria-labelledby="h-sum"><h2 id="h-sum">Сводка</h2>${summary}</section>
<section aria-labelledby="h-tests"><h2 id="h-tests">Тесты</h2><ul class="tests">${r.tests.map((t) => testLine(t, r.attempts, unavailable)).join('\n') || '<li class="mut">Тестов нет.</li>'}</ul></section>
<section aria-labelledby="h-matrix"><h2 id="h-matrix">Матрица</h2>${matrix(r)}</section>
<section aria-labelledby="h-ev"><h2 id="h-ev">Что видел прокси</h2>${evidence(r)}</section>
<section aria-labelledby="h-sig"><h2 id="h-sig">Остальные сигналы</h2><ul>${signals}</ul></section>
</main></body></html>
`;
}

export async function writeReport(dir: string, report: Report): Promise<{ json: string; html: string }> {
  await mkdir(dir, { recursive: true });
  const json = join(dir, 'report.json');
  const html = join(dir, 'index.html');
  await writeFile(json, `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(html, renderHtml(report));
  return { json, html };
}
