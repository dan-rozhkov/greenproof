import { lookup } from 'node:dns/promises';
import { createServer, request as httpRequest, type IncomingMessage, type Server } from 'node:http';
import { BlockList, connect, isIP, type AddressInfo, type Socket } from 'node:net';
import { cidrList } from './config.js';

/** Хосты, нужные любому прогону: реестры пакетов, CDN браузеров Playwright, артефакты GitHub. */
export const DEFAULT_EGRESS_ALLOW: readonly string[] = [
  'registry.npmjs.org',
  'registry.yarnpkg.com',
  'pypi.org',
  'files.pythonhosted.org',
  'cdn.playwright.dev',
  'playwright.download.prss.microsoft.com',
  'objects.githubusercontent.com',
];

const DEFAULT_PORTS = new Set([80, 443]);

/** Нижний регистр, без точки в конце и без скобок IPv6. */
function normHost(h: string): string {
  let s = h.trim().toLowerCase();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  return s.replace(/\.+$/, '');
}

interface Rule { host: string; wildcard: boolean; port: number | null }

function parseRule(raw: string): Rule | null {
  let s = raw.trim().toLowerCase();
  if (!s) return null;
  let port: number | null = null;
  const br = /^\[([^\]]+)\](?::(\d+))?$/.exec(s);
  if (br) {
    s = br[1]!;
    if (br[2]) port = Number(br[2]);
  } else if (isIP(s) === 0) {
    const m = /^(.*):(\d+)$/.exec(s);
    if (m) { s = m[1]!; port = Number(m[2]); }
  }
  const wildcard = s.startsWith('*.');
  if (wildcard) s = s.slice(2);
  s = normHost(s);
  return s ? { host: s, wildcard, port } : null;
}

/**
 * Разрешён ли хост:порт. Запись без порта открывает 80 и 443, запись `host:port` — только этот порт.
 * IP-литералы разрешены только при точном совпадении записи (шаблоны на них не действуют):
 * иначе `*.0.0.1`-подобные записи и обход списка через IP были бы возможны.
 */
export function hostAllowed(allow: readonly string[], host: string, port: number): boolean {
  const h = normHost(host);
  if (!h) return false;
  const ip = isIP(h) !== 0;
  for (const raw of allow) {
    const r = parseRule(raw);
    if (!r) continue;
    if (r.port === null ? !DEFAULT_PORTS.has(port) : r.port !== port) continue;
    if (r.wildcard) {
      if (!ip && h.endsWith(`.${r.host}`)) return true;
    } else if (h === r.host) return true;
  }
  return false;
}

export class EgressAllowError extends Error {}

/** Небольшой статический список общих суффиксов (не полный Public Suffix List). */
const SHARED_SUFFIXES = new Set([
  'github.io', 'co.uk', 'com.au', 'herokuapp.com', 'vercel.app', 'pages.dev',
  'netlify.app', 'cloudfront.net', 'amazonaws.com', 'azurewebsites.net', 'appspot.com', 'workers.dev',
]);

/** Проверка записи `egress.allow` репозитория: без IP, без слишком широких шаблонов, порт 1..65535. */
function validateRepoEntry(raw: string): void {
  const bad = (why: string) => new EgressAllowError(`egress.allow: запись "${raw}" отклонена: ${why}`);
  const r = parseRule(raw);
  if (!r) throw bad('пустая запись');
  if (r.port !== null && !(r.port >= 1 && r.port <= 65535)) throw bad('порт должен быть в диапазоне 1..65535');
  if (/:(?![0-9]+$)/.test(raw.trim().replace(/^\[.*\]/, '')) && isIP(r.host) === 0) throw bad('некорректный порт');
  if (isIP(r.host) !== 0) throw bad('IP-адреса не допускаются, укажите имя хоста');
  const t = raw.trim();
  if (t.includes('*') && !(t.startsWith('*.') && t.indexOf('*', 1) === -1)) throw bad('"*" допустима только один раз в начале как "*.домен"');
  if (r.wildcard && SHARED_SUFFIXES.has(r.host)) throw bad('шаблон над общим суффиксом (им владеют разные клиенты), укажите конкретный хост');
  if (r.wildcard && r.host.split('.').length < 2) throw bad('шаблон слишком широкий, нужно минимум два уровня после "*."');
}

