// Оракул с моделью «корзина пуста в начале»: на обходе стенда, где уже лежит позиция, видит расхождение L3.
export default {
  initial(_obs: any) {
    return { count: 0 };
  },
  apply(state: any, _step: any, _obs: any) {
    return state;
  },
  check(state: any, obs: any): any[] {
    const hit = [...obs.net].reverse().find((n: any) => n.method === 'GET' && n.path === '/api/cart' && n.json);
    if (!hit || hit.json.count === state.count) return [];
    return [{ law: 'L3', expected: 'count ' + state.count, actual: 'count ' + hit.json.count, facts: [{ kind: 'net', method: 'GET', path: '/api/cart', json: '$.count', expected: state.count, actual: hit.json.count }], evidence: ['GET /api/cart'] }];
  },
};
