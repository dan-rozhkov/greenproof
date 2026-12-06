import type { CorruptionRule } from './schema.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function stripQuery(path: string): string {
  const i = path.search(/[?#]/);
  return i === -1 ? path : path.slice(0, i);
}

function segments(path: string): string[] {
  return stripQuery(path).split('/').filter((s) => s !== '');
}

/** Сегменты из цифр или uuid заменяются на `:id`; query отбрасывается. */
export function normalizeUrlPath(path: string): string {
  const segs = segments(path).map((s) => (/^\d+$/.test(s) || UUID.test(s) ? ':id' : s));
  return '/' + segs.join('/');
}

/** Область = первые два сегмента нормализованного пути (`/api/plan`). */
export function areaOf(path: string): string {
  const segs = normalizeUrlPath(path).split('/').filter((s) => s !== '');
  return '/' + segs.slice(0, 2).join('/');
}

function matchSegs(pat: string[], p: string[]): boolean {
  if (pat.length === 0) return p.length === 0;
  const [head, ...rest] = pat;
  if (head === '**') {
    for (let i = 0; i <= p.length; i++) if (matchSegs(rest, p.slice(i))) return true;
    return false;
  }
  if (p.length === 0) return false;
  const seg = p[0]!;
  const ok =
    head === '*' ||
    (head!.includes('*')
      ? new RegExp('^' + head!.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*') + '$').test(seg)
      : head === seg);
  return ok && matchSegs(rest, p.slice(1));
}

export function matchGlob(pattern: string, path: string): boolean {
  return matchSegs(segments(pattern), segments(path));
}

export function matchRule(rule: Pick<CorruptionRule, 'match'>, req: { method: string; path: string; host?: string }): boolean {
  if (rule.match.host !== undefined && rule.match.host !== req.host) return false;
  const m = rule.match.method;
  if (m !== '*' && m.toUpperCase() !== req.method.toUpperCase()) return false;
  return matchGlob(rule.match.path, req.path);
}
