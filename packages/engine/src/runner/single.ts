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
  // Хвостовые теги Playwright (`@smoke`) добавляются к заголовку после названия.
  // Остаточное перекрытие (тесты-суффиксы, регистр) снимается в Task 5: читаем результат
  // целевого теста по его id из junit одиночного прогона, а не доверяем счёту совпадений.
  return `(?:^| )${escapeRegex(name).split(' › ').join('(?: › | )')}(?: @\\S+)*$`;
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
  if (/node --test(?![\w-])/.test(command)) return command.replace(/node --test(?![\w-])/, 'node --test --test-name-pattern {grep}');
  return undefined;
}
