import { getLocal, type CompletedRequest } from 'mockttp';
import { applyAction, type HeaderValue } from '../corruptions/apply.js';
import { matchRule } from '../corruptions/match.js';
import type { CorruptionRule } from '../corruptions/schema.js';
import { hostKey, isLoopbackHost } from '../local.js';
import { ensureCa } from './ca.js';
import { installMockttpNoiseFilter } from './mockttp-noise.js';

export interface RequestLogEntry {
  method: string;
  host: string;
  /** `hostname:port` с портом по умолчанию 80/443 (для различения хостов приложения). */
  hostKey?: string;
  path: string;
  status: number;
  corruptedBy?: string;
  contentType?: string;
  /** Хост не совпадает с upstream: поломки не применяются, derive пропускает. */
  thirdParty?: boolean;
  /** Ответ породил сам прокси (ошибка upstream, обрыв), а не стенд. */
  proxyGenerated?: boolean;
}

export interface GreenproofProxy {
  port: number;
  caCertPath: string;
  setActive(rule: CorruptionRule | null): void;
  takeLog(): RequestLogEntry[];
  /** Резолвится, когда нет запросов в полёте, или по истечении timeoutMs. */
  idle(timeoutMs?: number): Promise<void>;
  /** Сколько строк mockttp про обрыв клиента подавлено (подтверждено событием abort). */
  suppressedAborts(): number;
  stop(): Promise<void>;
}

