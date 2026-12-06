// Фикстура «два порта»: фронт и JSON API на разных localhost-портах.
// CORS у API открыт только для origin фронта; сессия — cookie.
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

const html = (body) => `<!doctype html><html><head><meta charset="utf-8"><title>Split</title></head><body>${body}</body></html>`;

const loginPage = (api) => html(`<h1>Вход</h1>
<button id="login">Войти</button>
<script>
document.getElementById('login').addEventListener('click', async () => {
  const r = await fetch(${JSON.stringify(api)} + '/login', { method: 'POST', credentials: 'include' });
  if (r.ok) location.href = '/dashboard';
});
</script>`);

const dashboardPage = (api) => html(`<main id="root">Загрузка…</main>
<script>
const show = (text) => {
  const h = document.createElement('h1');
  h.setAttribute('data-testid', 'plan');
  h.textContent = text;
  document.getElementById('root').replaceChildren(h);
};
fetch(${JSON.stringify(api)} + '/plan', { credentials: 'include' })
  .then((r) => { if (!r.ok) throw new Error('status ' + r.status); return r.json(); })
  .then((p) => show(p.plan === 'pro' ? 'Pro' : String(p.plan)))
  .catch(() => show('Не удалось загрузить план'));
</script>`);

const hasSession = (req) => /(?:^|;\s*)session=demo(?:;|$)/.test(req.headers.cookie ?? '');

function send(res, status, type, body, headers = {}) {
  res.writeHead(status, { 'content-type': type, ...headers });
  res.end(body);
}
const json = (res, status, obj, headers) => send(res, status, 'application/json', JSON.stringify(obj), headers);

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server.address().port));
  });
}

const portFromEnv = (name) => (process.env[name] ? Number(process.env[name]) : 0);

export async function startSplitDemo() {
  let frontOrigin = '';
  let apiOrigin = '';

  const front = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (req.method === 'GET' && path === '/') return send(res, 200, 'text/html; charset=utf-8', loginPage(apiOrigin));
    if (req.method === 'GET' && path === '/dashboard') return send(res, 200, 'text/html; charset=utf-8', dashboardPage(apiOrigin));
    return send(res, 404, 'text/plain', 'Not Found');
  });

  const api = createServer((req, res) => {
    // CORS только для origin фронта; чужому origin заголовки не отдаём
    const cors = req.headers.origin === frontOrigin
      ? {
        'access-control-allow-origin': frontOrigin,
        'access-control-allow-credentials': 'true',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        vary: 'Origin',
      }
      : { vary: 'Origin' };
    const path = new URL(req.url, 'http://x').pathname;
    const key = `${req.method} ${path}`;
    if (req.method === 'OPTIONS') return send(res, 204, 'text/plain', '', cors);
    switch (key) {
      case 'POST /login': return json(res, 200, { ok: true }, { ...cors, 'set-cookie': 'session=demo; Path=/; SameSite=Lax' });
      case 'GET /plan':
        if (!hasSession(req)) return json(res, 401, { error: 'unauthorized' }, cors);
        return json(res, 200, { plan: 'pro' }, cors);
      default: return json(res, 404, { error: 'not found' }, cors);
    }
  });

  const apiPort = await listen(api, portFromEnv('API_PORT'));
  const frontPort = await listen(front, portFromEnv('FRONT_PORT'));
  apiOrigin = `http://localhost:${apiPort}`;
  frontOrigin = `http://localhost:${frontPort}`;

  const close = (s) => new Promise((r) => { s.closeAllConnections(); s.close(() => r()); });
  return {
    front: frontOrigin,
    api: apiOrigin,
    stop: async () => { await Promise.all([close(front), close(api)]); },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const app = await startSplitDemo();
  console.log(`demo-split: front ${app.front}, api ${app.api}`);
  const bye = () => app.stop().then(() => process.exit(0));
  process.on('SIGINT', bye);
  process.on('SIGTERM', bye);
}
