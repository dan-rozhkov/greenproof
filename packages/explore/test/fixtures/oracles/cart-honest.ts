// Честный оракул корзины: ожидание считается из действий и прошлого состояния, а не из ответа сервера.
interface Item { sku: string; name: string; price: number }
const CATALOG: Record<string, Item> = { 'Добавить яблоко': { sku: 'apple', name: 'Яблоко', price: 100 }, 'Добавить грушу': { sku: 'pear', name: 'Груша', price: 150 } };
const DISCOUNT = 10;

function total(items: Item[]): number {
  const sum = items.reduce((s, i) => s + i.price, 0);
  return Math.max(0, sum - (items.length > 0 ? DISCOUNT : 0));
}

function screenTotal(aria: string): string | undefined {
  const m = /- status "Итог": "?([^"\n]*)"?/.exec(aria);
  return m ? m[1] : undefined;
}

export default {
  initial(_obs: unknown) {
    return { items: [] as Item[] };
  },
  apply(state: { items: Item[] }, step: { kind: string; name?: string }, _obs: unknown) {
    const items = state.items.slice();
    if (step.kind === 'click' && step.name) {
      const add = CATALOG[step.name];
      if (add && !items.some((i) => i.sku === add.sku)) items.push(add);
      const del = /^Удалить (.+)$/.exec(step.name);
      if (del) {
        const at = items.findIndex((i) => i.name === del[1]);
        if (at >= 0) items.splice(at, 1);
      }
    }
    return { items };
  },
  check(state: { items: Item[] }, obs: { aria: string; net: { method: string; path: string; json?: any }[] }) {
    const out: any[] = [];
    const want = total(state.items);
    const cart = [...obs.net].reverse().find((n) => n.method === 'GET' && n.path === '/api/cart' && n.json);
    if (cart && cart.json.total !== want) {
      out.push({
        law: 'L1',
        expected: `итог ${want}`,
        actual: `итог ${cart.json.total}`,
        facts: [{ kind: 'net', method: 'GET', path: '/api/cart', json: '$.total', expected: want, actual: cart.json.total }],
        evidence: ['GET /api/cart'],
      });
    }
    const shown = screenTotal(obs.aria);
    if (shown !== undefined && shown !== String(want)) {
      out.push({
        law: 'L1',
        expected: `итог на экране ${want}`,
        actual: `итог на экране ${shown}`,
        facts: [{ kind: 'screen', role: 'status', name: 'Итог', expected: String(want), actual: shown }],
        evidence: [],
      });
    }
    return out;
  },
};
