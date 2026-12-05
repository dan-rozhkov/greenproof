import { join, resolve } from 'node:path';
import { chromium, type Locator, type Page } from 'playwright';
import { execCommand, matchGlob, secretEnvName } from '@greenproof/engine';
import type { ExploreConfig, ForbidRule } from './config.js';

export interface WalkPage { path: string; aria: string }
export interface WalkResponse { method: string; path: string; status: number; contentType: string; json?: unknown }
export interface WalkResult { pages: WalkPage[]; responses: WalkResponse[] }

export interface WalkOptions {
  dir: string;
  baseUrl: string;
  entry: string;
  login?: ExploreConfig['login'];
  forbid: ExploreConfig['forbid'];
  /** Значения секретов: маскируются в выводе команды входа. */
  secrets: string[];
  insecureTls: boolean;
  timeoutMs: number;
  egressProxy?: string;
}

export class LoginError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LoginError';
  }
}

const MAX_LINKS = 5;
const MAX_JSON_BYTES = 64 * 1024;
const LOGOUT_RE = /logout|sign.?out|выход|выйти/i;
const SKIPPED_TYPES = new Set(['image', 'font', 'stylesheet', 'script', 'media']);

function secretValue(ref: string, what: string): string {
  const name = ref.replace(/^secret:/, '').trim();
  const v = process.env[secretEnvName(name)];
  if (v === undefined) throw new LoginError(`Вход не удался: не задан секрет "${name}" (переменная ${secretEnvName(name)}) для ${what}`);
  return v;
}

function nameMatches(pattern: string, name: string): boolean {
  const m = /^\/(.+)\/([a-z]*)$/.exec(pattern);
  return m ? new RegExp(m[1]!, m[2]).test(name) : pattern === name;
}

function forbidden(rules: ForbidRule[], link: { path: string; name: string }): boolean {
  if (LOGOUT_RE.test(link.path) || LOGOUT_RE.test(link.name)) return true;
  return rules.some((r) => {
    if ('name' in r) return r.role === 'link' && nameMatches(r.name, link.name);
    // Переход по ссылке — GET; правило с другим методом ссылку не касается.
    return (r.method === undefined || r.method.toUpperCase() === 'GET') && matchGlob(r.path, link.path);
  });
}

async function firstVisible(page: Page, selector: string): Promise<Locator> {
  return page.locator(selector).filter({ visible: true }).first();
}

async function doLogin(page: Page, o: WalkOptions, origin: string): Promise<void> {
  const login = o.login;
  if (!login || !('form' in login)) return;
  const { form } = login;
  const user = secretValue(form.user, 'form.user');
  const password = secretValue(form.password, 'form.password');
  await page.goto(new URL(form.url, origin).href, { timeout: o.timeoutMs });
  await (await firstVisible(page, 'input[type=email], input[type=text], input:not([type])')).fill(user, { timeout: o.timeoutMs });
  await (await firstVisible(page, 'input[type=password]')).fill(password, { timeout: o.timeoutMs });
  const submit = page.locator('button[type=submit]');
  const button = (await submit.count()) > 0 ? submit.first() : page.locator('form button').first();
  await Promise.all([page.waitForLoadState('load', { timeout: o.timeoutMs }).catch(() => undefined), button.click({ timeout: o.timeoutMs })]);
  await page.waitForLoadState('networkidle', { timeout: o.timeoutMs }).catch(() => undefined);
}

async function snapshot(page: Page, o: WalkOptions): Promise<WalkPage> {
  await page.waitForLoadState('networkidle', { timeout: o.timeoutMs }).catch(() => undefined);
  return { path: new URL(page.url()).pathname, aria: await page.locator('body').ariaSnapshot({ timeout: o.timeoutMs }) };
}

/** Входит в приложение и обходит `entry` и до 5 ссылок с него; собирает снимки и JSON-ответы. */
export async function walkArea(o: WalkOptions): Promise<WalkResult> {
  const origin = new URL(o.baseUrl).origin;
  let storageState: string | undefined;
  if (o.login && !('form' in o.login)) {
    if (o.login.storage_state_command) {
      const res = await execCommand(o.login.storage_state_command, {
        cwd: o.dir,
        env: { BASE_URL: o.baseUrl },
        timeoutMs: o.timeoutMs,
        secrets: o.secrets,
      });
      if (res.timedOut || res.exitCode !== 0) {
        throw new LoginError(`Вход не удался: storage_state_command завершилась с кодом ${res.exitCode}${res.timedOut ? ' (таймаут)' : ''}\n${res.output}`);
      }
    }
    storageState = resolve(join(o.dir), o.login.storage_state);
  }

  const browser = await chromium.launch(o.egressProxy ? { proxy: { server: o.egressProxy } } : {});
  try {
    const context = await browser.newContext({ ...(storageState ? { storageState } : {}), ignoreHTTPSErrors: o.insecureTls });
    const page = await context.newPage();
    const pending: Promise<void>[] = [];
    const responses = new Map<string, WalkResponse>();
    page.on('response', (resp) => {
      const req = resp.request();
      const url = new URL(resp.url());
      if (url.origin !== origin || SKIPPED_TYPES.has(req.resourceType())) return;
      pending.push(
        (async () => {
          const contentType = resp.headers()['content-type'] ?? '';
          const entry: WalkResponse = { method: req.method(), path: url.pathname, status: resp.status(), contentType };
          if (contentType.includes('json')) {
            try {
              const body = await resp.body();
              if (body.length <= MAX_JSON_BYTES) entry.json = JSON.parse(body.toString('utf8'));
            } catch {
              /* не JSON или тело недоступно — без json */
            }
          }
          const key = `${entry.method} ${entry.path}`;
          const prev = responses.get(key);
          if (!prev || (prev.json === undefined && entry.json !== undefined)) responses.set(key, entry);
        })(),
      );
    });

    await doLogin(page, o, origin);

    const entryUrl = new URL(o.entry, origin);
    await page.goto(entryUrl.href, { timeout: o.timeoutMs });
    const first = await snapshot(page, o);
    if (first.path !== entryUrl.pathname && (await page.locator('input[type=password]').count()) > 0) {
      throw new LoginError(`Вход не удался: ${o.entry} открывает страницу входа`);
    }
    const pages = new Map<string, WalkPage>([[first.path, first]]);

    const links = await page.$$eval('a[href]', (as) =>
      as.map((a) => ({
        href: (a as HTMLAnchorElement).href,
        name: (a.getAttribute('aria-label') ?? (a as HTMLElement).innerText ?? '').trim(),
      })),
    );
    const targets = new Map<string, string>();
    for (const l of links) {
      let u: URL;
      try {
        u = new URL(l.href);
      } catch {
        continue;
      }
      if (u.origin !== origin || u.pathname === entryUrl.pathname || targets.has(u.pathname)) continue;
      if (forbidden(o.forbid, { path: u.pathname, name: l.name })) continue;
      targets.set(u.pathname, u.pathname + u.search);
    }
    for (const [, href] of [...targets].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).slice(0, MAX_LINKS)) {
      await page.goto(new URL(href, origin).href, { timeout: o.timeoutMs });
      const snap = await snapshot(page, o);
      if (!pages.has(snap.path)) pages.set(snap.path, snap);
    }

    await Promise.all(pending);
    const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
    return {
      pages: [...pages.values()].sort((a, b) => cmp(a.path, b.path)),
      responses: [...responses.entries()].sort(([a], [b]) => cmp(a, b)).map(([, r]) => r),
    };
  } finally {
    await browser.close();
  }
}
