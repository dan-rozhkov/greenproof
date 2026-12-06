const SENSITIVE_KEY = /pass|token|secret|auth|cookie|session|api[-_]?key/i;

/** Секрет, его URL-кодированная форма и base64. */
function variants(secrets: string[]): string[] {
  const out = new Set<string>();
  for (const s of secrets) {
    if (!s) continue;
    out.add(s);
    out.add(encodeURIComponent(s));
    out.add(Buffer.from(s).toString('base64'));
  }
  return [...out].filter((s) => s.length > 0).sort((a, b) => b.length - a.length);
}

/**
 * Глубокая копия через JSON-круг (Date/Map/URL не теряются молча): значения чувствительных ключей → `***`,
 * вхождения секретов (в значениях и ключах) → `***`.
 */
export function redact<T>(value: T, secrets: string[]): T {
  const list = variants(secrets);
  const mask = (s: string): string => list.reduce((acc, sec) => acc.split(sec).join('***'), s);
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return mask(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [mask(k), SENSITIVE_KEY.test(k) ? '***' : walk(x)]));
    }
    return v;
  };
  const round: unknown = value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  return walk(round) as T;
}

/** Только значения секретов (и их URL-кодировка и base64) → `***`; ключи и структура не меняются. */
export function maskSecretValues<T>(value: T, secrets: string[]): T {
  const list = variants(secrets);
  if (list.length === 0) return value;
  const mask = (s: string): string => list.reduce((acc, sec) => acc.split(sec).join('***'), s);
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return mask(v);
    if (Array.isArray(v)) return v.map(walk);
    // Uint8Array, URL, Date и прочие не-простые объекты не трогаем: пересборка испортила бы их.
    const proto = v !== null && typeof v === 'object' ? Object.getPrototypeOf(v) : undefined;
    if (v !== null && typeof v === 'object' && (proto === Object.prototype || proto === null)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(value) as T;
}
