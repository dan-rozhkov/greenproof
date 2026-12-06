import { describe, expect, it } from 'vitest';
import type { Screen } from '../src/agent.js';
import { baselineStories, parseControls } from '../src/baseline.js';
import type { Step } from '../src/observe.js';
import type { WalkResult } from '../src/walk.js';

const aria = `- heading "Корзина"
- button "Добавить Яблоко"
- button "Добавить Грушу"
- button "Выйти"
- button "Оплатить заказ"
- link "О нас":
  - /url: https://other.example/about
- link "Каталог":
  - /url: /catalog
- status "Итог": "0"`;
const walk: WalkResult = { pages: [{ path: '/cart', aria }], responses: [] };
const goto: Step = { kind: 'goto', path: '/cart' };
const btn = (name: string): Step => ({ kind: 'click', role: 'button', name });
const wait: Step = { kind: 'wait', ms: 300 };

describe('parseControls', () => {
  it('кнопки и ссылки по порядку, href из /url, экранирование кавычек', () => {
    expect(parseControls('- button "Say \\"hi\\""\n- link "Каталог":\n  - /url: /catalog\n- link "Без адреса"')).toEqual([
      { role: 'button', name: 'Say "hi"' },
      { role: 'link', name: 'Каталог', href: '/catalog' },
      { role: 'link', name: 'Без адреса' },
    ]);
  });
});

describe('baselineStories', () => {
  it('для каждой безопасной кнопки: нажатие, двойное, reload, ссылка и back; опасные и внешние ссылки пропущены', () => {
    const s = baselineStories(walk, '/cart', undefined, [], 100).map((x) => x.steps);
    const link: Step = { kind: 'click', role: 'link', name: 'Каталог' };
    expect(s).toEqual([
      [goto, btn('Добавить Яблоко'), wait],
      [goto, btn('Добавить Яблоко'), btn('Добавить Яблоко'), wait],
      [goto, btn('Добавить Яблоко'), wait, { kind: 'reload' }, wait],
      [goto, btn('Добавить Яблоко'), wait, link, wait, { kind: 'back' }, wait],
      [goto, btn('Добавить Грушу'), wait],
      [goto, btn('Добавить Грушу'), btn('Добавить Грушу'), wait],
      [goto, btn('Добавить Грушу'), wait, { kind: 'reload' }, wait],
      [goto, btn('Добавить Грушу'), wait, link, wait, { kind: 'back' }, wait],
    ]);
  });

  it('детерминирован и обрезается по limit', () => {
    const a = baselineStories(walk, '/cart', undefined, [], 3);
    expect(a).toHaveLength(3);
    expect(baselineStories(walk, '/cart', undefined, [], 3)).toEqual(a);
    expect(baselineStories(walk, '/cart', undefined, [], 0)).toEqual([]);
  });

  it('forbid из конфига исключает кнопку и ссылку', () => {
    const s = baselineStories(walk, '/cart', undefined, [{ role: 'button', name: 'Добавить Грушу' }, { path: '/catalog' }], 100);
    const text = JSON.stringify(s);
    expect(text).not.toContain('Груш');
    expect(text).not.toContain('Каталог');
    expect(s).toHaveLength(3);
  });

  it('«Удалить Яблоко» (позиция) не опасна, «Удалить аккаунт» опасна', () => {
    const w: WalkResult = { pages: [{ path: '/cart', aria: '- button "Удалить Яблоко"\n- button "Удалить аккаунт"\n- button "Checkout"' }], responses: [] };
    const s = baselineStories(w, '/cart', undefined, [], 100);
    expect(JSON.stringify(s)).toContain('Удалить Яблоко');
    expect(JSON.stringify(s)).not.toMatch(/аккаунт|Checkout/);
  });

  it('раунд 2: только кнопки экранов, которых нет на странице входа, после шагов экрана', () => {
    const screens: Screen[] = [{ path: '/cart', aria: '- button "Добавить Яблоко"\n- button "Удалить Яблоко"\n- button "Выйти"', steps: [goto, btn('Добавить Яблоко')] }];
    const s = baselineStories(walk, '/cart', screens, [], 100).map((x) => x.steps);
    expect(s).toEqual([
      [goto, btn('Добавить Яблоко'), btn('Удалить Яблоко'), wait],
      [goto, btn('Добавить Яблоко'), btn('Удалить Яблоко'), btn('Удалить Яблоко'), wait],
    ]);
    expect(baselineStories(walk, '/cart', screens, [], 1)).toHaveLength(1);
  });

  it('опасные имена: покупка, заказ, отправка и очистка не нажимаются; Display и Replay безопасны', () => {
    const names = ['Buy now', 'Purchase', 'Place order', 'Order now', 'Оформить', 'Подтвердить заказ', 'Очистить корзину', 'Отправить', 'Send', 'Submit', 'Pay', 'Display', 'Replay'];
    const w: WalkResult = { pages: [{ path: '/cart', aria: names.map((n) => `- button "${n}"`).join('\n') }], responses: [] };
    const text = JSON.stringify(baselineStories(w, '/cart', undefined, [], 100));
    for (const n of names.slice(0, 11)) expect(text).not.toContain(`"${n}"`);
    expect(text).toContain('"Display"');
    expect(text).toContain('"Replay"');
  });

  it('отключённая кнопка ([disabled]) не даёт базовых историй', () => {
    const w: WalkResult = { pages: [{ path: '/cart', aria: '- button "Закрыто" [disabled]\n- button "Открыто"' }], responses: [] };
    const text = JSON.stringify(baselineStories(w, '/cart', undefined, [], 100));
    expect(text).not.toContain('Закрыто');
    expect(text).toContain('Открыто');
    expect(parseControls('- button "X" [disabled]\n- button "Y"')).toEqual([{ role: 'button', name: 'Y' }]);
  });
});
