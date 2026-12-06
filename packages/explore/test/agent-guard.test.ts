import { describe, expect, it } from 'vitest';
import type { BrowserBridge } from '@sideform/browser-agent/loop';
import { AGENT_FORBID_MESSAGE, agentTargetForbidden, guardBridge } from '../src/agent-guard.js';
import type { ForbidRule } from '../src/config.js';

const snap = {
  snapshotId: 's1',
  elements: [
    { index: 0, tag: 'button', label: 'Сохранить' },
    { index: 1, tag: 'button', label: 'Архивировать всё' },
    { index: 2, tag: 'a', label: 'Выйти' },
    { index: 3, tag: 'button', label: 'Sign out' },
    { index: 4, role: 'link', label: 'Архивировать всё' },
    { index: 5, tag: 'input', label: 'Название' },
    { index: 6, tag: 'input', label: 'Дата выхода' },
    { index: 7, tag: 'button', label: 'Выходные' },
    { index: 8, role: 'menuitem', label: 'Выйти из системы' },
  ],
};

function fake(): { bridge: BrowserBridge; acts: unknown[]; performs: unknown[] } {
  const acts: unknown[] = [];
  const performs: unknown[] = [];
  const bridge: BrowserBridge = {
    open: async () => ({ url: 'http://app/', snapshot: snap }),
    read: async () => ({ text: '' }),
    snapshot: async () => snap,
    act: async (a) => {
      acts.push(a);
      return { ok: true };
    },
    perform: async (a) => {
      performs.push(a);
      return { ok: true };
    },
  };
  return { bridge, acts, performs };
}

const forbid: ForbidRule[] = [{ role: 'button', name: '/архивировать/i' }, { path: '/api/danger' }];

describe('guardBridge', () => {
  it('нажатие по индексу на кнопку, запрещённую forbid, не исполняется: агент получает ошибку', async () => {
    const f = fake();
    const g = guardBridge(f.bridge, forbid);
    await g.snapshot();
    expect(await g.act({ action: 'click', index: 1, snapshotId: 's1' })).toEqual({ error: AGENT_FORBID_MESSAGE });
    expect(f.acts).toEqual([]);
  });

  it('разрешённое действие доходит до браузера', async () => {
    const f = fake();
    const g = guardBridge(f.bridge, forbid);
    await g.snapshot();
    expect(await g.act({ action: 'click', index: 0, snapshotId: 's1' })).toEqual({ ok: true });
    expect(await g.act({ action: 'type', index: 5, snapshotId: 's1', text: 'gp-1' })).toEqual({ ok: true });
    expect(f.acts).toHaveLength(2);
  });

  it('правило forbid своей роли: ссылка с тем же именем не запрещена правилом для кнопки', async () => {
    const f = fake();
    const g = guardBridge(f.bridge, forbid);
    await g.snapshot();
    expect(await g.act({ action: 'click', index: 4, snapshotId: 's1' })).toEqual({ ok: true });
  });

  it('выход из системы запрещён для ссылки и для кнопки', async () => {
    const f = fake();
    const g = guardBridge(f.bridge, []);
    await g.open({ url: 'http://app/' });
    expect(await g.act({ action: 'click', index: 2, snapshotId: 's1' })).toEqual({ error: AGENT_FORBID_MESSAGE });
    expect(await g.act({ action: 'click', index: 3, snapshotId: 's1' })).toEqual({ error: AGENT_FORBID_MESSAGE });
    expect(f.acts).toEqual([]);
  });

  it('цель-текст проверяется по имени, пакет actions — по каждому шагу', async () => {
    const f = fake();
    const g = guardBridge(f.bridge, forbid);
    expect(await g.act({ action: 'click', target: 'Архивировать всё' })).toEqual({ error: AGENT_FORBID_MESSAGE });
    await g.snapshot();
    expect(await g.act({ snapshotId: 's1', actions: [{ action: 'type', index: 5, text: 'x' }, { action: 'click', index: 1 }] })).toEqual({ error: AGENT_FORBID_MESSAGE });
    expect(f.acts).toEqual([]);
  });

  it('прокрутка и ожидание не проверяются; perform по запрещённому индексу отклоняется', async () => {
    const f = fake();
    const g = guardBridge(f.bridge, forbid);
    await g.snapshot();
    expect(await g.act({ action: 'scroll', index: 1, snapshotId: 's1' })).toEqual({ ok: true });
    expect(await g.perform({ snapshotId: 's1', index: 1, operation: 'CLICK' })).toEqual({ error: AGENT_FORBID_MESSAGE });
    expect(await g.perform({ snapshotId: 's1', index: 0, operation: 'CLICK' })).toEqual({ ok: true });
    expect(f.performs).toHaveLength(1);
  });
});

describe('logout pattern', () => {
  it('typing into "Дата выхода" and clicking "Выходные" pass; clicking "Выйти" and "Выйти из системы" is refused', async () => {
    const f = fake();
    const g = guardBridge(f.bridge, []);
    await g.snapshot();
    expect(await g.act({ action: 'type', index: 6, snapshotId: 's1', text: '2026-12-31' })).toEqual({ ok: true });
    expect(await g.perform({ snapshotId: 's1', index: 6, operation: 'TYPE_TEXT' })).toEqual({ ok: true });
    expect(await g.act({ action: 'click', index: 7, snapshotId: 's1' })).toEqual({ ok: true });
    expect(await g.act({ action: 'click', index: 2, snapshotId: 's1' })).toEqual({ error: AGENT_FORBID_MESSAGE });
    expect(await g.act({ action: 'click', index: 8, snapshotId: 's1' })).toEqual({ error: AGENT_FORBID_MESSAGE });
    expect(await g.act({ action: 'click', target: 'Выйти' })).toEqual({ error: AGENT_FORBID_MESSAGE });
    expect(f.acts).toHaveLength(2);
  });

  it('applies to click/press on link, button, menuitem or an unknown role only', () => {
    expect(agentTargetForbidden([], 'button', ['Log out'], 'click')).toBe(true);
    expect(agentTargetForbidden([], 'link', ['Sign-out'], 'PRESS')).toBe(true);
    expect(agentTargetForbidden([], undefined, ['  Выход  '], 'click')).toBe(true);
    expect(agentTargetForbidden([], 'textbox', ['Выйти'], 'click')).toBe(false);
    expect(agentTargetForbidden([], 'button', ['Выйти'], 'type')).toBe(false);
    expect(agentTargetForbidden([], 'button', ['Выходные дни'], 'click')).toBe(false);
    expect(agentTargetForbidden([], 'button', ['Blogout archive'], 'click')).toBe(false);
  });
});

describe('agentTargetForbidden', () => {
  it('встроенный запрет удаления аккаунта и шаблон выхода — для любой роли', () => {
    expect(agentTargetForbidden([], 'button', ['Удалить аккаунт'])).toBe(true);
    expect(agentTargetForbidden([], 'menuitem', ['Logout'])).toBe(true);
    expect(agentTargetForbidden([], undefined, ['Сохранить'])).toBe(false);
  });
});
