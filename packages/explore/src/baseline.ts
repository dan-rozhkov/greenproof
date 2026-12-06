import type { ExploreConfig } from './config.js';
import type { Step } from './observe.js';
import type { Screen } from './agent.js';
import { nameForbidden, pathForbidden, type Story } from './player.js';
import type { WalkResult } from './walk.js';

/** Опасные по имени элементы: базовые истории их не нажимают (общий «Удалить …» для позиций сюда не входит). */
const DANGEROUS_RE = /выйти|выход|logout|log out|sign out|удалить аккаунт|delete account|оплат|(?<![a-z])pay|купить|checkout|заказать|buy|purchase|place order|order now|оформить|подтвердить заказ|очистить корзину|отправить|send|submit/i;

export interface AriaControl { role: 'button' | 'link'; name: string; href?: string }

const LINE_RE = /^(\s*)-\s+(button|link)\s+"((?:[^"\\]|\\.)*)"/;

/** Кнопки и ссылки из aria-снимка Playwright по порядку; у ссылки `href` из дочерней строки `- /url: …`, если она есть. */
export function parseControls(aria: string): AriaControl[] {
  const lines = aria.split('\n');
  const out: AriaControl[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = LINE_RE.exec(lines[i]!);
    if (!m || /\[disabled\]/.test(lines[i]!)) continue;
    const role = m[2] as 'button' | 'link';
    const name = m[3]!.replace(/\\(.)/g, '$1');
    const c: AriaControl = { role, name };
    if (role === 'link') {
      const indent = m[1]!.length;
      for (let j = i + 1; j < lines.length; j++) {
        const l = lines[j]!;
        if (l.trim() === '') continue;
        if (l.length - l.trimStart().length <= indent) break;
        const u = /^\s*-\s+\/url:\s*(.+?)\s*$/.exec(l);
        if (u) {
          c.href = u[1]!.replace(/^"(.*)"$/, '$1');
          break;
        }
      }
    }
    out.push(c);
  }
  return out;
}

type Draft = Omit<Story, 'id' | 'laws'>;

const click = (name: string): Step => ({ kind: 'click', role: 'button', name });
const wait: Step = { kind: 'wait', ms: 300 };

/** Ссылка ведёт внутри приложения: относительный путь (не `//`, не `#`) или адрес не известен. */
const internalHref = (href: string | undefined): boolean => href === undefined || (/^\/(?!\/)/.test(href));

/**
 * Базовые истории без модели: типовые приёмы поиска багов над кнопками экрана.
 * Без `screens` — кнопки страницы входа: нажатие, двойное нажатие, нажатие и reload, нажатие, переход по первой внутренней ссылке и back.
 * С `screens` (раунд 2) — только кнопки экранов, которых нет на странице входа: нажатие и двойное нажатие после шагов экрана.
 * Опасные имена и всё, что запрещает `forbid`, отброшено; порядок детерминирован, не больше `limit`.
 */
export function baselineStories(walk: WalkResult, entry: string, screens: Screen[] | undefined, forbid: ExploreConfig['forbid'], limit: number): Draft[] {
  const entryPage = walk.pages.find((p) => p.path === entry) ?? walk.pages[0];
  const entryControls = entryPage ? parseControls(entryPage.aria) : [];
  const allowed = (role: string, name: string): boolean => !DANGEROUS_RE.test(name) && !nameForbidden(forbid, role, [name]);
  const out: Draft[] = [];
  const seen = new Set<string>();
  const push = (steps: Step[]): void => {
    const key = JSON.stringify(steps);
    if (out.length >= limit || seen.has(key)) return;
    seen.add(key);
    out.push({ steps });
  };

  if (!screens) {
    const goto: Step = { kind: 'goto', path: entry };
    const link = entryControls.find((c) => c.role === 'link' && internalHref(c.href) && allowed('link', c.name) && !(c.href !== undefined && pathForbidden(forbid, 'GET', c.href.split(/[?#]/)[0]!)));
    for (const b of entryControls.filter((c) => c.role === 'button' && allowed('button', c.name))) {
      push([goto, click(b.name), wait]);
      push([goto, click(b.name), click(b.name), wait]);
      push([goto, click(b.name), wait, { kind: 'reload' }, wait]);
      if (link) push([goto, click(b.name), wait, { kind: 'click', role: 'link', name: link.name }, wait, { kind: 'back' }, wait]);
    }
    return out;
  }

  const onEntry = new Set(entryControls.filter((c) => c.role === 'button').map((c) => c.name));
  for (const sc of screens) {
    for (const b of parseControls(sc.aria).filter((c) => c.role === 'button' && !onEntry.has(c.name) && allowed('button', c.name))) {
      push([...sc.steps, click(b.name), wait]);
      push([...sc.steps, click(b.name), click(b.name), wait]);
    }
  }
  return out;
}
