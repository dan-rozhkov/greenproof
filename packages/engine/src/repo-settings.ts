import { isIP } from 'node:net';

/**
 * Общие правила настроек репозитория: их проверяют и API при сохранении (PUT /v1/repos), и воркер перед прогоном.
 * Одна реализация, чтобы то, что принял API, не отклонялось воркером уже в момент прогона.
 */

/** Переменные, которыми управляет сам greenproof: GREENPROOF_*, HTTP(S)_PROXY, NO_PROXY, ALL_PROXY (без учёта регистра). */
const RESERVED_VARIABLE = /^(greenproof_|(http|https|no|all)_proxy$)/i;

export function isReservedVariableName(name: string): boolean {
  return RESERVED_VARIABLE.test(name);
}

/** Нижний регистр, без точки в конце и без скобок IPv6. */
export function normalizeEgressHost(h: string): string {
  let s = h.trim().toLowerCase();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  return s.replace(/\.+$/, '');
}

export interface EgressRule { host: string; wildcard: boolean; port: number | null }

export function parseEgressRule(raw: string): EgressRule | null {
  let s = raw.trim().toLowerCase();
  if (!s) return null;
  let port: number | null = null;
  const br = /^\[([^\]]+)\](?::(\d+))?$/.exec(s);
  if (br) {
    s = br[1]!;
    if (br[2]) port = Number(br[2]);
  } else if (isIP(s) === 0) {
    const m = /^(.*):(\d+)$/.exec(s);
    if (m) { s = m[1]!; port = Number(m[2]); }
  }
  const wildcard = s.startsWith('*.');
  if (wildcard) s = s.slice(2);
  s = normalizeEgressHost(s);
  return s ? { host: s, wildcard, port } : null;
}

/** Небольшой статический список общих суффиксов (не полный Public Suffix List). */
const SHARED_SUFFIXES = new Set([
  'github.io', 'co.uk', 'com.au', 'herokuapp.com', 'vercel.app', 'pages.dev',
  'netlify.app', 'cloudfront.net', 'amazonaws.com', 'azurewebsites.net', 'appspot.com', 'workers.dev',
]);

const HOST_NAME = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Проверка записи `egress.allow`: без IP, без слишком широких шаблонов, порт 1..65535.
 * Возвращает причину отказа (по-русски) или null, если запись допустима.
 */
export function egressEntryProblem(raw: string): string | null {
  const r = parseEgressRule(raw);
  if (!r) return 'пустая запись';
  if (r.port !== null && !(r.port >= 1 && r.port <= 65535)) return 'порт должен быть в диапазоне 1..65535';
  if (/:(?![0-9]+$)/.test(raw.trim().replace(/^\[.*\]/, '')) && isIP(r.host) === 0) return 'некорректный порт';
  if (isIP(r.host) !== 0) return 'IP-адреса не допускаются, укажите имя хоста';
  const t = raw.trim();
  if (t.includes('*') && !(t.startsWith('*.') && t.indexOf('*', 1) === -1)) return '"*" допустима только один раз в начале как "*.домен"';
  if (!HOST_NAME.test(r.host) || r.host.length > 253) return 'ожидается хост или шаблон *.домен';
  if (r.wildcard && SHARED_SUFFIXES.has(r.host)) return 'шаблон над общим суффиксом (им владеют разные клиенты), укажите конкретный хост';
  if (r.wildcard && r.host.split('.').length < 2) return 'шаблон слишком широкий, нужно минимум два уровня после "*."';
  return null;
}
