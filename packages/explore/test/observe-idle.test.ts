import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser } from 'playwright';
import { attachCollector } from '../src/observe.js';

// Страница держит открытым поток событий (как уведомления Forgejo) и делает медленный JSON-запрос.
const PAGE = `<!doctype html><title>t</title><p id="s">…</p><script>
new EventSource('/events');
fetch('/api/slow').then((r) => r.json()).then((j) => { document.getElementById('s').textContent = j.ok; });
</script>`;

describe('collector.idle: долгие запросы', () => {
  let server: Server;
  let base: string;
  let browser: Browser;
  const streams: ServerResponse[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === '/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.write('retry: 600000\n\n');
        streams.push(res);
        return;
      }
      if (req.url === '/hang') {
        streams.push(res); // ответ не приходит никогда
        return;
      }
      if (req.url === '/api/slow') {
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"ok":"готово"}');
        }, 1500);
        return;
      }
      if (req.url === '/hanging-page') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(`<!doctype html><title>h</title><script>fetch('/hang')</script>`);
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(PAGE);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    browser = await chromium.launch();
  });

  afterAll(async () => {
    await browser?.close();
    for (const s of streams) s.destroy();
    await new Promise<void>((r) => server.close(() => r()));
  });

  it('не ждёт поток событий, но дожидается медленного JSON', { timeout: 60_000 }, async () => {
    const context = await browser.newContext();
    const collector = attachCollector(context, base);
    const page = await context.newPage();
    await page.goto(base + '/');
    const t0 = Date.now();
    await collector.idle(300, 30_000);
    const took = Date.now() - t0;
    await collector.settle();
    expect(took).toBeLessThan(10_000);
    const slow = collector.samples.find((s) => s.path === '/api/slow');
    expect(slow?.status).toBe(200);
    expect(slow?.json).toEqual({ ok: 'готово' });
    await context.close();
  });

  it('обычный запрос без ответа ждёт не дольше предела долгого запроса', { timeout: 60_000 }, async () => {
    const context = await browser.newContext();
    const collector = attachCollector(context, base);
    const page = await context.newPage();
    await page.goto(base + '/hanging-page');
    const t0 = Date.now();
    await collector.idle(300, 30_000);
    expect(Date.now() - t0).toBeLessThan(15_000);
    await context.close();
  });
});
