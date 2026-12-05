import { createServer, request as httpRequest, type IncomingMessage, type Server } from 'node:http';
import { connect, isIP, type AddressInfo, type Socket } from 'node:net';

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
    const t = a.trim().toLowerCase();
    if (t) out.add(t);
  }
  return [...out];
}

export interface EgressProxy { port: number; stop(): Promise<void> }

const HOP = new Set(['connection', 'proxy-connection', 'proxy-authorization', 'keep-alive', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

export async function startEgressProxy(opts: {
  port: number;
  allow: readonly string[];
  log?: (line: string) => void;
}): Promise<EgressProxy> {
  const log = opts.log ?? ((l: string) => process.stderr.write(`${l}\n`));
  const deny = (host: string) => log(`egress запрещён: ${normHost(host)}`);
  const sockets = new Set<Socket>();

  const server: Server = createServer((req, res) => {
    let url: URL;
    try {
      if (!/^https?:\/\//i.test(req.url ?? '')) throw new Error('not absolute');
      url = new URL(req.url!);
    } catch {
      res.writeHead(400, { connection: 'close' }).end('greenproof egress: ожидается прокси-запрос\n');
      return;
    }
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    if (!hostAllowed(opts.allow, url.hostname, port)) {
      deny(url.hostname);
      req.resume();
      res.writeHead(403, { connection: 'close' }).end('egress запрещён\n');
      return;
    }
    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined && !HOP.has(k)) headers[k] = v;
    const up = httpRequest({ host: url.hostname.replace(/^\[|\]$/g, ''), port, method: req.method, path: url.pathname + url.search, headers }, (ur) => {
      const h: Record<string, string | string[]> = {};
      for (const [k, v] of Object.entries(ur.headers)) if (v !== undefined && !HOP.has(k)) h[k] = v;
      res.writeHead(ur.statusCode ?? 502, ur.statusMessage, h);
      ur.pipe(res);
    });
    up.on('error', () => { if (!res.headersSent) res.writeHead(502, { connection: 'close' }); res.end(); });
    res.on('close', () => up.destroy());
    req.pipe(up);
  });

  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });

  server.on('connect', (req: IncomingMessage, client: Socket, head: Buffer) => {
    const target = req.url ?? '';
    const m = /^(?:\[([^\]]+)\]|([^:]+))(?::(\d+))?$/.exec(target);
    const host = m ? (m[1] ?? m[2]!) : '';
    const port = m?.[3] ? Number(m[3]) : 443;
    if (!m || !hostAllowed(opts.allow, host, port)) {
      deny(host || target);
      client.end('HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
      return;
    }
    const up = connect(port, normHost(host));
    sockets.add(up);
    up.on('close', () => sockets.delete(up));
    up.once('connect', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) up.write(head);
      up.pipe(client);
      client.pipe(up);
    });
    const fail = () => { client.destroy(); up.destroy(); };
    up.on('error', () => { if (client.writable && !client.destroyed && up.connecting) client.end('HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\n\r\n'); fail(); });
    client.on('error', fail);
    client.on('close', () => up.destroy());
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
