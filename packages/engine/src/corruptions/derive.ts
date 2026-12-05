import type { RequestLogEntry } from '../proxy/proxy.js';
import { areaOf, normalizeUrlPath } from './match.js';
import { DEFAULT_TEMPLATES, type CorruptionRule } from './schema.js';

export { DEFAULT_TEMPLATES };

const tpl = (name: string) => DEFAULT_TEMPLATES.find((t) => t.name === name)!;

export function deriveCatalog(log: RequestLogEntry[], opts: { maxPerArea: number }): CorruptionRule[] {
  const seen = new Map<string, { method: string; path: string; json: boolean; html: boolean }>();
  for (const e of log) {
    const norm = normalizeUrlPath(e.path);
    const path = norm.replace(/:id/g, '*');
    const key = `${e.method.toUpperCase()} ${path}`;
    const ct = (e.contentType ?? '').toLowerCase();
    const cur = seen.get(key) ?? { method: e.method.toUpperCase(), path, json: false, html: false };
    cur.json ||= ct.includes('json');
    cur.html ||= ct.includes('text/html');
    seen.set(key, cur);
  }

  const rules: CorruptionRule[] = [];
  const add = (name: string, method: string, path: string, area: string) =>
    rules.push({ id: `${name}:${method} ${path}`, area, match: { method, path }, action: tpl(name).action });

  let hasApi = false;
  for (const o of seen.values()) {
    const area = areaOf(o.path);
    if (o.json && /^\/api(\/|$)/.test(o.path)) {
      hasApi = true;
      for (const n of ['api-500', 'api-empty', 'api-403', 'api-slow']) add(n, o.method, o.path, area);
    }
    if (o.html && o.method === 'GET' && o.path !== '/' && o.path !== '/login') {
      add('redirect-wrong', o.method, o.path, area);
    }
  }

  rules.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const perArea = new Map<string, number>();
  const kept = rules.filter((r) => {
    const n = perArea.get(r.area!) ?? 0;
    if (n >= opts.maxPerArea) return false;
    perArea.set(r.area!, n + 1);
    return true;
  });

  if (hasApi) {
    kept.push({
      id: 'drop-auth:* /api/**',
      area: '/api',
      match: { method: '*', path: '/api/**' },
      action: tpl('drop-auth').action,
    });
    kept.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }
  return kept;
}