/** Запись `host:port` для API оператора: освобождается от блокировки внутренних адресов (`trusted`). */
export function apiAllowEntry(apiUrl: string): string {
  const url = new URL(apiUrl);
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  const host = normHost(url.hostname);
  return isIP(host) === 6 ? `[${host}]:${port}` : `${host}:${port}`;
}

/** Список по умолчанию + хост base_url + хост API + `egress.allow` репозитория, без дублей. */
export function buildAllowList(opts: { baseUrl: string; apiUrl: string; repoAllow?: readonly string[] }): string[] {
  const out = new Set<string>(DEFAULT_EGRESS_ALLOW);
  for (const u of [opts.baseUrl, opts.apiUrl]) {
    const url = new URL(u);
    const port = url.port || (url.protocol === 'https:' ? '443' : '80');
    const host = normHost(url.hostname);
    out.add(isIP(host) === 6 ? `[${host}]:${port}` : `${host}:${port}`);
  }
  for (const a of opts.repoAllow ?? []) {
    validateRepoEntry(a);
    out.add(a.trim().toLowerCase());
  }
  return [...out];
}

const HOP = new Set(['connection', 'proxy-connection', 'proxy-authorization', 'keep-alive', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

export interface EgressProxy { port: number; stop(): Promise<void> }

const INTERNAL = (() => {
  const bl = new BlockList();
  for (const [a, n] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4], ['255.255.255.255', 32]] as const) bl.addSubnet(a, n, 'ipv4');
  for (const [a, n] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]] as const) bl.addSubnet(a, n, 'ipv6');
  return bl;
})();

/** 16 байт IPv6-адреса (включая `::` и хвост a.b.c.d) или null. */
function ipv6Bytes(addr: string): number[] | null {
  let a = addr;
  const tail = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(a);
  if (tail) {
    const q = tail.slice(1).map(Number);
    if (q.some((n) => n > 255)) return null;
    a = a.slice(0, tail.index) + ((q[0]! << 8) | q[1]!).toString(16) + ':' + ((q[2]! << 8) | q[3]!).toString(16);
  }
  const halves = a.split('::');
  if (halves.length > 2) return null;
  const parse = (x: string) => (x ? x.split(':') : []);
  const head = parse(halves[0]!);
  const rest = halves.length === 2 ? parse(halves[1]!) : [];
  const fill = 8 - head.length - rest.length;
  if (halves.length === 1 ? head.length !== 8 : fill < 0) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? fill : 0).fill('0'), ...rest];
  const out: number[] = [];
  for (const g of groups) {
    const n = parseInt(g, 16);
    if (!/^[0-9a-f]{1,4}$/.test(g) || Number.isNaN(n)) return null;
    out.push(n >> 8, n & 255);
  }
  return out;
}

/** IPv4, спрятанный в IPv6 (mapped, совместимый, NAT64 64:ff9b::/96, 6to4 2002::/16), или null. */
function embeddedV4(b: number[]): string | null {
  const v4 = (i: number) => `${b[i]}.${b[i + 1]}.${b[i + 2]}.${b[i + 3]}`;
  if (b.slice(0, 10).every((x) => x === 0) && b[10] === 255 && b[11] === 255) return v4(12);
  if (b.slice(0, 12).every((x) => x === 0)) return v4(12);
  if (b[0] === 0 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && b.slice(4, 12).every((x) => x === 0)) return v4(12);
  if (b[0] === 0x20 && b[1] === 0x02) return v4(2);
  return null;
}

function internalWith(ip: string, exempt: BlockList | null): boolean {
  const addr = ip.toLowerCase();
  const fam = isIP(addr);
  if (fam === 0) return true;
  if (fam === 4) {
    if (exempt?.check(addr, 'ipv4')) return false;
    return INTERNAL.check(addr, 'ipv4');
  }
  if (exempt?.check(addr, 'ipv6')) return false;
  const bytes = ipv6Bytes(addr);
  if (!bytes) return true;
  const emb = embeddedV4(bytes);
  if (emb !== null && internalWith(emb, exempt)) return true;
  return INTERNAL.check(addr, 'ipv6');
}

