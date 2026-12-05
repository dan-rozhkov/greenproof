import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Agent } from 'undici';
import { checkStand } from '../src/stand.js';
import type { GreenproofConfig } from '../src/config.js';

let srv: Server;
let url: string;
beforeAll(async () => {
  srv = createServer((req, res) => {
    if (req.url === '/api/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"status":"ok"}'); return; }
    if (req.url === '/big') { res.writeHead(200); res.end('x'.repeat(5000)); return; }
    if (req.url === '/r1') { res.writeHead(302, { location: '/r2' }); res.end(); return; }
    if (req.url === '/r2') { res.writeHead(302, { location: '/r3' }); res.end(); return; }
    if (req.url === '/r3') { res.writeHead(302, { location: '/api/health' }); res.end(); return; }
    if (req.url === '/loop') { res.writeHead(302, { location: '/loop' }); res.end(); return; }
    if (req.url === '/away') { res.writeHead(302, { location: 'http://example.invalid/' }); res.end(); return; }
    if (req.url === '/to-denied') { res.writeHead(302, { location: '/denied-hop' }); res.end(); return; }
    if (req.url === '/denied-hop') { res.writeHead(403, { 'x-greenproof-egress': 'denied' }); res.end('egress запрещён'); return; }
    if (req.url === '/down') { res.writeHead(503); res.end('nope'); return; }
    res.writeHead(404); res.end('Not Found');
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => srv.close(() => r())));

const cfg = (expect_?: GreenproofConfig['app']['expect']): GreenproofConfig =>
  ({ app: { base_url: url, base_url_env: 'BASE_URL', insecure_tls: false, ...(expect_ ? { expect: expect_ } : {}) } }) as GreenproofConfig;

describe('checkStand: редирект, запрещённый egress', () => {
  it('сообщение называет цель редиректа и подсказывает egress_allow', async () => {
    const r = await checkStand(cfg({ path: '/to-denied' }), { baseUrl: url, dispatcher: new Agent() });
    expect(r).toMatchObject({ ok: false, code: 'stand_unavailable' });
    const m = (r as { message: string }).message;
    expect(m).toContain(`редирект на ${url}`);
    expect(m).toContain(`добавьте ${new URL(url).host} в egress_allow`); // host:port, пригодный как запись
    expect(m).toContain('запрещён egress-прокси');
    expect(m).toContain('egress_allow');
  });
});

describe('checkStand: заголовок egress без egress-прокси', () => {
  it('стенд сам прислал x-greenproof-egress — это обычный ответ стенда (mismatch, а не «недоступен»)', async () => {
    const r = await checkStand(cfg({ path: '/denied-hop', status: 200 }), { baseUrl: url });
    expect(r).toMatchObject({ ok: false, code: 'stand_mismatch' });
  });
});

describe('checkStand', () => {
  it('без expect: любой ответ — ок', async () => {
    expect(await checkStand(cfg(), { baseUrl: url })).toEqual({ ok: true });
  });
  it('expect совпал', async () => {
    expect(await checkStand(cfg({ path: '/api/health', status: 200, contains: 'ok' }), { baseUrl: url })).toEqual({ ok: true });
  });
  it('expect без status: любой 2xx', async () => {
    expect(await checkStand(cfg({ path: '/api/health' }), { baseUrl: url })).toEqual({ ok: true });
  });
  it('не тот статус → stand_mismatch', async () => {
    const r = await checkStand(cfg({ path: '/nothing', status: 200 }), { baseUrl: url });
    expect(r).toMatchObject({ ok: false, code: 'stand_mismatch' });
    expect(!r.ok && r.message).toContain('404');
    expect(!r.ok && r.message).toContain('200');
  });
  it('нет подстроки → stand_mismatch, тело не дампится целиком', async () => {
    const r = await checkStand(cfg({ path: '/big', contains: 'needle' }), { baseUrl: url });
    expect(r).toMatchObject({ ok: false, code: 'stand_mismatch' });
    expect(!r.ok && r.message).toContain('needle');
    expect(!r.ok && r.message.length).toBeLessThan(600);
  });
  it('2xx по умолчанию: 503 → mismatch', async () => {
    expect(await checkStand(cfg({ path: '/down' }), { baseUrl: url })).toMatchObject({ ok: false, code: 'stand_mismatch' });
  });
  it('недоступный стенд → stand_unavailable', async () => {
    expect(await checkStand(cfg(), { baseUrl: 'http://127.0.0.1:1' })).toMatchObject({ ok: false, code: 'stand_unavailable' });
  });
  it('следует до 3 редиректов на тот же origin', async () => {
    expect(await checkStand(cfg({ path: '/r1', contains: 'ok' }), { baseUrl: url })).toEqual({ ok: true });
  });
  it('expect.status 3xx: редирект не следуем', async () => {
    expect(await checkStand(cfg({ path: '/r1', status: 302 }), { baseUrl: url })).toEqual({ ok: true });
  });
  it('бесконечный редирект и уход на чужой origin → mismatch', async () => {
    expect(await checkStand(cfg({ path: '/loop' }), { baseUrl: url })).toMatchObject({ ok: false, code: 'stand_mismatch' });
    expect(await checkStand(cfg({ path: '/away' }), { baseUrl: url })).toMatchObject({ ok: false, code: 'stand_mismatch' });
  });
  it('сообщение про статус называет app.expect.status', async () => {
    const r = await checkStand(cfg({ path: '/nothing', status: 200 }), { baseUrl: url });
    expect(!r.ok && r.message).toContain('app.expect.status');
  });
  it('сообщение про contains не содержит тела, но даёт статус, тип и длину', async () => {
    const r = await checkStand(cfg({ path: '/api/health', contains: 'needle' }), { baseUrl: url });
    expect(r).toMatchObject({ ok: false, code: 'stand_mismatch' });
    const m = !r.ok ? r.message : '';
    expect(m).not.toContain('"status":"ok"');
    expect(m).toContain('application/json');
    expect(m).toContain('15');
    expect(m).toContain('needle');
  });
});
