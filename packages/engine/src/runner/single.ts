import type { TestCase } from '../ids.js';

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Regex для -g / --test-name-pattern. Проверено на реальных наборах:
 * - Playwright сопоставляет с заголовком, где части (проект, файл, describe, название) склеены ПРОБЕЛОМ,
 *   поэтому `^` в начале ломает поиск, а ' › ' из junit-имени должен совпадать и с пробелом;
 * - node:test матчит имя теста (с `^…$` тоже работает).
 * Итог: `(?:^| )` + имя + `$` — начало либо граница слова-части, конец жёсткий.
 */
export function grepPattern(name: string): string {
  return `(?:^| )${escapeRegex(name).split(' › ').join('(?: › | )')}$`;
}

export function renderSingleCommand(template: string, t: TestCase): string {
  return template.replace(/\{(file|name|grep)\}/g, (_m, key: string) => {
    if (key === 'file') return shellQuote(t.file);
    if (key === 'name') return shellQuote(t.name);
    return shellQuote(grepPattern(t.name));
  });
}

export function defaultSingleTemplate(command: string): string | undefined {
  if (command.includes('playwright test')) return `${command} {file} -g {grep}`;
  if (command.includes('node --test')) return `${command} --test-name-pattern {grep}`;
  return undefined;
}