function headerString(v: HeaderValue | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

export async function startProxy(opts: {
  upstream: string;
  port?: number;
  caDir: string;
  /** Не проверять TLS-сертификаты upstream (по умолчанию false). */
  insecureUpstream?: boolean;
  /**
   * Upstream-прокси (egress) для всего исходящего трафика движка. Сам его хост не проксируется повторно;
   * mockttp noProxy не умеет точный host:port, поэтому исключается весь хост (любой порт), без скобок IPv6.
   */
  egressProxy?: string;
  /** Заголовок доступа к стенду (gate.stand_auth): только в запросы к хосту стенда, не на сторонние. */
  standAuth?: { header: string; value: string };
  /** Дополнительные хосты приложения (app.origins): не сторонние, поломки применяются, stand_auth добавляется. */
  appOrigins?: string[];
  /** Любой loopback-хост на порту, отличном от порта прокси, считается приложением (локальный режим). */
  loopbackIsApp?: boolean;
}): Promise<GreenproofProxy> {
  const ca = await ensureCa(opts.caDir);
  const server = getLocal({ https: { certPath: ca.certPath, keyPath: ca.keyPath } });
  const upstream = new URL(opts.upstream);

  let active: CorruptionRule | null = null;
  let log: RequestLogEntry[] = [];
  const pendingDelays = new Set<() => void>();
  let stopped = false;

  /** true, если задержка отработала полностью; false, если прервана stop(). */
  const delay = (ms: number) =>
    new Promise<boolean>((resolve) => {
      if (stopped) return resolve(false);
      const done = () => {
        clearTimeout(t);
        pendingDelays.delete(done);
        resolve(!stopped);
      };
      const t = setTimeout(done, ms);
      pendingDelays.add(done);
    });

  // Состояние запроса между beforeRequest и beforeResponse.
  const inflight = new Map<
    string,
    { method: string; entryHost: string; entryKey: string; path: string; rule: CorruptionRule | null; thirdParty: boolean }
  >();

  const upstreamKey = hostKey(upstream);
  const appKeys = new Set((opts.appOrigins ?? []).map((o) => hostKey(new URL(o))));
  const upstreamPrefix = upstream.pathname.replace(/\/+$/, '');

  function classify(req: CompletedRequest, proxyPort: number) {
    const absolute = /^https?:/i.test(req.url);
    const u = new URL(req.url, `http://127.0.0.1:${proxyPort}`);
    const key = hostKey(u);
    // origin-form запрос или цель — сам прокси (никогда не пропускаем на себя)
    const self = !absolute || (isLoopbackHost(u.hostname) && key.endsWith(`:${proxyPort}`) && u.protocol === 'http:');
    const direct = self;
    const isApp =
      key === upstreamKey ||
      appKeys.has(key) ||
      (opts.loopbackIsApp === true && isLoopbackHost(u.hostname) && !key.endsWith(`:${proxyPort}`));
    const thirdParty = !direct && !isApp;
    return { u, direct, thirdParty, key: direct ? upstreamKey : key };
  }

  const egress = opts.egressProxy ? new URL(opts.egressProxy) : undefined;
  await server.forAnyRequest().thenPassThrough({
    ...(egress ? { proxyConfig: { proxyUrl: opts.egressProxy!, noProxy: [egress.hostname.replace(/^\[|\]$/g, '')] } } : {}),
    ...(opts.insecureUpstream ? { ignoreHostHttpsErrors: true } : {}),
    beforeRequest: async (req) => {
      const { u, direct, thirdParty, key } = classify(req, server.port);
      if (egress) {
        // назначение с egress-хостом на чужом порту ушло бы мимо прокси (noProxy действует на весь хост): отказ
        const dest = direct ? upstream : u;
        const bare = (h: string) => h.toLowerCase().replace(/^\[|\]$/g, '');
        if (bare(dest.hostname) === bare(egress.hostname) && (dest.port || (dest.protocol === 'https:' ? '443' : '80')) !== (egress.port || (egress.protocol === 'https:' ? '443' : '80'))) {
          log.push({ method: req.method, host: dest.host, path: u.pathname, status: 403, proxyGenerated: true });
          return { response: { statusCode: 403, body: 'greenproof: хост egress-прокси доступен только на порту прокси' } };
        }
      }
      const path = u.pathname;
      const entryHost = direct ? upstream.host : u.host;
      const rule = !thirdParty && active && matchRule(active, { method: req.method, path, host: key }) ? active : null;
      const result: { url?: string; headers?: Record<string, HeaderValue>; response?: any } = {};
      const stripName = rule && 'strip_header' in rule.action ? rule.action.strip_header.toLowerCase() : undefined;
      let stripped = false;
      if (direct) {
        // строкой: `//host/x` не должен разрешаться как protocol-relative URL
        result.url = upstream.origin + upstreamPrefix + u.pathname + u.search;
      }
      const addStandAuth = opts.standAuth !== undefined && !thirdParty;
      if (direct || stripName || addStandAuth) {
        const headers: Record<string, HeaderValue> = {};
        for (const [k, v] of Object.entries(req.headers)) {
          if (v === undefined || k.startsWith(':')) continue;
          if (stripName && k.toLowerCase() === stripName) {
            stripped = true;
            continue;
          }
          headers[k] = v as HeaderValue;
        }
        if (addStandAuth) {
          for (const k of Object.keys(headers)) if (k.toLowerCase() === opts.standAuth!.header.toLowerCase()) delete headers[k];
          headers[opts.standAuth!.header] = opts.standAuth!.value;
        }
        if (direct) {
          for (const k of Object.keys(headers)) if (k.toLowerCase() === 'host') delete headers[k];
          headers.host = upstream.host;
          // userinfo из base_url не попадает в URL, передаём его как Basic; поломка strip authorization должна его снимать
          if ((upstream.username || upstream.password) && stripName !== 'authorization' && !Object.keys(headers).some((k) => k.toLowerCase() === 'authorization')) {
            headers.authorization = `Basic ${Buffer.from(`${decodeURIComponent(upstream.username)}:${decodeURIComponent(upstream.password)}`).toString('base64')}`;
          }
        }
        result.headers = headers;
      }

      // ничего не удалили (или удалённый заголовок stand_auth тут же добавлен заново): поломка не сработала
      const standAuthRestored = addStandAuth && stripName === opts.standAuth!.header.toLowerCase();
      const effective = rule && stripName && (!stripped || standAuthRestored) ? null : rule;
      inflight.set(req.id, { method: req.method, entryHost, entryKey: key, path, rule: effective, thirdParty });

      if (rule) {
        const a = rule.action;
        if ('fail' in a || 'body' in a || 'redirect' in a) {
          const out = applyAction(a, { status: 0, headers: {}, body: Buffer.alloc(0) });
          if (out !== 'not_applicable') {
            const ct = headerString(out.headers['content-type']);
            inflight.delete(req.id);
            log.push({
              method: req.method,
              host: entryHost,
              hostKey: key,
              path,
              status: out.status,
              corruptedBy: rule.id,
              ...(ct ? { contentType: ct } : {}),
            });
            return { response: { statusCode: out.status, headers: out.headers, body: out.body } };
          }
        } else if ('delay_ms' in a) {
          if (!(await delay(a.delay_ms))) {
            inflight.delete(req.id);
            return { response: 'close' as const };
          }
        }
      }
      return result;
    },
    beforeResponse: async (res, req) => {
      const st = inflight.get(req.id);
      inflight.delete(req.id);
      const { u, direct, thirdParty, key } = classify(req, server.port);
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
        hostKey: st?.entryKey ?? key,
        path,
        status,
        ...(corrupted && rule ? { corruptedBy: rule.id } : {}),
        ...(contentType ? { contentType } : {}),
        ...((st?.thirdParty ?? thirdParty) ? { thirdParty: true } : {}),
        // ответ egress-прокси (запрет/недоступность), а не стенда: только если прокси настроен
        ...(egress && ['denied', 'unreachable'].includes(String(res.headers['x-greenproof-egress'])) ? { proxyGenerated: true } : {}),
      });
      return override;
    },
  });

  // WebSocket (HMR dev-сервера) проходит насквозь: без правила mockttp не пропускает upgrade
  await server.forAnyWebSocket().thenPassThrough({
    ...(egress ? { proxyConfig: { proxyUrl: opts.egressProxy!, noProxy: [egress.hostname.replace(/^\[|\]$/g, '')] } } : {}),
    ...(opts.insecureUpstream ? { ignoreHostHttpsErrors: true } : {}),
  });

  // Запросы без ответа от beforeResponse: ошибка upstream (mockttp сам отдаёт 502) или обрыв клиента.
  const flushLeft = (id: string, status: number) => {
    const st = inflight.get(id);
    if (!st) return;
    inflight.delete(id);
    log.push({
      method: st.method,
      host: st.entryHost,
      hostKey: st.entryKey,
      path: st.path,
      status,
      ...(st.thirdParty ? { thirdParty: true } : {}),
      proxyGenerated: true,
    });
  };
  await server.on('response', (res) => flushLeft(res.id, res.statusCode));
  const noise = installMockttpNoiseFilter();
  try {
    await server.on('abort', (req) => {
      if (!req.error) noise.noteDownstreamAbort(req.id);
      flushLeft(req.id, 0);
    });
    await server.on('rule-event', (ev) => {
      if (ev.eventType === 'passthrough-abort' && (ev.eventData as { downstreamAborted?: boolean }).downstreamAborted) {
        noise.noteDownstreamAbort(ev.requestId);
      }
    });
    await server.start(opts.port);
  } catch (e) {
    noise.release();
    throw e;
  }

  return {
    port: server.port,
    caCertPath: ca.certPath,
    setActive(rule) {
      active = rule;
    },
    async idle(timeoutMs = 2000) {
      const end = Date.now() + timeoutMs;
      while (inflight.size > 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    },
    suppressedAborts: () => noise.suppressed(),
    takeLog() {
      const out = log;
      log = [];
      return out;
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      for (const done of [...pendingDelays]) done();
      try {
        await server.stop();
      } finally {
        noise.release();
      }
    },
  };
}