/** Адрес внутренний (loopback, частный, link-local, CGNAT, multicast, зарезервированный, в т.ч. спрятанный в IPv6) и не входит в список оператора. */
export function isInternalAddress(ip: string, allowPrivate: readonly string[]): boolean {
  return internalWith(ip, allowPrivate.length ? cidrList(allowPrivate) : null);
}

/** Имена хэдеров, перечисленных в Connection, плюс hop-by-hop. */
function dropSet(h: IncomingMessage['headers']): Set<string> {
  const out = new Set(HOP);
  const c = h.connection;
  for (const t of (Array.isArray(c) ? c.join(',') : (c ?? '')).split(',')) if (t.trim()) out.add(t.trim().toLowerCase());
  return out;
}

function parseTarget(target: string): { host: string; port: number } | null {
  const m = /^(?:\[([^\]]+)\]|([^:]+))(?::(\d+))?$/.exec(target);
  if (!m) return null;
  return { host: m[1] ?? m[2]!, port: m[3] ? Number(m[3]) : 443 };
}

export async function startEgressProxy(opts: {
  port: number;
  allow: readonly string[];
  /** CIDR внутренних сетей, куда разрешено ходить (по умолчанию пусто: внутренние адреса запрещены). */
  allowPrivate?: readonly string[];
  /** Записи `host:port` (API оператора), для которых блокировка внутренних адресов не действует. */
  trusted?: readonly string[];
  /** Подмена DNS в тестах. */
  resolve?: (host: string) => Promise<string[]>;
  log?: (line: string) => void;
}): Promise<EgressProxy> {
  const log = opts.log ?? ((l: string) => process.stderr.write(`${l}\n`));
  const exempt = opts.allowPrivate?.length ? cidrList(opts.allowPrivate) : null;
  const trusted = opts.trusted ?? [];
  const resolve = opts.resolve ?? (async (h: string) => (await lookup(h, { all: true })).map((a) => a.address));
  const sockets = new Set<Socket>();

  /**
   * Проверка списка и DNS: возвращает адрес, к которому надо подключаться (соединяемся по IP, а не по имени,
   * чтобы подмена DNS между проверкой и подключением была невозможна), или null после ответа-отказа в лог.
   */
  async function authorize(host: string, port: number): Promise<{ ip: string } | 'denied' | 'unresolved'> {
    if (!hostAllowed(opts.allow, host, port)) {
      log(`egress запрещён: ${normHost(host)}`);
      return 'denied';
    }
    const h = normHost(host);
    let addrs: string[];
    try {
      addrs = isIP(h) ? [h] : await resolve(h);
    } catch {
      return 'unresolved';
    }
    // IPv4 первым: имена вроде localhost отдают ::1 раньше, а слушают часто только на IPv4
    const isTrusted = hostAllowed(trusted, host, port);
    const ok = addrs.filter((a) => isTrusted || !internalWith(a, exempt)).sort((x, y) => (isIP(x) === 4 ? 0 : 1) - (isIP(y) === 4 ? 0 : 1))[0];
    if (!ok) {
      log(`egress запрещён: ${h} (внутренний адрес; разрешите через EGRESS_ALLOW_PRIVATE)`);
      return 'denied';
    }
    return { ip: ok };
  }

  const server: Server = createServer((req, res) => {
    void (async () => {
      let url: URL;
      try {
        if (!/^https?:\/\//i.test(req.url ?? '')) throw new Error('not absolute');
        url = new URL(req.url!);
      } catch {
        res.writeHead(400, { connection: 'close', 'x-greenproof-egress': 'denied' }).end('greenproof egress: ожидается прокси-запрос\n');
        return;
      }
      const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
      const a = await authorize(url.hostname, port);
      if (a === 'denied' || a === 'unresolved') {
        req.resume();
        res.writeHead(a === 'denied' ? 403 : 502, { connection: 'close', 'x-greenproof-egress': a === 'denied' ? 'denied' : 'unreachable' }).end(a === 'denied' ? 'egress запрещён\n' : 'не удалось разрешить имя\n');
        return;
      }
      const drop = dropSet(req.headers);
      const headers: Record<string, string | string[]> = {};
      for (const [k, v] of Object.entries(req.headers)) if (v !== undefined && !drop.has(k)) headers[k] = v;
      const up = httpRequest({ host: a.ip, port, method: req.method, path: url.pathname + url.search, headers }, (ur) => {
        const rd = dropSet(ur.headers);
        const h: Record<string, string | string[]> = {};
        for (const [k, v] of Object.entries(ur.headers)) if (v !== undefined && !rd.has(k)) h[k] = v;
        res.writeHead(ur.statusCode ?? 502, ur.statusMessage, h);
        ur.pipe(res);
      });
      up.on('error', () => { if (!res.headersSent) res.writeHead(502, { connection: 'close', 'x-greenproof-egress': 'unreachable' }); res.end(); });
      res.on('close', () => up.destroy());
      req.pipe(up);
    })();
  });

  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });

  /** Туннель клиент <-> адрес; `onUp` вызывается после установки соединения до начала перекачки. */
  function tunnel(client: Socket, ip: string, port: number, onUp: (up: Socket) => void): void {
    const up = connect(port, ip);
    sockets.add(up);
    up.on('close', () => sockets.delete(up));
    let established = false;
    up.once('connect', () => {
      established = true;
      onUp(up);
      up.pipe(client);
      client.pipe(up);
    });
    up.on('error', () => {
      if (!established && client.writable && !client.destroyed) client.end('HTTP/1.1 502 Bad Gateway\r\nx-greenproof-egress: unreachable\r\ncontent-length: 0\r\nconnection: close\r\n\r\n');
      client.destroy();
      up.destroy();
    });
    client.on('error', () => up.destroy());
    client.on('close', () => up.destroy());
  }

  const forbid = (client: Socket, status: 403 | 502 | 400) =>
    client.end(`HTTP/1.1 ${status} ${status === 403 ? 'Forbidden' : status === 400 ? 'Bad Request' : 'Bad Gateway'}\r\nconnection: close\r\nx-greenproof-egress: ${status === 403 ? 'denied' : 'unreachable'}\r\ncontent-length: 0\r\n\r\n`);

  server.on('connect', (req: IncomingMessage, client: Socket, head: Buffer) => {
    client.on('error', () => client.destroy()); // до любого await: RST во время DNS не должен ронять процесс
    void (async () => {
      const t = parseTarget(req.url ?? '');
      if (!t) { log(`egress запрещён: ${req.url ?? ''}`); return forbid(client, 403); }
      const a = await authorize(t.host, t.port);
      if (a === 'denied') return forbid(client, 403);
      if (a === 'unresolved') return forbid(client, 502);
      tunnel(client, a.ip, t.port, (up) => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) up.write(head);
      });
    })();
  });

  // ws:// через прокси в виде абсолютного URI: тот же список, затем сырой туннель
  server.on('upgrade', (req: IncomingMessage, client: Socket, head: Buffer) => {
    client.on('error', () => client.destroy());
    void (async () => {
      let url: URL;
      try {
        // TLS через прокси — только CONNECT: wss:/https: в абсолютной форме не принимаем
        if (!/^(http|ws):\/\//i.test(req.url ?? '')) throw new Error('not plain');
        url = new URL(req.url!);
      } catch { return forbid(client, 400); }
      const port = Number(url.port || 80);
      const a = await authorize(url.hostname, port);
      if (a === 'denied') return forbid(client, 403);
      if (a === 'unresolved') return forbid(client, 502);
      tunnel(client, a.ip, port, (up) => {
        let raw = `${req.method} ${url.pathname}${url.search} HTTP/${req.httpVersion}\r\n`;
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          const k = req.rawHeaders[i]!;
          if (k.toLowerCase() === 'proxy-authorization' || k.toLowerCase() === 'proxy-connection') continue;
          raw += `${k}: ${req.rawHeaders[i + 1]}\r\n`;
        }
        up.write(`${raw}\r\n`);
        if (head.length) up.write(head);
      });
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, '0.0.0.0', () => { server.off('error', reject); resolve(); });
  });

  return {
    port: (server.address() as AddressInfo).port,
    stop: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}
