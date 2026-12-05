import { access } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium, type BrowserContext, type Page, type Request } from 'playwright';
import { execCommand, matchGlob, secretEnvName } from '@greenproof/engine';
import type { ExploreConfig, ForbidRule } from './config.js';

export interface WalkPage { path: string; aria: string }
export interface WalkResponse { method: string; path: string; status: number; contentType: string; json?: unknown }
export interface WalkSkip { path: string; reason: string }
export interface WalkResult { pages: WalkPage[]; responses: WalkResponse[]; skipped?: WalkSkip[] }

export interface WalkOptions {
  dir: string;
  baseUrl: string;
  entry: string;
  login?: ExploreConfig['login'];
  forbid: ExploreConfig['forbid'];
  /** Значения секретов: маскируются в выводе команды входа. */
  secrets: string[];
  /** Окружение команды набора (cfg.env с разрешёнными секретами); для storage_state_command. */
  env?: Record<string, string>;
  insecureTls: boolean;
  timeoutMs: number;
  egressProxy?: string;
}

export class LoginError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'LoginError';
  }
}

const MAX_LINKS = 5;
const MAX_JSON_BYTES = 64 * 1024;
const LOGOUT_RE = /logout|sign.?out|выход|выйти|[?&]_method=delete\b/i;
const SKIPPED_TYPES = new Set(['image', 'font', 'stylesheet', 'script', 'media']);

/** Только `secret:<имя>` берётся из секретов, остальное — литерал. */
function credential(value: string, what: string): string {
  const m = /^secret:(.+)$/.exec(value);
  if (!m) return value;
  const name = m[1]!.trim();
  const v = process.env[secretEnvName(name)];
  if (v === undefined) throw new LoginError(`Вход не удался: не задан секрет "${name}" (переменная ${secretEnvName(name)}) для ${what}`);
  return v;
}

function nameMatches(pattern: string, name: string): boolean {
  const m = /^\/(.+)\/([a-z]*)$/.exec(pattern);
  return m ? new RegExp(m[1]!, m[2]).test(name) : pattern === name;
}

