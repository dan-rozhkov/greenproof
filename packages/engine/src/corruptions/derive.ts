import type { RequestLogEntry } from '../proxy/proxy.js';
import { areaOf, normalizeUrlPath } from './match.js';
import { DEFAULT_TEMPLATES, type CorruptionRule } from './schema.js';

export { DEFAULT_TEMPLATES };

const tpl = (name: string) => DEFAULT_TEMPLATES.find((t) => t.name === name)!;

/** Ключ хоста записи журнала; без hostKey (старый журнал) порт берётся у основного хоста или 80. */
function entryKey(e: RequestLogEntry, primaryHost: string): string {
  if (e.hostKey) return e.hostKey;
  const host = e.host.toLowerCase();
  if (/:\d+$/.test(host)) return host;
  const [pName, pPort] = [primaryHost.replace(/:\d+$/, ''), primaryHost.match(/:(\d+)$/)?.[1]];
  return `${host}:${host === pName && pPort ? pPort : '80'}`;
}

export function deriveCatalog(log: RequestLogEntry[], opts: { maxPerArea: number; primaryHost?: string }): CorruptionRule[] {
  const seen = new Map<string, { method: string; path: string; host?: string; json: boolean; html: boolean }>();
  for (const e of log) {
    if (e.thirdParty) continue;
    const norm = normalizeUrlPath(e.path);
    const path = '/' + norm.split('/').filter((x) => x !== '').map((x) => (x === ':id' ? '*' : x)).join('/');
    const host = opts.primaryHost === undefined ? undefined : entryKey(e, opts.primaryHost);
    const other = host !== undefined && host !== opts.primaryHost ? host : undefined;
    const key = `${e.method.toUpperCase()} ${other !== undefined ? `${other}${path}` : path}`;
    const ct = (e.contentType ?? '').toLowerCase();
    const cur = seen.get(key) ?? { method: e.method.toUpperCase(), path, ...(other !== undefined ? { host: other } : {}), json: false, html: false };
    cur.json ||= ct.includes('json');
    cur.html ||= ct.includes('text/html');
    seen.set(key, cur);
  }

  const byId = (a: CorruptionRule, b: CorruptionRule) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  // кандидаты по областям и эндпоинтам
  const areas = new Map<string, Map<string, CorruptionRule[]>>();
  let hasApi = false;
  const endpoints = [...seen.entries()].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)).map(([, v]) => v);
  for (const o of endpoints) {
    const area = areaOf(o.path);
    const names: string[] = [];
    if (o.json && (o.host !== undefined || /^\/api(\/|$)/.test(o.path))) {
      if (o.host === undefined) hasApi = true;
      names.push('api-500', 'api-empty', 'api-403', 'api-slow');
    }
    if (o.html && o.method === 'GET' && o.path !== '/' && o.path !== '/login') names.push('redirect-wrong');
    if (names.length === 0) continue;
    const list = names.map((name): CorruptionRule => ({
      id: `${name}:${o.method} ${o.host ?? ''}${o.path}`,
      area,
      match: { method: o.method, path: o.path, ...(o.host !== undefined ? { host: o.host } : {}) },
      action: tpl(name).action,
    }));
    const m = areas.get(area) ?? new Map<string, CorruptionRule[]>();
    m.set(`${o.method} ${o.host ?? ''}${o.path}`, list);
    areas.set(area, m);
  }

  // round-robin по эндпоинтам со сдвигом шаблона, чтобы лимит давал разброс шаблонов
  const kept: CorruptionRule[] = [];
  for (const m of areas.values()) {
    const lists = [...m.values()];
    const picked: CorruptionRule[] = [];
    const maxLen = Math.max(...lists.map((l) => l.length));
    for (let j = 0; j < maxLen && picked.length < opts.maxPerArea; j++) {
      lists.forEach((l, e) => {
        if (picked.length >= opts.maxPerArea || l.length === 0) return;
        const r = l[(j + e) % l.length]!;
        if (!picked.includes(r)) picked.push(r);
      });
    }
    kept.push(...picked);
  }
  kept.sort(byId);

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
