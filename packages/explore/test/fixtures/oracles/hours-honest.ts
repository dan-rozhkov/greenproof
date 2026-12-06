// Honest oracle for the hours page: the expected duration is computed from the typed input, not from the server reply.
// Rule: decimal hours -> round(d * 60) minutes; "h:mm" as is; integer n -> n:00.
function minutes(raw: string): number | undefined {
  const v = raw.trim();
  const hm = /^(\d+):(\d{2})$/.exec(v);
  if (hm) return Number(hm[1]) * 60 + Number(hm[2]);
  if (/^\d+$/.test(v)) return Number(v) * 60;
  if (/^\d+[.,]\d+$/.test(v)) return Math.round(Number(v.replace(',', '.')) * 60);
  return undefined;
}

const fmt = (m: number): string => `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`;

export default {
  initial(_obs: unknown) {
    return { hours: '' };
  },
  apply(state: { hours: string }, step: { kind: string; value?: string; locator?: { kind: string; value?: string } }, _obs: unknown) {
    if (step.kind === 'fill' && step.locator?.value === 'Hours') return { hours: step.value ?? '' };
    return state;
  },
  check(state: { hours: string }, obs: { aria: string; net: { method: string; path: string; status: number }[] }) {
    const saved = obs.net.some((n) => n.method === 'POST' && n.path === '/api/hours' && n.status === 201);
    const m = minutes(state.hours);
    if (!saved || m === undefined) return [];
    const want = fmt(m);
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
