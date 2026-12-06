import type { BrowseTrace, BrowseTraceReproAction } from '@sideform/browser-agent/agent';
import { describe, expect, it } from 'vitest';
import { reproToSteps } from '../src/repro.js';

const O = { origin: 'http://app.test', entry: '/start', forbid: [] };

/** Трасса из списка repro-действий: по одному шагу трассы на действие. */
function trace(actions: BrowseTraceReproAction[]): BrowseTrace {
  return { steps: actions.map((a, index) => ({ index, tool: 'browse_act', repro: [a] })) } as unknown as BrowseTrace;
}
const btn = (name: string) => ({ kind: 'role' as const, role: 'button', name });

describe('reproToSteps', () => {
  it('переводит все op в шаги', () => {
    const r = reproToSteps(trace([
      { op: 'goto', url: 'http://app.test/items?x=1' },
      { op: 'click', locator: btn('Добавить') },
      { op: 'fill', locator: { kind: 'label', value: 'Имя' }, text: 'Аня' },
      { op: 'select', locator: { kind: 'css', value: '#s' }, value: 'b' },
      { op: 'press', key: 'Enter', locator: { kind: 'css', value: '#s' } },
      { op: 'press', key: 'Escape' },
      { op: 'back' },
      { op: 'reload' },
      { op: 'forward' },
      { op: 'hover', locator: btn('Х') },
      { op: 'viewport', viewport: { width: 1, height: 2 } },
      { op: 'expect' },
    ]), O);
    expect(r).toEqual({ steps: [
      { kind: 'goto', path: '/start' },
      { kind: 'goto', path: '/items?x=1' },
      { kind: 'click', locator: btn('Добавить') },
      { kind: 'fill', locator: { kind: 'label', value: 'Имя' }, value: 'Аня' },
      { kind: 'select', locator: { kind: 'css', value: '#s' }, value: 'b' },
      { kind: 'press', key: 'Enter', locator: { kind: 'css', value: '#s' } },
      { kind: 'press', key: 'Escape' },
      { kind: 'back' },
      { kind: 'reload' },
    ] });
  });

  it('чужой origin обрывает перед goto', () => {
    const r = reproToSteps(trace([
      { op: 'click', locator: btn('A') },
      { op: 'goto', url: 'http://evil.test/x' },
      { op: 'click', locator: btn('B') },
    ]), O);
    expect(r).toEqual({ steps: [{ kind: 'goto', path: '/start' }, { kind: 'click', locator: btn('A') }], cut: 'foreign-origin' });
  });

  it('Sign out обрывает перед шагом', () => {
    const r = reproToSteps(trace([
      { op: 'click', locator: btn('A') },
      { op: 'click', locator: btn('Sign out') },
      { op: 'click', locator: btn('B') },
    ]), O);
    expect(r).toMatchObject({ steps: [{ kind: 'goto', path: '/start' }, { kind: 'click', locator: btn('A') }] });
    expect('steps' in r && r.steps).toHaveLength(2);
  });

  it('запрет forbid по роли и имени обрывает', () => {
    const r = reproToSteps(trace([
      { op: 'click', locator: btn('A') },
      { op: 'click', locator: btn('Удалить всё') },
    ]), { ...O, forbid: [{ role: 'button', name: 'Удалить всё' }] });
    expect('steps' in r && r.steps).toHaveLength(2);
  });

  it('секрет выбрасывает историю, значение не просачивается', () => {
    const r = reproToSteps(trace([
      { op: 'click', locator: btn('A') },
      { op: 'fill', locator: { kind: 'label', value: 'Пароль' }, secret: true, text: 'hunter2' },
    ]), O);
    expect(r).toEqual({ dropped: 'secret' });
    expect(JSON.stringify(r)).not.toContain('hunter2');
  });

  it('gap обрывает', () => {
    const r = reproToSteps(trace([
      { op: 'click', locator: btn('A') },
      { op: 'gap', gap: 'iframe' },
      { op: 'click', locator: btn('B') },
    ]), O);
    expect(r).toEqual({ steps: [{ kind: 'goto', path: '/start' }, { kind: 'click', locator: btn('A') }], cut: 'gap' });
  });

  it('70 действий превращаются в 60 шагов', () => {
    const acts: BrowseTraceReproAction[] = Array.from({ length: 70 }, (_, i) => ({ op: 'click' as const, locator: btn(`b${i}`) }));
    const r = reproToSteps(trace(acts), O);
    expect('steps' in r && r.steps).toHaveLength(60);
  });

  it('только goto даёт no-actions', () => {
    expect(reproToSteps(trace([{ op: 'goto', url: 'http://app.test/a' }]), O)).toEqual({ dropped: 'no-actions' });
  });

  it('пустая трасса даёт no-actions', () => {
    expect(reproToSteps({ steps: [] } as unknown as BrowseTrace, O)).toEqual({ dropped: 'no-actions' });
  });
});
