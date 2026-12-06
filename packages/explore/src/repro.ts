import type { BrowseTrace, BrowseTraceReproAction, ReproLocator } from '@sideform/browser-agent/agent';
import type { ForbidRule } from './config.js';
import type { Locator, Step } from './observe.js';
import { nameForbidden } from './player.js';

export const MAX_REPRO_STEPS = 60;
const SIGN_OUT_RE = /выйти|выход|logout|log out|sign out/i;

export interface ReproOptions { origin: string; entry: string; forbid: ForbidRule[] }
export type ReproResult = { steps: Step[]; cut?: string } | { dropped: string };

/** Текст локатора для проверки запретов: имя у роли, иначе значение. */
function locatorText(l: ReproLocator): { role: string; names: string[] } {
  if (l.kind === 'role') return { role: l.role, names: l.name === undefined ? [] : [l.name] };
  return { role: '', names: [l.value] };
}

function locatorBlocked(l: Locator | undefined, forbid: ForbidRule[]): boolean {
  if (!l) return false;
  const { role, names } = locatorText(l);
  return names.some((n) => SIGN_OUT_RE.test(n)) || nameForbidden(forbid, role, names);
}

/** Перевод одного действия: шаг, пропуск (null) или обрыв (строка с причиной). */
function convert(a: BrowseTraceReproAction, o: ReproOptions): Step | null | { cut: string } {
  switch (a.op) {
    case 'goto': {
      if (!a.url) return null;
      let u: URL;
      try { u = new URL(a.url); } catch { return { cut: 'foreign-origin' }; }
      if (u.origin !== o.origin) return { cut: 'foreign-origin' };
      return { kind: 'goto', path: u.pathname + u.search };
    }
    case 'gap': return { cut: 'gap' };
    case 'back': return { kind: 'back' };
    case 'reload': return { kind: 'reload' };
    case 'click':
      if (!a.locator) return null;
      return locatorBlocked(a.locator, o.forbid) ? { cut: 'forbidden' } : { kind: 'click', locator: a.locator };
    case 'fill':
      if (!a.locator || a.text === undefined) return null;
      return locatorBlocked(a.locator, o.forbid) ? { cut: 'forbidden' } : { kind: 'fill', locator: a.locator, value: a.text };
    case 'select':
      if (!a.locator || a.value === undefined) return null;
      return locatorBlocked(a.locator, o.forbid) ? { cut: 'forbidden' } : { kind: 'select', locator: a.locator, value: a.value };
    case 'press':
      if (!a.key) return null;
      if (locatorBlocked(a.locator, o.forbid)) return { cut: 'forbidden' };
      return a.locator ? { kind: 'press', key: a.key, locator: a.locator } : { kind: 'press', key: a.key };
    default: return null; // forward, hover, viewport, expect
  }
}

export function reproToSteps(trace: BrowseTrace, o: ReproOptions): ReproResult {
  const actions = trace.steps.flatMap((s) => s.repro ?? []);
  // Секрет в любом месте выбрасывает всю историю: значения в результате быть не должно.
  if (actions.some((a) => a.secret)) return { dropped: 'secret' };
  const steps: Step[] = [{ kind: 'goto', path: o.entry }];
  let cut: string | undefined;
  for (const a of actions) {
    if (steps.length >= MAX_REPRO_STEPS) break;
    const r = convert(a, o);
    if (r === null) continue;
    if ('cut' in r) {
      // Обрыв по запрету своей причины не имеет: причина — только foreign-origin и gap.
      if (r.cut !== 'forbidden') cut = r.cut;
      break;
    }
    // Первый goto на точку входа не повторяем.
    if (r.kind === 'goto' && steps.length === 1 && r.path === o.entry) continue;
    steps.push(r);
  }
  if (!steps.some((s) => s.kind === 'click' || s.kind === 'fill' || s.kind === 'select')) return { dropped: 'no-actions' };
  return cut ? { steps, cut } : { steps };
}
