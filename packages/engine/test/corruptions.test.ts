import { describe, expect, it } from 'vitest';
import { matchRule, normalizeUrlPath, areaOf } from '../src/corruptions/match.js';
import { applyAction, type ResponseLike } from '../src/corruptions/apply.js';
import { deriveCatalog } from '../src/corruptions/derive.js';
import { DEFAULT_TEMPLATES, CATALOG_VERSION, corruptionRuleSchema } from '../src/corruptions/schema.js';
import type { RequestLogEntry } from '../src/proxy/proxy.js';

const rule = (method: string, path: string) => ({ match: { method, path } });
const res = (body: string, headers: Record<string, string> = {}): ResponseLike => ({
  status: 200,
  headers: { 'content-type': 'application/json', ...headers },
  body: Buffer.from(body),
});

describe('matchRule', () => {
  it('** matches nested paths', () => {
    expect(matchRule(rule('GET', '/api/**'), { method: 'GET', path: '/api/plan/1' })).toBe(true);
    expect(matchRule(rule('GET', '/api/**'), { method: 'GET', path: '/other' })).toBe(false);
  });
  it('* does not cross /', () => {
    expect(matchRule(rule('GET', '/api/*'), { method: 'GET', path: '/api/plan' })).toBe(true);
    expect(matchRule(rule('GET', '/api/*'), { method: 'GET', path: '/api/plan/1' })).toBe(false);
  });
  it('ignores query', () => {
    expect(matchRule(rule('GET', '/api/plan'), { method: 'GET', path: '/api/plan?x=1' })).toBe(true);
  });
  it('method * matches any, otherwise exact', () => {
    expect(matchRule(rule('*', '/a'), { method: 'DELETE', path: '/a' })).toBe(true);
    expect(matchRule(rule('GET', '/a'), { method: 'POST', path: '/a' })).toBe(false);
  });
});

describe('normalize / area', () => {
  it('replaces digits and uuid with :id', () => {
    expect(normalizeUrlPath('/api/users/42/x?y=1')).toBe('/api/users/:id/x');
    expect(normalizeUrlPath('/api/o/123e4567-e89b-12d3-a456-426614174000')).toBe('/api/o/:id');
    expect(areaOf('/api/plan/1')).toBe('/api/plan');
    expect(areaOf('/dashboard')).toBe('/dashboard');
  });
});

describe('applyAction', () => {
  it('fail', () => {
    const r = applyAction({ fail: 503 }, res('{}')) as ResponseLike;
    expect(r.status).toBe(503);
    expect(r.body.length).toBeGreaterThan(0);
  });
  it('body json / text', () => {
    const j = applyAction({ body: '{}' }, res('{"a":1}', {})) as ResponseLike;
    expect(j.status).toBe(200);
    expect(j.headers['content-type']).toBe('application/json');
    const t = applyAction({ body: 'oops' }, res('{}')) as ResponseLike;
    expect(String(t.headers['content-type'])).toContain('text/plain');
  });
  it('json_path sets nested and array values, fixes length', () => {
    const r = applyAction({ json_path: '$.a.b', value: 9 }, res('{"a":{"b":1}}')) as ResponseLike;
    expect(JSON.parse(r.body.toString())).toEqual({ a: { b: 9 } });
    expect(r.headers['content-length']).toBe(String(r.body.length));
    const r2 = applyAction({ json_path: '$.a[0].b', value: 'x' }, res('{"a":[{"b":1}]}')) as ResponseLike;
    expect(JSON.parse(r2.body.toString())).toEqual({ a: [{ b: 'x' }] });
  });
  it('json_path on non-JSON, missing path, unsupported syntax -> not_applicable', () => {
    expect(applyAction({ json_path: '$.a', value: 1 }, res('<html></html>'))).toBe('not_applicable');
    expect(applyAction({ json_path: '$.a.b', value: 1 }, res('{"x":1}'))).toBe('not_applicable');
    expect(applyAction({ json_path: '$..a', value: 1 }, res('{"a":1}'))).toBe('not_applicable');
  });
  it('json_path with the same value as present -> not_applicable', () => {
    expect(applyAction({ json_path: '$.a', value: 1 }, res('{"a":1}'))).toBe('not_applicable');
    expect(applyAction({ json_path: '$.a', value: { x: [1] } }, res('{"a":{"x":[1]}}'))).toBe('not_applicable');
    expect(applyAction({ json_path: '$.a', value: null }, res('{"a":1}'))).not.toBe('not_applicable');
  });
  it('json_path does not create keys or sparse array entries', () => {
    expect(applyAction({ json_path: '$.a.c', value: 1 }, res('{"a":{"b":1}}'))).toBe('not_applicable');
    expect(applyAction({ json_path: '$.a[3]', value: 1 }, res('{"a":[1]}'))).toBe('not_applicable');
  });
  it('delay_ms and strip_header leave response unchanged', () => {
    const base = res('{"a":1}');
    expect(applyAction({ delay_ms: 10 }, base)).toEqual(base);
    expect(applyAction({ strip_header: 'authorization' }, base)).toEqual(base);
  });
  it('redirect', () => {
    const r = applyAction({ redirect: '/login' }, res('{}')) as ResponseLike;
    expect(r.status).toBe(302);
    expect(r.headers.location).toBe('/login');
  });
});

