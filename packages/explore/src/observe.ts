import type { BrowserContext, Page, Request } from 'playwright';
import { hostKey, isLoopbackHost, type proxyAppOptions } from '@greenproof/engine';

/** Какие ещё адреса, кроме фронта, считаются приложением (результат `proxyAppOptions`). */
export type AppOptions = ReturnType<typeof proxyAppOptions>;

/** Шаг истории. `ms` у `wait` не больше 1000: «дважды подряд» — два `click` с `wait` 0 или 300. */
export type Locator =
  | { kind: 'testid'; value: string }
  | { kind: 'attr'; name: 'data-test' | 'data-qa'; value: string }
  | { kind: 'role'; role: string; name?: string }
  | { kind: 'placeholder' | 'label' | 'alt' | 'text' | 'title' | 'css'; value: string };

export type Step =
  | { kind: 'goto'; path: string }
  | { kind: 'click'; role: string; name: string }
  | { kind: 'click'; locator: Locator }
  | { kind: 'fill'; role: string; name: string; value: string }
  | { kind: 'fill'; locator: Locator; value: string }
  | { kind: 'select'; locator: Locator; value: string }
  | { kind: 'press'; key: string; locator?: Locator }
  | { kind: 'back' }
  | { kind: 'reload' }
  | { kind: 'wait'; ms: number };

export interface NetEntry { method: string; path: string; status: number; json?: unknown }
export interface Observation { path: string; aria: string; net: NetEntry[] }

export const MAX_JSON_BYTES = 64 * 1024;
export const MAX_ARIA_CHARS = 20_000;
export const TRUNCATED_MARK = '…[обрезано]';
export const SKIPPED_TYPES = new Set(['image', 'font', 'stylesheet', 'script', 'media']);
/** Потоки, которые не заканчиваются: тишину сети не ждут. */
const STREAM_TYPES = new Set(['eventsource', 'websocket']);
/**
 * Only a script request may be dropped from the wait after LONG_REQUEST_MS: Playwright reports a SharedWorker
 * script (Forgejo's notification channel) with a `request` event and never a response or `requestfinished`.
 * Everything else (documents, fetch/xhr, styles, images) is awaited up to the step timeout, as before:
 * cutting those made observations flaky under CI load.
 */
const MAY_HANG_TYPES = new Set(['script']);
export const LONG_REQUEST_MS = 5000;

/** Снимок экрана не длиннее лимита; обрезка помечается маркером. */
export function truncateAria(aria: string): string {
  return aria.length <= MAX_ARIA_CHARS ? aria : aria.slice(0, MAX_ARIA_CHARS) + TRUNCATED_MARK;
}

export interface Sample { seq: number; method: string; path: string; status?: number; contentType: string; json?: unknown }

export interface Collector {
  samples: Sample[];
  /** Номер, с которого `since` вернёт образцы, появившиеся после вызова. */
  mark(): number;
  /** Дожидается разбора тел ответов. */
  settle(): Promise<void>;
  /**
   * Ждёт, пока нет запросов в полёте и новых запросов не было `quietMs`; не дольше `timeoutMs`.
   * Not counted: streams (eventsource, websocket, fetch with a `text/event-stream` response) and script
   * requests older than `LONG_REQUEST_MS` (a SharedWorker script never finishes in Playwright). Everything else,
   * including slow fetch/xhr and documents, is awaited up to `timeoutMs`.
   */
  idle(quietMs: number, timeoutMs: number): Promise<void>;
  since(mark: number): Sample[];
}

/**
 * Запрос к приложению: origin фронта, адрес из `appOrigins` (сравнение по `hostKey`, как в прокси)
 * или любой loopback при `loopbackIsApp`. Без `app` — только фронт (хостед).
 */
export function isAppRequest(url: URL, origin: string, app: AppOptions = {}): boolean {
  if (url.origin === origin) return true;
  if (app.appOrigins?.some((o) => hostKey(new URL(o)) === hostKey(url))) return true;
  return app.loopbackIsApp === true && isLoopbackHost(url.hostname);
}

/** Собирает ответы приложения (JSON до 64 КБ, без картинок, шрифтов, скриптов) в браузере; один код для обхода и проигрывателя. В локальном режиме приложение включает и API на другом порту. */
export function attachCollector(context: BrowserContext, origin: string, app: AppOptions = {}): Collector {
  const samples: Sample[] = [];
  const byReq = new Map<Request, Sample>();
  const pending: Promise<void>[] = [];
  /** In-flight request -> start time; `long`: may never finish in Playwright (script). */
  const inflight = new Map<Request, { started: number; long: boolean }>();
  let lastActivity = Date.now();
  context.on('request', (req) => {
    const type = req.resourceType();
    if (!STREAM_TYPES.has(type)) inflight.set(req, { started: Date.now(), long: MAY_HANG_TYPES.has(type) });
    lastActivity = Date.now();
    const url = new URL(req.url());
    if (!isAppRequest(url, origin, app) || SKIPPED_TYPES.has(req.resourceType())) return;
    const s: Sample = { seq: samples.length, method: req.method(), path: url.pathname, contentType: '' };
    samples.push(s);
    byReq.set(req, s);
  });
  const finished = (req: Request): void => {
    if (inflight.delete(req)) lastActivity = Date.now();
  };
  context.on('requestfinished', finished);
  context.on('requestfailed', finished);
  context.on('response', (resp) => {
    // Поток событий через fetch: заголовки пришли, тело не кончится — тишину сети не держит.
    if ((resp.headers()['content-type'] ?? '').includes('text/event-stream')) inflight.delete(resp.request());
    const s = byReq.get(resp.request());
    if (!s) return;
    s.status = resp.status();
    s.contentType = resp.headers()['content-type'] ?? '';
    if (!s.contentType.includes('json')) return;
    pending.push(
      (async () => {
        try {
          const body = await resp.body();
          if (body.length <= MAX_JSON_BYTES) s.json = JSON.parse(body.toString('utf8'));
        } catch {
          /* не JSON или тело недоступно — без json */
        }
      })(),
    );
  });
  return {
    samples,
    mark: () => samples.length,
    settle: async () => {
      while (pending.length > 0) await Promise.all(pending.splice(0));
    },
    idle: async (quietMs, timeoutMs) => {
      const deadline = Date.now() + timeoutMs;
      const busy = (now: number): boolean => {
        if (now - lastActivity < quietMs) return true;
        let wait = false;
        for (const [req, r] of inflight) {
          if (!r.long || now - r.started < LONG_REQUEST_MS) wait = true;
          else inflight.delete(req); // висящий скрипт или документ больше не ждём и не храним
        }
        return wait;
      };
      while (Date.now() < deadline && busy(Date.now())) await new Promise((r) => setTimeout(r, 25));
    },
    since: (mark) => samples.slice(mark),
  };
}

/** Наблюдение по образцам шага и снимку страницы. */
export async function observe(page: Page, collector: Collector, mark: number, timeoutMs: number): Promise<Observation> {
  await collector.idle(300, timeoutMs);
  await collector.settle();
  const samples = collector.since(mark);
  const aria = await page.locator('body').ariaSnapshot({ timeout: timeoutMs }).catch(() => '');
  const net: NetEntry[] = samples
    .filter((s) => s.status !== undefined)
    .map((s) => ({ method: s.method, path: s.path, status: s.status!, ...(s.json !== undefined ? { json: s.json } : {}) }));
  return { path: new URL(page.url()).pathname, aria: truncateAria(aria), net };
}
