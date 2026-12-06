import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser } from 'playwright';
import { attachCollector } from '../src/observe.js';

// Страница держит открытым поток событий (как уведомления Forgejo) и делает медленный JSON-запрос.
const PAGE = `<!doctype html><title>t</title><p id="s">…</p><script>
new EventSource('/events');
fetch('/events'); // поток событий через fetch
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
      if (req.url === '/api/very-slow') {
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"ok":"дождались"}');
        }, 6000);
        return;
      }
      if (req.url === '/hanging-page') {
        // Скрипт без ответа, вставленный после load (как скрипт shared worker уведомлений Forgejo).
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(`<!doctype html><title>h</title><script>onload = () => { const s = document.createElement('script'); s.src = '/hang'; document.head.append(s); };</script>`);
        return;
      }
      if (req.url === '/w.js') {
        // SharedWorker holding an EventSource, like Forgejo's notifications.
        res.writeHead(200, { 'content-type': 'text/javascript' });
        res.end("onconnect = () => { new EventSource('/events'); };");
        return;
      }
      if (req.url === '/shared-worker-page') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(`<!doctype html><title>w</title><script>new SharedWorker('/w.js').port.start();</script>`);
        return;
      }
      if (req.url === '/very-slow-page') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(`<!doctype html><title>v</title><script>fetch('/api/very-slow')</script>`);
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

  it('fetch дольше предела долгого запроса дожидается: ответ нужен наблюдению', { timeout: 60_000 }, async () => {
    const context = await browser.newContext();
    const collector = attachCollector(context, base);
    const page = await context.newPage();
    await page.goto(base + '/very-slow-page');
    await collector.idle(300, 30_000);
    await collector.settle();
    expect(collector.samples.find((s) => s.path === '/api/very-slow')?.json).toEqual({ ok: 'дождались' });
    await context.close();
  });

  it('SharedWorker script (never finishes in Playwright) does not hold the wait past the limit', { timeout: 60_000 }, async () => {
    const context = await browser.newContext();
    const collector = attachCollector(context, base);
    const page = await context.newPage();
    await page.goto(base + '/shared-worker-page');
    const t0 = Date.now();
    await collector.idle(300, 30_000);
    expect(Date.now() - t0).toBeLessThan(15_000);
    await context.close();
  });

  it('скрипт без ответа ждёт не дольше предела долгого запроса', { timeout: 60_000 }, async () => {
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
