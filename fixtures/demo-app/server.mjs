import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

const html = (body) => `<!doctype html><html><head><meta charset="utf-8"><title>Demo</title></head><body>${body}</body></html>`;

const LOGIN_PAGE = html(`<h1>Вход</h1>
<form id="f"><input name="user" data-testid="user" value="demo"><input type="password" name="password" data-testid="password"><button type="submit">Войти</button></form>
<script>
document.getElementById('f').addEventListener('submit', async (e) => {
  e.preventDefault();
  const r = await fetch('/api/login', { method: 'POST' });
  if (r.ok) location.href = '/dashboard';
});
</script>`);

const DASHBOARD_PAGE = html(`<main id="root">Загрузка…</main>
<script>
fetch('/api/plan', { credentials: 'same-origin' })
  .then((r) => { if (!r.ok) throw new Error('status ' + r.status); return r.json(); })
  .then((p) => {
    const h = document.createElement('h1');
    h.dataset.testid = 'plan';
    h.setAttribute('data-testid', 'plan');
    h.textContent = p.plan === 'pro' ? 'Pro' : String(p.plan);
    document.getElementById('root').replaceChildren(h);
  })
  .catch(() => {
    const h = document.createElement('h1');
    h.setAttribute('data-testid', 'plan');
    h.textContent = 'Не удалось загрузить план';
    document.getElementById('root').replaceChildren(h);
  });
</script>`);

const hasSession = (req) => /(?:^|;\s*)session=demo(?:;|$)/.test(req.headers.cookie ?? '');
const authorized = (req) => req.headers.authorization === 'Bearer demo' || hasSession(req);

function send(res, status, type, body, headers = {}) {
  res.writeHead(status, { 'content-type': type, ...headers });
  res.end(body);
}
const json = (res, status, obj, headers) => send(res, status, 'application/json', JSON.stringify(obj), headers);

function handler(req, res) {
  const path = new URL(req.url, 'http://x').pathname;
  const key = `${req.method} ${path}`;
  switch (key) {
    case 'GET /login': return send(res, 200, 'text/html; charset=utf-8', LOGIN_PAGE);
    case 'POST /api/login': return json(res, 200, { ok: true }, { 'set-cookie': 'session=demo; Path=/; HttpOnly; SameSite=Lax' });
    case 'GET /dashboard':
      if (!hasSession(req)) return send(res, 302, 'text/plain', 'Found', { location: '/login' });
      return send(res, 200, 'text/html; charset=utf-8', DASHBOARD_PAGE);
    case 'GET /api/plan':
      if (!authorized(req)) return json(res, 401, { error: 'unauthorized' });
      return json(res, 200, { plan: 'pro', seats: 5 });
    case 'GET /api/health': return json(res, 200, { ok: true });
    case 'GET /broken': return send(res, 500, 'text/plain; charset=utf-8', 'Internal Server Error');
    default: return send(res, 404, 'text/plain', 'Not Found');
  }
}

export function startDemoApp(port = 0) {
  return new Promise((resolve, reject) => {
    const server = createServer(handler);
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const { port: p } = server.address();
      resolve({
        url: `http://127.0.0.1:${p}`,
        stop: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }),
      });
    });
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf('--port');
  const port = i > -1 ? Number(process.argv[i + 1]) : 0;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`demo-app: invalid --port value: ${process.argv[i + 1]}`);
    process.exit(2);
  }
  const app = await startDemoApp(port);
  console.log(`demo-app listening on ${app.url}`);
  const bye = () => app.stop().then(() => process.exit(0));
  process.on('SIGINT', bye);
  process.on('SIGTERM', bye);
}