describe('deriveCatalog', () => {
  const e = (method: string, path: string, contentType: string, status = 200): RequestLogEntry => ({
    method, host: 'h', path, status, contentType,
  });
  const log = [
    e('GET', '/api/plan', 'application/json'),
    e('GET', '/api/plan', 'application/json'),
    e('GET', '/api/users/1', 'application/json'),
    e('GET', '/api/users/2', 'application/json'),
    e('GET', '/dashboard', 'text/html; charset=utf-8'),
    e('GET', '/login', 'text/html'),
    e('GET', '/', 'text/html'),
  ];
  it('is deterministic, sorted, with one drop-auth', () => {
    const a = deriveCatalog(log, { maxPerArea: 8 });
    const b = deriveCatalog([...log].reverse(), { maxPerArea: 8 });
    expect(a).toEqual(b);
    const ids = a.map((r) => r.id);
    expect(ids).toEqual([...ids].sort());
    expect(ids).toContain('api-500:GET /api/plan');
    expect(ids).toContain('api-empty:GET /api/users/*');
    expect(ids).toContain('redirect-wrong:GET /dashboard');
    expect(ids.filter((i) => i.startsWith('drop-auth'))).toEqual(['drop-auth:* /api/**']);
    expect(ids.some((i) => i.includes('GET /login') || i.endsWith('GET /'))).toBe(false);
    expect(a.find((r) => r.id === 'api-slow:GET /api/plan')!.action).toEqual({ delay_ms: 30000 });
  });
  it('respects maxPerArea', () => {
    const a = deriveCatalog(log, { maxPerArea: 2 });
    const perArea = new Map<string, number>();
    for (const r of a) if (!r.id.startsWith('drop-auth')) perArea.set(r.area!, (perArea.get(r.area!) ?? 0) + 1);
    for (const n of perArea.values()) expect(n).toBeLessThanOrEqual(2);
    expect(perArea.get('/api/plan')).toBe(2);
  });
  it('keeps a spread of templates under the cap', () => {
    const l = [e('GET', '/api/a/x', 'application/json'), e('GET', '/api/a/y', 'application/json'), e('GET', '/api/a/z', 'application/json')];
    const kept = deriveCatalog(l, { maxPerArea: 3 }).filter((r) => !r.id.startsWith('drop-auth'));
    expect(new Set(kept.map((r) => r.id.split(':')[0])).size).toBe(3);
  });
  it('skips third-party entries', () => {
    const l = [{ ...e('GET', '/api/p', 'application/json'), thirdParty: true }];
    expect(deriveCatalog(l, { maxPerArea: 8 })).toEqual([]);
  });
  it('exports templates and version', () => {
    expect(DEFAULT_TEMPLATES.length).toBe(6);
    expect(CATALOG_VERSION).toBe('2026-12-05.1');
  });
});

describe('host в правилах', () => {
  it('matchRule: правило с host совпадает только с равным host', () => {
    const r = { match: { method: 'GET', path: '/plan', host: 'localhost:8080' } };
    expect(matchRule(r, { method: 'GET', path: '/plan', host: 'localhost:8080' })).toBe(true);
    expect(matchRule(r, { method: 'GET', path: '/plan', host: 'localhost:3000' })).toBe(false);
    expect(matchRule(r, { method: 'GET', path: '/plan' })).toBe(false);
  });
  it('matchRule: без host совпадает с любым хостом (старый каталог)', () => {
    const r = rule('GET', '/plan');
    expect(matchRule(r, { method: 'GET', path: '/plan', host: 'localhost:8080' })).toBe(true);
    expect(matchRule(r, { method: 'GET', path: '/plan' })).toBe(true);
  });
  it('deriveCatalog: непервичный хост получает match.host, id с хостом, любой JSON считается API', () => {
    const log: RequestLogEntry[] = [
      { method: 'GET', host: 'localhost:8080', path: '/plan', status: 200, contentType: 'application/json' },
      { method: 'GET', host: 'localhost:3000', path: '/api/plan', status: 200, contentType: 'application/json' },
    ];
    const cat = deriveCatalog(log, { maxPerArea: 8, primaryHost: 'localhost:3000' });
    const r = cat.find((x) => x.id === 'api-500:GET localhost:8080/plan');
    expect(r?.match).toEqual({ method: 'GET', path: '/plan', host: 'localhost:8080' });
    const p = cat.find((x) => x.id === 'api-500:GET /api/plan');
    expect(p?.match).toEqual({ method: 'GET', path: '/api/plan' });
  });
  it('схема правила принимает match.host', () => {
    expect(corruptionRuleSchema.parse({ id: 'a', match: { method: 'GET', path: '/x', host: 'h:1' }, action: { fail: 500 } }).match.host).toBe('h:1');
    expect(corruptionRuleSchema.parse({ id: 'a', match: { method: 'GET', path: '/x' }, action: { fail: 500 } }).match).toEqual({ method: 'GET', path: '/x' });
  });
});
