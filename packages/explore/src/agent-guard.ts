import type { BrowserBridge } from '@sideform/browser-agent/loop';
import type { ForbidRule } from './config.js';
import { nameForbidden } from './player.js';

/** Элемент снимка страницы, как его отдаёт контроллер агента. */
interface SnapEl {
  role?: string;
  tag?: string;
  label?: string;
  name?: string;
}

/** Неявные роли частых тегов: контроллер пишет `role` только из атрибута, иначе тег. */
const TAG_ROLES: Record<string, string> = {
  a: 'link',
  button: 'button',
  select: 'combobox',
  textarea: 'textbox',
  input: 'textbox',
  option: 'option',
  summary: 'button',
};

/** Действия, которые трогают элемент: их цель проверяется по `forbid` и шаблону выхода. */
const TOUCH = new Set(['click', 'type', 'select', 'press']);
const PERFORM_TOUCH = new Set(['CLICK', 'TYPE_TEXT', 'SELECT', 'PRESS']);

/** Сколько последних снимков помнить: действие ссылается на последний, запас — на гонки. */
const KEEP_SNAPSHOTS = 8;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);

/** Текст ответа агенту при отказе: он видит его как ошибку инструмента. */
export const AGENT_FORBID_MESSAGE =
  'Отказано: этот элемент запрещён правилами стенда (forbid, выход из системы, удаление аккаунта). Выбери другой путь к цели.';

/**
 * Logout by name: "log out"/"logout"/"sign out" as whole words, or the whole name is "Выйти"/"Выход" (optionally "… из …").
 * Narrow on purpose: "Дата выхода" or "Выходные" are ordinary controls.
 */
export const AGENT_LOGOUT_RE = /\blog\s?out\b|\bsign.?out\b|^\s*(выйти|выход)(\s+из(\s.*)?)?\s*$/i;
/** Roles a logout can be triggered from; an unknown role (text or selector target) is checked too. */
const LOGOUT_ROLES = new Set(['link', 'button', 'menuitem']);
/** Actions that can trigger a logout (typing into a field cannot). */
const LOGOUT_ACTIONS = new Set(['click', 'press']);

/**
 * Запрещена ли цель с такими именами. Роль известна — правила `forbid` этой роли (как в проигрывателе); роль неизвестна
 * (цель — текст или селектор) — правило с таким именем любой роли.
 * Logout pattern: only for click/press (or an unknown action) on a link, button, menuitem or an unknown role.
 */
export function agentTargetForbidden(forbid: ForbidRule[], role: string | undefined, names: string[], action?: string): boolean {
  if (names.length === 0) return false;
  const logoutAction = action === undefined || LOGOUT_ACTIONS.has(action.toLowerCase());
  const logoutRole = role === undefined || LOGOUT_ROLES.has(role);
  if (logoutAction && logoutRole && names.some((n) => AGENT_LOGOUT_RE.test(n.trim()))) return true;
  if (role !== undefined) return nameForbidden(forbid, role, names);
  const roles = new Set(['link', ...forbid.flatMap((r) => ('role' in r ? [r.role] : []))]);
  return [...roles].some((r) => nameForbidden(forbid, r, names));
}

/**
 * Обёртка моста браузера агента: click/type/select/press по элементу, чьё имя запрещено `forbid` (`{ role, name }`)
 * или похоже на выход из системы, не исполняется — агент получает `{ error }`. Имя элемента по `index` берётся из
 * последних снимков, которые прошли через мост (`snapshot`, `open`, `act`, `screenshot`); у цели-текста — сам текст.
 */
export function guardBridge(bridge: BrowserBridge, forbid: ForbidRule[]): BrowserBridge {
  const tables = new Map<string, Map<number, SnapEl>>();

  const remember = (r: unknown): unknown => {
    for (const s of [r, isObj(r) ? r.snapshot : undefined]) {
      if (!isObj(s) || typeof s.snapshotId !== 'string' || !Array.isArray(s.elements)) continue;
      const byIndex = new Map<number, SnapEl>();
      s.elements.forEach((el, i) => {
        if (isObj(el)) byIndex.set(typeof el.index === 'number' ? el.index : i, el as SnapEl);
      });
      tables.delete(s.snapshotId);
      tables.set(s.snapshotId, byIndex);
      while (tables.size > KEEP_SNAPSHOTS) tables.delete(tables.keys().next().value!);
    }
    return r;
  };

  /** Цель одного действия: элемент снимка по индексу или текст `target`. */
  const targetForbidden = (index: unknown, snapshotId: unknown, target: unknown, action: string): boolean => {
    if (typeof index === 'number') {
      const el = (typeof snapshotId === 'string' ? tables.get(snapshotId) : [...tables.values()].at(-1))?.get(index);
      if (!el) return false;
      const names = [str(el.label), str(el.name)].filter((n): n is string => n !== undefined);
      const role = str(el.role) ?? (el.tag ? TAG_ROLES[el.tag.toLowerCase()] : undefined);
      return agentTargetForbidden(forbid, role, names, action);
    }
    const t = str(target);
    return t !== undefined && agentTargetForbidden(forbid, undefined, [t], action);
  };

  const actForbidden = (args: Record<string, unknown>): boolean => {
    const entries = Array.isArray(args.actions) ? args.actions.filter(isObj) : [args];
    return entries.some((e) => typeof e.action === 'string' && TOUCH.has(e.action) && targetForbidden(e.index, args.snapshotId ?? e.snapshotId, e.target, e.action));
  };

  const pass = <K extends keyof BrowserBridge>(k: K): BrowserBridge[K] => {
    const fn = bridge[k] as unknown as ((...a: unknown[]) => Promise<unknown>) | undefined;
    return (fn ? async (...a: unknown[]) => remember(await fn.apply(bridge, a)) : undefined) as BrowserBridge[K];
  };

  const guarded: BrowserBridge = {
    ...bridge,
    open: pass('open'),
    read: pass('read'),
    snapshot: pass('snapshot'),
    act: async (args) => (actForbidden(args) ? { error: AGENT_FORBID_MESSAGE } : remember(await bridge.act(args))),
    perform: async (args) =>
      PERFORM_TOUCH.has(args.operation) && targetForbidden(args.index, args.snapshotId, undefined, args.operation)
        ? { error: AGENT_FORBID_MESSAGE }
        : remember(await bridge.perform(args)),
  };
  if (bridge.screenshot) guarded.screenshot = pass('screenshot');
  return guarded;
}
