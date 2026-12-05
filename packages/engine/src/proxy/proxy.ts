import { getLocal, type CompletedRequest } from 'mockttp';
import { applyAction, type HeaderValue } from '../corruptions/apply.js';
import { matchRule } from '../corruptions/match.js';
import type { CorruptionRule } from '../corruptions/schema.js';
import { ensureCa } from './ca.js';

export interface RequestLogEntry {
  method: string;
  host: string;
  path: string;
  status: number;
  corruptedBy?: string;
  contentType?: string;
}

export interface GreenproofProxy {
  port: number;
  caCertPath: string;
  setActive(rule: CorruptionRule | null): void;
  takeLog(): RequestLogEntry[];
  stop(): Promise<void>;
}

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1', '0.0.0.0']);

function headerString(v: HeaderValue | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

export async function startProxy(opts: { upstream: string; port?: number; caDir: string }): Promise<GreenproofProxy> {
  const ca = await ensureCa(opts.caDir);
  const server = getLocal({ https: { certPath: ca.certPath, keyPath: ca.keyPath } });
  const upstream = new URL(opts.upstream);

  let active: CorruptionRule | null = null;
  let log: RequestLogEntry[] = [];
  const pendingDelays = new Set<() => void>();
  let stopped = false;

  const delay = (ms: number) =>
    new Promise<void>((resolve) => {
      if (stopped) return resolve();
      const done = () => {
        clearTimeout(t);
        pendingDelays.delete(done);
        resolve();
      };
      const t = setTimeout(done, ms);
      pendingDelays.add(done);
    });

  // Состояние запроса между beforeRequest и beforeResponse.
  const inflight = new Map<string, { entryHost: string; path: string; rule: CorruptionRule | null }>();

  function classify(req: CompletedRequest, proxyPort: number) {
    const u = new URL(req.url);
    const hostHeader = headerString(req.headers.host as HeaderValue | undefined);
    const portNum = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    const direct = !/^https?:/i.test(req.url) || (LOCAL_HOSTS.has(u.hostname) && portNum === proxyPort && u.protocol === 'http:' && hostHeader === u.host);
    return { u, direct };
  }

  await server.forAnyRequest().thenPassThrough({
    ignoreHostHttpsErrors: true,
    beforeRequest: async (req) => {
      const { u, direct } = classify(req, server.port);
      const path = u.pathname;
      const entryHost = direct ? upstream.host : u.host;
      const rule = active && matchRule(active, { method: req.method, path }) ? active : null;
      const target = direct ? new URL(u.pathname + u.search, upstream).toString() : undefined;
      const result: { url?: string; headers?: Record<string, HeaderValue>; response?: any } = {};
      if (target) result.url = target;

      const logShort = (status: number, contentType: string | undefined, corrupted: boolean) =>
        log.push({
          method: req.method,
          host: entryHost,
          path,
          status,
          ...(corrupted && rule ? { corruptedBy: rule.id } : {}),
          ...(contentType ? { contentType } : {}),
        });

      if (rule) {
        const a = rule.action;
        if ('fail' in a || 'body' in a || 'redirect' in a) {
          const out = applyAction(a, { status: 0, headers: {}, body: Buffer.alloc(0) });
          if (out !== 'not_applicable') {
            logShort(out.status, headerString(out.headers['content-type']), true);
            return { response: { statusCode: out.status, headers: out.headers, body: out.body } };
          }
        } else if ('strip_header' in a) {
          const name = a.strip_header.toLowerCase();
          const had = Object.keys(req.headers).some((k) => k.toLowerCase() === name);
          if (had) {
            const headers: Record<string, HeaderValue> = {};
            for (const [k, v] of Object.entries(req.headers)) {
              if (k.toLowerCase() !== name && v !== undefined) headers[k] = v as HeaderValue;
            }
            result.headers = headers;
          } else {
            // ничего не удалили: поломка не сработала
            inflight.set(req.id, { entryHost, path, rule: null });
            return result;
          }
        } else if ('delay_ms' in a) {
          await delay(a.delay_ms);
        }
      }
      inflight.set(req.id, { entryHost, path, rule });
      return result;
    },
    beforeResponse: async (res, req) => {
      const st = inflight.get(req.id);
      inflight.delete(req.id);
      const { u, direct } = classify(req, server.port);
      const entryHost = st?.entryHost ?? (direct ? upstream.host : u.host);
      const path = st?.path ?? u.pathname;
      const rule = st?.rule ?? null;
      let status = res.statusCode;
      let contentType = headerString(res.headers['content-type'] as HeaderValue | undefined);
      let corrupted = false;
      let override: { statusCode: number; headers: Record<string, HeaderValue>; body: Buffer } | undefined;

      if (rule) {
        const a = rule.action;
        if ('delay_ms' in a || 'strip_header' in a) {
          corrupted = true;
        } else if ('json_path' in a) {
          try {
            const decoded = await res.body.getDecodedBuffer();
            if (decoded) {
              const headers: Record<string, HeaderValue> = {};
              for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) headers[k] = v as HeaderValue;
              const out = applyAction(a, { status: res.statusCode, headers, body: decoded });
              if (out !== 'not_applicable') {
                corrupted = true;
                override = { statusCode: out.status, headers: out.headers, body: out.body };
                status = out.status;
                contentType = headerString(out.headers['content-type']);
              }
            }
          } catch {
            /* не декодируется: ответ без изменений */
          }
        }
      }
      log.push({
        method: req.method,
        host: entryHost,
        path,
        status,
        ...(corrupted && rule ? { corruptedBy: rule.id } : {}),
        ...(contentType ? { contentType } : {}),
      });
      return override;
    },
  });

  await server.start(opts.port);

  return {
    port: server.port,
    caCertPath: ca.certPath,
    setActive(rule) {
      active = rule;
    },
    takeLog() {
      const out = log;
      log = [];
      return out;
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      for (const done of [...pendingDelays]) done();
      await server.stop();
    },
  };
}