function forbidden(rules: ForbidRule[], link: { pathname: string; search: string; name: string }): boolean {
  if (LOGOUT_RE.test(link.pathname + link.search) || LOGOUT_RE.test(link.name)) return true;
  return rules.some((r) => {
    if ('name' in r) return r.role === 'link' && nameMatches(r.name, link.name);
    // Переход по ссылке — GET; правило с другим методом ссылку не касается.
    return (r.method === undefined || r.method.toUpperCase() === 'GET') && matchGlob(r.path, link.pathname);
  });
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const oneLine = (e: unknown): string => String((e as Error)?.message ?? e).split('\n')[0]!.slice(0, 200);

async function doLogin(page: Page, o: WalkOptions, origin: string): Promise<void> {
  const login = o.login;
  if (!login || !('form' in login)) return;
  const { form } = login;
  const user = credential(form.user, 'form.user');
  const password = credential(form.password, 'form.password');
  const formPath = new URL(form.url, origin).pathname;
  await page.goto(new URL(form.url, origin).href, { timeout: o.timeoutMs });
  const pw = page.locator('input[type=password]').filter({ visible: true }).first();
  const owner = pw.locator('xpath=ancestor::form[1]');
  const scope = (await owner.count()) > 0 ? owner : page.locator('body');
  await scope.locator('input[type=email], input[type=text], input:not([type])').filter({ visible: true }).first().fill(user, { timeout: o.timeoutMs });
  await pw.fill(password, { timeout: o.timeoutMs });
  const submit = scope.locator('button[type=submit], input[type=submit]');
  const button = (await submit.count()) > 0 ? submit.first() : scope.locator('button').first();
  await button.click({ timeout: o.timeoutMs });
  await page.waitForURL((u) => u.pathname !== formPath, { timeout: o.timeoutMs });
  await page.waitForLoadState('networkidle', { timeout: o.timeoutMs }).catch(() => undefined);
}

/** Страница входа: при `login.form` — путь формы; иначе форма с паролем и кнопкой отправки (и путь не тот, что запрошен, либо есть поле логина). */
async function isLoginPage(page: Page, o: WalkOptions, origin: string, expectedPath: string): Promise<boolean> {
  const path = new URL(page.url()).pathname;
  if (o.login && 'form' in o.login) return path === new URL(o.login.form.url, origin).pathname;
  const forms = await page.evaluate(() => {
    const visible = (el: Element): boolean => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
    return [...document.querySelectorAll('input[type=password]')]
      .filter(visible)
      .map((pw) => {
        const f = pw.closest('form');
        if (!f) return null;
        return {
          submit: !!f.querySelector('button[type=submit], input[type=submit], button:not([type])'),
          user: [...f.querySelectorAll('input[type=email], input[type=text], input:not([type])')].some(visible),
        };
      })
      .filter((x): x is { submit: boolean; user: boolean } => x !== null);
  });
  return forms.some((f) => f.submit && (path !== expectedPath || f.user));
}

async function snapshot(page: Page, o: WalkOptions): Promise<WalkPage> {
  await page.waitForLoadState('networkidle', { timeout: o.timeoutMs }).catch(() => undefined);
  return { path: new URL(page.url()).pathname, aria: await page.locator('body').ariaSnapshot({ timeout: o.timeoutMs }) };
}

interface Sample { seq: number; method: string; path: string; status?: number; contentType: string; json?: unknown }

/** Образец на `METHOD path`: последний по порядку запросов среди 2xx с json, иначе последний с ответом. */
function pickSamples(samples: Sample[]): WalkResponse[] {
  const groups = new Map<string, Sample[]>();
  for (const s of samples) {
    if (s.status === undefined) continue;
    const k = `${s.method} ${s.path}`;
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(s);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => cmp(a, b))
    .map(([, g]) => {
      const best = g.filter((s) => s.status! >= 200 && s.status! < 300 && s.json !== undefined).at(-1) ?? g.at(-1)!;
      const r: WalkResponse = { method: best.method, path: best.path, status: best.status!, contentType: best.contentType };
      if (best.json !== undefined) r.json = best.json;
      return r;
    });
}

/** Входит в приложение и обходит `entry` и до 5 ссылок с него; собирает снимки и JSON-ответы. */
export async function walkArea(o: WalkOptions): Promise<WalkResult> {
  const origin = new URL(o.baseUrl).origin;
  let storageState: string | undefined;
  if (o.login && !('form' in o.login)) {
    try {
      if (o.login.storage_state_command) {
        const proxyEnv: Record<string, string> = o.egressProxy
          ? { HTTP_PROXY: o.egressProxy, HTTPS_PROXY: o.egressProxy, http_proxy: o.egressProxy, https_proxy: o.egressProxy }
          : {};
        const res = await execCommand(o.login.storage_state_command, {
          cwd: o.dir,
          env: { ...o.env, ...proxyEnv, BASE_URL: o.baseUrl },
          timeoutMs: o.timeoutMs,
          secrets: o.secrets,
        });
        if (res.timedOut || res.exitCode !== 0) {
          throw new Error(`storage_state_command завершилась с кодом ${res.exitCode}${res.timedOut ? ' (таймаут)' : ''}\n${res.output}`);
        }
      }
      storageState = resolve(o.dir, o.login.storage_state);
      await access(storageState);
    } catch (e) {
      throw new LoginError(`Вход не удался: ${(e as Error).message}`, { cause: e });
    }
  }

  const browser = await chromium.launch(o.egressProxy ? { proxy: { server: o.egressProxy } } : {});
  try {
    let page: Page;
    let context: BrowserContext;
    try {
      context = await browser.newContext({ ...(storageState ? { storageState } : {}), ignoreHTTPSErrors: o.insecureTls });
      page = await context.newPage();
      await doLogin(page, o, origin);
    } catch (e) {
      if (e instanceof LoginError) throw e;
      throw new LoginError(`Вход не удался: ${oneLine(e)}`, { cause: e });
    }

    // Трафик входа в результат не попадает: слушатели ставятся после него.
    const samples: Sample[] = [];
    const byReq = new Map<Request, Sample>();
    const pending: Promise<void>[] = [];
    context.on('request', (req) => {
      const url = new URL(req.url());
      if (url.origin !== origin || SKIPPED_TYPES.has(req.resourceType())) return;
      const s: Sample = { seq: samples.length, method: req.method(), path: url.pathname, contentType: '' };
      samples.push(s);
      byReq.set(req, s);
    });
    context.on('response', (resp) => {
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

    const entryUrl = new URL(o.entry, origin);
    await page.goto(entryUrl.href, { timeout: o.timeoutMs });
    const first = await snapshot(page, o);
    if (await isLoginPage(page, o, origin, entryUrl.pathname)) {
      throw new LoginError(`Вход не удался: ${o.entry} открывает страницу входа`);
    }
    const pages = new Map<string, WalkPage>([[first.path, first]]);
    const skipped: WalkSkip[] = [];

    const links = await page.$$eval('a[href]', (as) =>
      as.map((a) => ({
        href: (a as HTMLAnchorElement).href,
        name: (a.getAttribute('aria-label') ?? (a as HTMLElement).innerText ?? '').trim(),
      })),
    );
    const targets = new Set<string>();
    for (const l of links) {
      let u: URL;
      try {
        u = new URL(l.href);
      } catch {
        continue;
      }
      if (u.origin !== origin || u.pathname === entryUrl.pathname) continue;
      if (forbidden(o.forbid, { pathname: u.pathname, search: u.search, name: l.name })) continue;
      targets.add(u.pathname + u.search);
    }
    for (const href of [...targets].sort(cmp).slice(0, MAX_LINKS)) {
      const target = new URL(href, origin);
      // отдельная вкладка на ссылку: после сбоя перехода вкладка остаётся на странице ошибки и мешает следующему переходу
      const lp = await context.newPage();
      try {
        await lp.goto(target.href, { timeout: o.timeoutMs });
        const snap = await snapshot(lp, o);
        if (await isLoginPage(lp, o, origin, target.pathname)) skipped.push({ path: target.pathname, reason: 'login-page' });
        else if (!pages.has(snap.path)) pages.set(snap.path, snap);
      } catch (e) {
        skipped.push({ path: target.pathname, reason: `error: ${oneLine(e)}` });
      } finally {
        await lp.close().catch(() => undefined);
      }
    }

    await Promise.all(pending);
    return {
      pages: [...pages.values()].sort((a, b) => cmp(a.path, b.path)),
      responses: pickSamples(samples),
      skipped,
    };
  } finally {
    await browser.close();
  }
}
