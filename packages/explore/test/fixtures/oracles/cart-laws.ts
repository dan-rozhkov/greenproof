// Оракул корзины для трёх законов: L1 итог, L2 нет дублей, L3 счётчик равен числу позиций на экране.
interface CartItem { sku: string; name: string; price: number }
interface State { skus: string[] }
const ADD: Record<string, string> = { 'Добавить яблоко': 'apple', 'Добавить грушу': 'pear' };
const NAMES: Record<string, string> = { Яблоко: 'apple', Груша: 'pear' };

function lastCart(obs: any): any {
  const hit = [...obs.net].reverse().find((n: any) => n.method === 'GET' && n.path === '/api/cart' && n.json);
  return hit ? hit.json : undefined;
}
function screenValue(aria: string, name: string): string | undefined {
  const m = new RegExp('- status "' + name + '": "?([^"\\n]*)"?').exec(aria);
  return m ? m[1] : undefined;
}

export default {
  initial(obs: any): State {
    const cart = lastCart(obs);
    const skus: string[] = [];
    for (const i of cart ? cart.items : []) if (skus.indexOf(i.sku) < 0) skus.push(i.sku);
    return { skus };
  },
  apply(state: State, step: any, _obs: any): State {
    const skus = state.skus.slice();
    if (step.kind === 'click') {
      const add = ADD[step.name];
      if (add && skus.indexOf(add) < 0) skus.push(add);
      const del = /^Удалить (.+)$/.exec(step.name);
      const target = del ? NAMES[del[1]!] : undefined;
      if (target) {
        const at = skus.indexOf(target);
        if (at >= 0) skus.splice(at, 1);
      }
    }
    return { skus };
  },
  check(state: State, obs: any): any[] {
    const out: any[] = [];
    const cart = lastCart(obs);
    if (cart) {
      // L1: итог = сумма позиций ответа минус скидка (две части одного ответа, не значение с самим собой)
      const sum = cart.items.reduce((s: number, i: CartItem) => s + i.price, 0);
      const want = Math.max(0, sum - cart.discount);
      if (cart.total !== want) {
        out.push({ law: 'L1', expected: 'итог ' + want, actual: 'итог ' + cart.total, facts: [{ kind: 'net', method: 'GET', path: '/api/cart', json: '$.total', expected: want, actual: cart.total }], evidence: ['GET /api/cart'] });
      }
      const shown = screenValue(obs.aria, 'Итог');
      if (shown !== undefined && shown !== String(want)) {
        out.push({ law: 'L1', expected: 'итог на экране ' + want, actual: 'итог на экране ' + shown, facts: [{ kind: 'screen', role: 'status', name: 'Итог', expected: String(want), actual: shown }], evidence: [] });
      }
      // L2: позиций ровно столько, сколько разных товаров добавил пользователь
      if (cart.items.length !== state.skus.length) {
        out.push({ law: 'L2', expected: 'позиций ' + state.skus.length, actual: 'позиций ' + cart.items.length, facts: [{ kind: 'net', method: 'GET', path: '/api/cart', json: '$.items', expected: state.skus, actual: cart.items }], evidence: ['GET /api/cart'] });
      }
      if (cart.count !== cart.items.length) {
        out.push({ law: 'L3', expected: 'count ' + cart.items.length, actual: 'count ' + cart.count, facts: [{ kind: 'net', method: 'GET', path: '/api/cart', json: '$.count', expected: cart.items.length, actual: cart.count }], evidence: ['GET /api/cart'] });
      }
    }
    // L3: счётчик на экране равен числу позиций в списке на экране
    const counter = screenValue(obs.aria, 'Позиций');
    if (counter !== undefined) {
      const listed = obs.aria.split('\n').filter((l: string) => /^\s*- listitem/.test(l)).length;
      if (counter !== String(listed)) {
        out.push({ law: 'L3', expected: 'счётчик ' + listed, actual: 'счётчик ' + counter, facts: [{ kind: 'screen', role: 'status', name: 'Позиций', expected: String(listed), actual: counter }], evidence: [] });
      }
    }
    return out;
  },
};
