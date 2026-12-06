import pc from 'picocolors';
import { activeLaws, suiteText, type Law, type OracleReport } from '@greenproof/explore';

/** Console summary of an oracle report. Findings of draft relations (provisional) are marked: their law is not accepted yet. */
export function oracleSummary(r: OracleReport, htmlPath: string): string {
  const main = r.findings.filter((f) => f.repeat === 'confirmed');
  const doubtful = r.findings.length - main.length;
  const provisional = main.filter((f) => f.provisional).length;
  const lines = [pc.bold(`Оракул области ${r.area}${r.replay ? ' (повтор без модели)' : ''}: историй ${r.stories.played} из ${r.stories.total}, багов ${main.length}${provisional > 0 ? ` (из них по непринятым законам ${provisional})` : ''}`)];
  if (!r.oracle.built) lines.push(pc.yellow('Оракул не построен: законы проверить не удалось.'));
  for (const f of main) {
    lines.push(`${f.id} (закон ${f.law}${f.provisional ? ', закон не принят' : ''}, история ${f.story}): ${f.expected} -> ${f.actual}; ${suiteText(f.suite)}${f.replay === 'regressed' ? ' [регрессия]' : ''}`);
  }
  if (r.replay) lines.push(`Известных ${r.counts.known}, починено ${r.counts.fixed}, регрессий ${r.counts.regressed}`);
  if (doubtful > 0) lines.push(`Сомнительных (не повторились): ${doubtful}`);
  if (r.blindLaws.length > 0) lines.push(pc.yellow(`Слепых законов: ${r.blindLaws.map((b) => b.lawId).join(', ')} (находки по ним не показываются)`));
  if (r.model.called) {
    const m = r.model;
    lines.push(`Модель ${m.id}: ${m.costKnown ? `$${m.spentUsd.toFixed(4)} из $${m.budgetUsd}` : 'стоимость неизвестна'}; ${m.spentTokens} токенов из ${m.budgetTokens}`);
    for (const w of m.warnings) lines.push(pc.yellow(`Предупреждение модели: ${w}`));
  }
  if (r.degraded.includes('model-budget')) lines.push(pc.yellow('Бюджет модели исчерпан: отчёт частичный.'));
  if (r.degraded.includes('no-reset')) lines.push(pc.yellow('Нет explore.reset: истории могли влиять друг на друга.'));
  if (r.partial && !r.degraded.includes('model-budget')) lines.push(pc.yellow('Проверено частично: сработал один из бюджетов.'));
  lines.push(`Отчёт: ${htmlPath}`);
  return lines.join('\n');
}

/**
 * `--fail-on new`: findings new and confirmed in the main list; `any`: all but false_alarm and fixed.
 * Provisional findings (laws of draft relations nobody reviewed yet) never fail the run.
 */
export function failOnHit(r: OracleReport, mode: 'new' | 'any'): boolean {
  return r.findings
    .filter((f) => f.repeat === 'confirmed' && !f.provisional)
    .some((f) => (mode === 'new' ? f.status === 'new' || f.status === 'confirmed' : f.status !== 'false_alarm' && f.status !== 'fixed'));
}

/** Note about drafts in the laws file: draft facts wait for review, draft relations run as provisional laws. */
export function draftsNote(laws: Law[]): string {
  const drafts = laws.filter((l) => l.status === 'draft');
  // at most MAX_RELATIONS draft relations run (activeLaws): the newest ones
  const relations = activeLaws(laws).filter((l) => l.status === 'draft').length;
  if (relations === 0) return `Черновиков в файле: ${drafts.length}; в работу идут только принятые законы.`;
  return `Черновиков в файле: ${drafts.length}; в работу идут принятые законы и черновые законы-отношения (${relations}) — как предварительные: их находки помечены «закон не принят» и не влияют на --fail-on.`;
}
