import { Agent, request, type Dispatcher } from 'undici';
import type { GreenproofConfig } from './config.js';

export type StandCheck =
  | { ok: true }
  | { ok: false; code: 'stand_unavailable' | 'stand_mismatch'; message: string; tls?: string };

export interface StandTarget { url: URL; authorization?: string }

const TLS_ERROR = /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS|ERR_SSL|HOSTNAME_MISMATCH/;
const SNIPPET = 200;
const BODY_LIMIT = 256 * 1024;

/** Разбирает base_url для зондирования; логин/пароль из URL уходят в Authorization. */
export function parseStandTarget(raw: string): StandTarget {
  let u: URL;
  try {
    u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('protocol');
    if (u.username || u.password) {
      const authorization = `Basic ${Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64')}`;
      u.username = '';
      u.password = '';
      return { url: u, authorization };
    }
  } catch {
    throw new Error('Некорректный base_url');
  }
  return { url: u };
}

const cut = (s: string) => (s.length > SNIPPET ? `${s.slice(0, SNIPPET)}…` : s);

/**
 * Проверка стенда: достижимость и, если задан app.expect, что отвечает нужное приложение.
 * dispatcher — для egress-прокси (CLI в контейнере раннера).
 */
export async function checkStand(
  cfg: Pick<GreenproofConfig, 'app'>,
  opts: { baseUrl?: string; dispatcher?: Dispatcher } = {},
): Promise<StandCheck> {
  let target: StandTarget;
  try {
    target = parseStandTarget(opts.baseUrl ?? cfg.app.base_url);
  } catch (e) {
    return { ok: false, code: 'stand_unavailable', message: (e as Error).message };
  }
  const expect = cfg.app.expect;
  const origin = target.url.origin;
  const probeUrl = new URL(target.url);
  if (expect) {
    const [pathPart, ...q] = expect.path.split('?');
    probeUrl.pathname = probeUrl.pathname.replace(/\/+$/, '') + pathPart;
    probeUrl.search = q.length ? `?${q.join('?')}` : '';
    probeUrl.hash = '';
  }
  const own = opts.dispatcher ? undefined : new Agent({ connect: { rejectUnauthorized: !cfg.app.insecure_tls } });
  try {
    const res = await request(probeUrl, {
      method: 'GET',
      dispatcher: opts.dispatcher ?? own!,
      headers: target.authorization ? { authorization: target.authorization } : {},
      signal: AbortSignal.timeout(10_000),
    });
    // ответ самого egress-прокси (запрет/недоступность), а не стенда
    if (res.headers['x-greenproof-egress']) {
      res.body.destroy();
      return { ok: false, code: 'stand_unavailable', message: `Стенд недоступен: ${origin}` };
    }
    if (!expect) {
      res.body.destroy();
      return { ok: true };
    }
    let body = '';
    if (expect.contains !== undefined) {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const c of res.body) {
        chunks.push(c as Buffer);
        size += (c as Buffer).length;
        if (size > BODY_LIMIT) break;
      }
      res.body.destroy();
      body = Buffer.concat(chunks).toString('utf8');
    } else {
      res.body.destroy();
    }
    const statusOk = expect.status !== undefined ? res.statusCode === expect.status : res.statusCode >= 200 && res.statusCode < 300;
    if (!statusOk) {
      const want = expect.status !== undefined ? String(expect.status) : '2xx';
      return {
        ok: false,
        code: 'stand_mismatch',
        message: `На ${origin} отвечает не то приложение: ${expect.path} вернул статус ${res.statusCode}, ожидался ${want} (app.expect в greenproof.yml).`,
      };
    }
    if (expect.contains !== undefined && !body.includes(expect.contains)) {
      return {
        ok: false,
        code: 'stand_mismatch',
        message: `На ${origin} отвечает не то приложение: в ответе ${expect.path} нет подстроки "${cut(expect.contains)}" (app.expect.contains). Начало ответа: "${cut(body.replace(/\s+/g, ' ').trim())}"`,
      };
    }
    return { ok: true };
  } catch (e) {
    const err = e as { code?: string; cause?: { code?: string } };
    const code = err.code ?? err.cause?.code ?? '';
    const base = { ok: false as const, code: 'stand_unavailable' as const, message: `Стенд недоступен: ${origin}` };
    return TLS_ERROR.test(code) ? { ...base, tls: code } : base;
  } finally {
    void own?.close();
  }
}
