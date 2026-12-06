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


const CATALOG = { apple: { name: 'Яблоко', price: 100 }, pear: { name: 'Груша', price: 150 } };
const DISCOUNT = 10;
// Окно двойного сабмита: шире 300 мс, потому что проигрыватель между шагами ждёт тишины в сети.
const RACE_WINDOW_MS = 1000;

const CART_PAGE = html(`<h1>Корзина</h1>
<p><a href="/dashboard">Дашборд</a></p>
<div><button type="button" data-sku="apple">Добавить яблоко</button> <button type="button" data-sku="pear">Добавить грушу</button></div>
<ul id="items" aria-label="Позиции"></ul>
<p id="total" role="status" aria-label="Итог"></p>
<p id="count" role="status" aria-label="Позиций"></p>
<script>
var FIXED = __FIXED__;
var itemsEl = document.getElementById('items');
var totalEl = document.getElementById('total');
var countEl = document.getElementById('count');
function show(cart, localTotal) {
  itemsEl.replaceChildren();
  cart.items.forEach(function (it) {
    var li = document.createElement('li');
    li.appendChild(document.createTextNode(it.name + ' ' + it.price + ' '));
    var b = document.createElement('button');
    b.type = 'button';
    b.textContent = 'Удалить ' + it.name;
    b.addEventListener('click', function () { removeItem(it.id); });
    li.appendChild(b);
    itemsEl.appendChild(li);
  });
  totalEl.textContent = String(localTotal === undefined ? cart.total : localTotal);
}
function setCount(n) { countEl.textContent = String(n); }
function load() {
  return fetch('/api/cart').then(function (r) { return r.json(); });
}
var lastCount = null;
function render(cart, localTotal) {
  show(cart, localTotal);
  if (lastCount !== null && lastCount !== cart.count) sessionStorage.setItem('cartPrevCount', String(lastCount));
  lastCount = cart.count;
  setCount(cart.count);
}
function addItem(sku) {
  fetch('/api/cart/items', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sku: sku }) })
    .then(function () { return load(); })
    .then(function (c) { render(c); });
}
function removeItem(id) {
  fetch('/api/cart/items/' + id, { method: 'DELETE' })
    .then(function () { return load(); })
    .then(function (c) {
      // баг 1: без исправления итог на экране считается как сумма позиций, скидка теряется
      var local = FIXED.indexOf(1) >= 0 ? undefined : c.items.reduce(function (s, it) { return s + it.price; }, 0);
      render(c, local);
    });
}
document.querySelectorAll('button[data-sku]').forEach(function (b) {
  b.addEventListener('click', function () { addItem(b.dataset.sku); });
});
var nav = performance.getEntriesByType('navigation')[0];
load().then(function (c) {
  show(c);
  lastCount = c.count;
  // баг 3: при возврате назад счётчик берётся из кэша со значением до последнего изменения
  var cached = sessionStorage.getItem('cartPrevCount');
  if (FIXED.indexOf(3) < 0 && nav && nav.type === 'back_forward' && cached !== null) setCount(cached);
  else setCount(c.count);
});
</script>`);

const HOURS_PAGE = html(`<h1>Hours</h1>
<p><a href="/dashboard">Dashboard</a></p>
<form id="f">
<label for="hours">Hours</label> <input id="hours" name="hours" placeholder="0:00" autocomplete="off">
<label for="description">Description</label> <input id="description" name="description" autocomplete="off">
<button type="submit">Save</button>
</form>
<p id="error" role="alert"></p>
<table aria-label="Entries"><thead><tr><th>Description</th><th>Time</th></tr></thead><tbody id="rows">__ROWS__</tbody></table>
<script>
var rows = document.getElementById('rows');
function fmt(seconds) {
  var m = Math.floor(seconds / 60);
  return Math.floor(m / 60) + ':' + String(m % 60).padStart(2, '0');
}
function render(list) {
  rows.replaceChildren();
  list.forEach(function (e) {
    var tr = document.createElement('tr');
    var d = document.createElement('td');
    d.textContent = e.description;
    var t = document.createElement('td');
    t.textContent = fmt(e.seconds);
    tr.appendChild(d);
    tr.appendChild(t);
    rows.appendChild(tr);
  });
}
document.getElementById('f').addEventListener('submit', function (ev) {
  ev.preventDefault();
  var hours = document.getElementById('hours');
  var description = document.getElementById('description');
  var errorEl = document.getElementById('error');
  errorEl.textContent = '';
  fetch('/api/hours', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hours: hours.value, description: description.value }) })
    .then(function (r) {
      if (!r.ok) throw new Error('status ' + r.status);
      return fetch('/api/hours');
    })
    .then(function (r) { return r.json(); })
    .then(function (list) { render(list); hours.value = ''; description.value = ''; })
    .catch(function () { errorEl.textContent = 'Не удалось сохранить'; });
});
</script>`);

