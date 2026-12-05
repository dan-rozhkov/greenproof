// Тавтологичный оракул: «ожидаемый» итог берётся из того же ответа сервера, который проверяется.
export default {
  initial(_obs: unknown) {
    return {};
  },
  apply(state: unknown, _step: unknown, _obs: unknown) {
    return state;
  },
  check(_state: unknown, obs: { aria: string; net: { method: string; path: string; json?: any }[] }) {
    const cart = [...obs.net].reverse().find((n) => n.method === 'GET' && n.path === '/api/cart' && n.json);
    const m = /- status "Итог": "?([^"\n]*)"?/.exec(obs.aria);
    if (!cart || !m) return [];
    const want = String(cart.json.total);
    if (m[1] === want) return [];
    return [{ law: 'L1', expected: want, actual: m[1], facts: [{ kind: 'screen', role: 'status', name: 'Итог', expected: want, actual: m[1] }], evidence: [] }];
  },
};
