// Tautological oracle: the expectation comes from the server reply, so a changed input never changes it.
const fmt = (s: number): string => `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}`;

export default {
  initial(_obs: unknown) {
    return {};
  },
  apply(state: object, _step: unknown, _obs: unknown) {
    return state;
  },
  check(_state: object, obs: { aria: string; net: { method: string; path: string; status: number; json?: any }[] }) {
    const post = obs.net.find((n) => n.method === 'POST' && n.path === '/api/hours' && n.status === 201 && n.json);
    if (!post || typeof post.json.seconds !== 'number') return [];
    const want = fmt(post.json.seconds);
    const shown = [...obs.aria.matchAll(/- cell "(\d+:\d{2})"/g)].map((x) => x[1]!).at(-1);
    if (shown === undefined || shown === want) return [];
    return [{
      law: 'L1',
      expected: `cell ${want}`,
      actual: `cell ${shown}`,
      facts: [{ kind: 'screen', role: 'cell', name: want, expected: want, actual: shown }],
      evidence: ['POST /api/hours'],
    }];
  },
};
