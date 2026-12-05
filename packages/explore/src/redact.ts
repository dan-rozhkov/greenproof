const SENSITIVE_KEY = /pass|token|secret|auth|cookie|session|api[-_]?key/i;

/** Глубокая копия: значения чувствительных ключей → `***`, вхождения секретов в строках → `***`. */
export function redact<T>(value: T, secrets: string[]): T {
  const list = secrets.filter((s) => s.length > 0).sort((a, b) => b.length - a.length);
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return list.reduce((s, sec) => s.split(sec).join('***'), v);
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, SENSITIVE_KEY.test(k) ? '***' : walk(x)]));
    }
    return v;
  };
  return walk(value) as T;
}
