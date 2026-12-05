import type { Report, TestReport, Verdict } from '../report/model.js';
import type { GatePolicy } from './policy.js';
import { isNewTest, isTestLike, matchTargets } from './targets.js';

export interface GateInput {
  changedFiles: string[];
  /** Ключ — путь изменённого файла; `null` — файла нет в базе. */
  baseSources: Record<string, string | null>;
}

export interface GateResult {
  conclusion: 'success' | 'failure' | 'neutral';
  title: string;
  summaryMarkdown: string;
  reasons: string[];
}

/** Лимит GitHub на `output.summary` — 65 535; оставляем запас под пометку об усечении. */
export const SUMMARY_LIMIT = 60_000;

export const needsRun = (changedFiles: string[]): boolean => changedFiles.some(isTestLike);

const VERDICT_RU: Record<Verdict, string> = {
  strong: 'сильный',
  partial: 'частично',
  catches_nothing: 'ничего не ловит',
  harmful: 'вредный',
  indeterminate: 'не определён',
  unavailable: 'недоступно',
  not_targeted: 'не проверялся',
};

const cell = (s: string) => s.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');

function result(conclusion: GateResult['conclusion'], title: string, lines: string[], reasons: string[]): GateResult {
  return { conclusion, title, summaryMarkdown: lines.join('\n'), reasons };
}

function policyLine(policy: GatePolicy): string {
  const names = policy.fail_on.map((v) => `«${VERDICT_RU[v]}»`).join(' и ');
  const parts = [names ? `${names} не пускаются` : 'вердикты не блокируют'];
  if (policy.min_strength !== null) parts.push(`сила каждого нового теста не ниже ${policy.min_strength}`);
  return `Порог: ${parts.join('; ')}.`;
}

export function evaluateGate(report: Report, policy: GatePolicy, input: GateInput): GateResult {
  if (!needsRun(input.changedFiles)) {
    return result('success', 'PR не меняет тесты', ['PR не меняет тесты: поломки не запускались.'], ['no-tests-changed']);
  }
  const neutral = (title: string, extra: string[] = [], reason = title) =>
    result('neutral', title, [title + '.', ...extra], [reason]);

  if (report.sensitivity.status === 'unavailable') {
    const why = report.sensitivity.reason ? ` (${report.sensitivity.reason})` : '';
    return neutral(`Проверка недоступна${why}`, [], 'sensitivity-unavailable');
  }
  const allFailed = report.tests.length > 0 && report.tests.every((t) => t.baseline === 'failed');
  if (report.degraded.includes('stand-suspect') || allFailed) {
    const hint = policy.stand_auth
      ? 'Стенд отвечает не как приложение; проверьте адрес деплоя и значение секрета stand_auth.'
      : 'Похоже, стенд закрыт страницей входа; если preview защищён, задайте gate.stand_auth в greenproof.yml.';
    return neutral('Стенд не отвечает как приложение', [hint], 'stand-suspect');
  }

  const { targetIds, byTest, unmatched } = matchTargets(input.changedFiles, report.tests);
  if (targetIds.size === 0) {
    const files = unmatched.map((p) => `- \`${cell(p)}\``);
    return neutral(
      'Не удалось сопоставить изменённые тесты с отчётом junit',
      files.length ? ['Изменённые файлы:', ...files] : [],
      'no-target-match',
    );
  }

  const targets = report.tests.filter((t) => targetIds.has(t.id));
  const rows = targets.map((t) => {
    const src = byTest.get(t.id);
    const base = src !== undefined ? (input.baseSources[src] ?? null) : null;
    return { t, isNew: isNewTest(t.name, base) };
  });
  const fresh = rows.filter((r) => r.isNew);
  const violates = (t: TestReport): boolean =>
    policy.fail_on.includes(t.verdict) ||
    (policy.min_strength !== null && t.score.value !== null && t.score.value < policy.min_strength);
  const bad = fresh.filter((r) => violates(r.t));

  rows.sort((a, b) => Number(violates(b.t) && b.isNew) - Number(violates(a.t) && a.isNew) || Number(b.isNew) - Number(a.isNew) || (a.t.id < b.t.id ? -1 : 1));
  const tableRows = rows.map(({ t, isNew }) => {
    const caught = t.score.applicable > 0 ? `${t.score.caught} из ${t.score.applicable}` : '—';
    const note = isNew ? (t.reason ? t.reason : '') : 'был до PR';
    return `| ${cell(`${t.file} › ${t.name.includes('›') ? t.name.split('›').pop()!.trim() : t.name}`)} | ${VERDICT_RU[t.verdict]} | ${caught} | ${cell(note)} |`;
  });

  const head = [
    `Проверено ${targets.length} ${targets.length === 1 ? 'тест' : 'тестов'}, которые изменил этот PR (новых: ${fresh.length}). Стенд: ${report.config.base_url}`,
    '',
  ];
  const tableHead = ['| Тест | Вердикт | Ловит | Примечание |', '| --- | --- | --- | --- |'];
  const tail = ['', policyLine(policy)];
  if (unmatched.length) tail.push('', `Не сопоставлены с отчётом junit: ${unmatched.map((p) => `\`${cell(p)}\``).join(', ')}.`);
  if (report.partial) tail.push('', 'Проверено частично: кончился бюджет прогона.');
  const unscored = fresh.filter((r) => r.t.score.value === null).length;
  if (unscored > 0) tail.push('', `У ${unscored} новых тестов нет оценки (не проверялись, не определены или недоступны): порог их не нарушает.`);

  let shown = tableRows;
  const build = () => [...head, ...tableHead, ...shown, ...tail].join('\n');
  let md = build();
  if (md.length > SUMMARY_LIMIT) {
    const total = tableRows.length;
    let n = tableRows.length;
    while (n > 0) {
      n = Math.floor(n * 0.8);
      shown = [...tableRows.slice(0, n), `| … ещё ${total - n} строк не показаны (лимит GitHub на длину сводки) | | | |`];
      md = build();
      if (md.length <= SUMMARY_LIMIT) break;
    }
    if (md.length > SUMMARY_LIMIT) md = md.slice(0, SUMMARY_LIMIT) + '\n…сводка усечена';
  }

  const lines = md.split('\n');
  const make = (c: GateResult['conclusion'], title: string, reasons: string[]): GateResult => ({ conclusion: c, title, summaryMarkdown: lines.join('\n'), reasons });

  if (bad.length > 0) {
    const n = bad.length;
    const m = fresh.length;
    const kind = bad.every((r) => r.t.verdict === 'catches_nothing')
      ? 'ничего не ловят'
      : bad.every((r) => r.t.verdict === 'harmful')
        ? 'вредные'
        : 'не прошли проверку';
    return make('failure', `${n} из ${m} новых тестов ${kind}`, bad.map((r) => `${r.t.id}: ${r.t.verdict}`));
  }
  if (report.partial) return make('neutral', 'Проверено частично: бюджет', ['partial']);
  if (fresh.length === 0) return make('success', 'PR не добавляет новых тестов: изменены только прежние', ['no-new-tests']);
  return make('success', `Все ${fresh.length} новых тестов проходят проверку`, []);
}