const SEED_HOURS = '1.15';

/** Parses "h:mm" or an integer exactly (seconds); decimals (dot or comma) come back as a float of hours. */
function parseHours(v) {
  const s = String(v ?? '').trim().replace(',', '.');
  const hm = /^(\d+):([0-5]?\d)$/.exec(s);
  if (hm) return { seconds: (Number(hm[1]) * 60 + Number(hm[2])) * 60 };
  if (/^\d+$/.test(s)) return { seconds: Number(s) * 3600 };
  if (/^\d*\.\d+$/.test(s)) return { hours: Number(s) };
  return null;
}

const hasSession = (req) => /(?:^|;\s*)session=demo(?:;|$)/.test(req.headers.cookie ?? '');
const authorized = (req) => req.headers.authorization === 'Bearer demo' || hasSession(req);

function send(res, status, type, body, headers = {}) {
  res.writeHead(status, { 'content-type': type, ...headers });
  res.end(body);
}
const json = (res, status, obj, headers) => send(res, status, 'application/json', JSON.stringify(obj), headers);

function parseFixed(v) {
  return String(v ?? '').split(',').map((x) => Number(x.trim())).filter((n) => Number.isInteger(n));
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { resolve({}); }
    });
  });
}

function createHandler(fixed) {
  const cart = { items: [], nextId: 1, lastAdd: new Map() };
  const view = () => {
    const sum = cart.items.reduce((s, i) => s + i.price, 0);
    const discount = cart.items.length > 0 ? DISCOUNT : 0;
    return { items: cart.items, discount, total: Math.max(0, sum - discount), count: cart.items.length };
  };
  const toSeconds = (v) => {
    const p = parseHours(v);
    if (!p) return null;
    if (p.seconds !== undefined) return p.seconds;
    if (fixed.includes(4)) return Math.round(p.hours * 60) * 60;
    // bug 4: whole hours and the fraction are floored separately, so the fraction's float error
    // loses a second (1.15 -> 0.1499999999999999 * 3600 = 539.99.. -> 4139 s, shown as 1:08)
    const whole = Math.floor(p.hours);
    return whole * 3600 + Math.floor((p.hours - whole) * 3600);
  };
  const hoursState = { entries: [], nextId: 1 };
  const resetHours = () => {
    hoursState.entries = [{ id: 1, seconds: toSeconds(SEED_HOURS), description: 'Seed' }];
    hoursState.nextId = 2;
  };
  resetHours();
  const fmt = (sec) => { const m = Math.floor(sec / 60); return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`; };
  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const hoursPage = () => HOURS_PAGE.replace('__ROWS__', () => hoursState.entries
    .map((e) => `<tr><td>${esc(e.description)}</td><td>${fmt(e.seconds)}</td></tr>`).join(''));
  const page = CART_PAGE.replace('__FIXED__', JSON.stringify(fixed));

  return async function handler(req, res) {
    const path = new URL(req.url, 'http://x').pathname;
    const key = `${req.method} ${path}`;
    const del = /^\/api\/cart\/items\/(\d+)$/.exec(path);
    if (req.method === 'DELETE' && del) {
      const i = cart.items.findIndex((x) => x.id === Number(del[1]));
      if (i < 0) return json(res, 404, { error: 'not_found' });
      cart.items.splice(i, 1);
      return json(res, 200, view());
    }
    switch (key) {
      case 'GET /login': return send(res, 200, 'text/html; charset=utf-8', LOGIN_PAGE);
      case 'POST /api/login': return json(res, 200, { ok: true }, { 'set-cookie': 'session=demo; Path=/; HttpOnly; SameSite=Lax' });
      case 'GET /dashboard':
        if (!hasSession(req)) return send(res, 302, 'text/plain', 'Found', { location: '/login' });
        return send(res, 200, 'text/html; charset=utf-8', DASHBOARD_PAGE);
      case 'GET /cart':
        if (!hasSession(req)) return send(res, 302, 'text/plain', 'Found', { location: '/login' });
        // no-store: «Назад» всегда перезагружает страницу, а не достаёт её из bfcache. Иначе баг 3 (счётчик
        // из sessionStorage при back_forward) виден или нет в зависимости от того, взял ли Chromium страницу из кэша.
        return send(res, 200, 'text/html; charset=utf-8', page, { 'cache-control': 'no-store' });
      case 'GET /hours':
        if (!hasSession(req)) return send(res, 302, 'text/plain', 'Found', { location: '/login' });
        return send(res, 200, 'text/html; charset=utf-8', hoursPage());
      case 'GET /api/hours': return json(res, 200, hoursState.entries);
      case 'POST /api/hours': {
        const { hours, description } = await readBody(req);
        const seconds = toSeconds(hours);
        if (seconds === null) return json(res, 400, { error: 'bad_hours' });
        const entry = { id: hoursState.nextId++, seconds, description: String(description ?? '') };
        hoursState.entries.push(entry);
        return json(res, 201, entry);
      }
      case 'GET /api/cart': return json(res, 200, view());
      case 'POST /api/cart/items': {
        const { sku } = await readBody(req);
        const product = Object.hasOwn(CATALOG, sku) ? CATALOG[sku] : null;
        if (!product) return json(res, 400, { error: 'unknown_sku' });
        const now = Date.now();
        const exists = cart.items.some((x) => x.sku === sku);
        // баг 2: повторное «добавить» в течение RACE_WINDOW_MS обходит проверку «позиция уже есть»
        const race = !fixed.includes(2) && now - (cart.lastAdd.get(sku) ?? 0) < RACE_WINDOW_MS;
        cart.lastAdd.set(sku, now);
        if (exists && !race) return json(res, 200, view());
        cart.items.push({ id: cart.nextId++, sku, name: product.name, price: product.price });
        return json(res, 201, view());
      }
      case 'POST /api/test/reset':
        cart.items = [];
        cart.nextId = 1;
        cart.lastAdd.clear();
        resetHours();
        return json(res, 200, { ok: true });
      case 'GET /api/plan':
        if (!authorized(req)) return json(res, 401, { error: 'unauthorized' });
        return json(res, 200, { plan: 'pro', seats: 5 });
      case 'GET /api/health': return json(res, 200, { ok: true });
      case 'GET /broken': return send(res, 500, 'text/plain; charset=utf-8', 'Internal Server Error');
      default: return send(res, 404, 'text/plain', 'Not Found');
    }
  };
}

/**
 * `fixed`: номера посеянных багов корзины, которые исправлены (по умолчанию из DEMO_FIXED=1,2,3).
 * `host`: адрес прослушивания. Контейнер на Linux видит хост через host-gateway (мост Docker), а не 127.0.0.1,
 * поэтому тест воркера слушает 0.0.0.0; на macOS Docker Desktop пробрасывает и 127.0.0.1.
 */
export function startDemoApp(port = 0, { fixed, host = '127.0.0.1' } = {}) {
  return new Promise((resolve, reject) => {
    const server = createServer(createHandler(fixed ?? parseFixed(process.env.DEMO_FIXED)));
    server.once('error', reject);
    server.listen(port, host, () => {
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
