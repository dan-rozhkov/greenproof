import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { execCommand, matchGlob, proxyAppOptions, startProxy, type GreenproofProxy, type RequestLogEntry } from '@greenproof/engine';
import type { ExploreConfig, ForbidRule } from './config.js';
import { attachCollector, observe, type Observation, type Step } from './observe.js';
import { maskSecretValues } from './redact.js';
import { LoginError, doLogin, nameMatches, resolveStorageState } from './walk.js';

export interface Story { id: string; laws: string[]; steps: Step[]; finding?: string }

export type SkipReason = 'forbid' | 'locator-not-found' | 'timeout';
export interface PlayOptions {
  story: Story;
  baseUrl: string;
  entry: string;
  login?: ExploreConfig['login'];
  reset?: string;
  forbid: ExploreConfig['forbid'];
  secrets: string[];
  env?: Record<string, string>;
  insecureTls: boolean;
  /** Локальный режим: клиентские команды (reset, storage_state_command) видят окружение процесса. */
  inheritEnv?: boolean;
  /** `app.origins` конфига: другие порты localhost считаются приложением, а не сторонним хостом. */
  appOrigins?: 'auto' | string[];
  timeoutMs: number;
  egressProxy?: string;
  /** Каталог набора клиента: в нём выполняются `reset` и `storage_state_command`. */
  dir: string;
  /** Порт прокси движка (по умолчанию свободный). */
  proxyPort?: number;
  onObservation?: (o: Observation, i: number) => void;
}
export interface PlayResult {
  observations: Observation[];
  executed: number;
  skipped: { index: number; reason: SkipReason }[];
  proxyLog: RequestLogEntry[];
}

/** Встроенный список: что проигрыватель не нажимает и не запрашивает никогда, даже без `forbid` в конфиге. */
const BUILTIN_FORBID_NAMES = [/удалить\s+(мой\s+)?(аккаунт|профиль)/i, /delete\s+(my\s+)?(account|profile)/i];
const PAYMENT_HOSTS = /(^|\.)(stripe\.com|paypal\.com|yookassa\.ru|yoomoney\.ru|cloudpayments\.ru|tinkoff\.ru|checkout\.com|braintreegateway\.com|adyen\.com)$/i;
const LOGOUT_RE = /logout|sign.?out|выход|выйти/i;

let sharedCaDir: Promise<string> | undefined;
const caDir = (): Promise<string> => (sharedCaDir ??= mkdtemp(join(tmpdir(), 'greenproof-player-ca-')));

const oneLine = (e: unknown): string => String((e as Error)?.message ?? e).split('\n')[0]!.slice(0, 200);

export function nameForbidden(rules: ForbidRule[], role: string, names: string[]): boolean {
  if (names.some((n) => BUILTIN_FORBID_NAMES.some((re) => re.test(n)))) return true;
  if (role === 'link' && names.some((n) => LOGOUT_RE.test(n))) return true;
  return rules.some((r) => 'name' in r && r.role === role && names.some((n) => nameMatches(r.name, n)));
}

export function pathForbidden(rules: ForbidRule[], method: string, pathname: string): boolean {
  return rules.some((r) => 'path' in r && (r.method === undefined || r.method.toUpperCase() === method.toUpperCase()) && matchGlob(r.path, pathname));
}

/** Имя элемента, как его видит браузер: первая строка `ariaSnapshot` локатора (`- button "Удалить Яблоко"`). */
async function accessibleName(loc: ReturnType<Page['getByRole']>): Promise<string | undefined> {
  try {
    const snap = await loc.ariaSnapshot({ timeout: 1000 });
    const m = /^\s*-\s+\w+\s+"((?:[^"\\]|\\.)*)"/.exec(snap);
    return m ? m[1]!.replace(/\\(.)/g, '$1') : undefined;
  } catch {
    return undefined;
  }
}

/** Команда `reset` не отработала: стенд не вернуть в чистое состояние, прогон бессмысленен (CLI: код 2, не баг приложения). */
export class ResetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ResetError';
  }
}

/**
 * Проигрывает историю: reset, новый контекст, вход, entry, шаги; после каждого шага снимает наблюдение.
 * Браузер идёт через прокси движка, поэтому `proxyLog` показывает, какие запросы реально ушли на стенд.
 */
export async function playStory(o: PlayOptions): Promise<PlayResult> {
  const origin = new URL(o.baseUrl).origin;
  const baseEnv = { ...o.env, BASE_URL: o.baseUrl };
  if (o.reset) {
    const res = await execCommand(o.reset, { cwd: o.dir, env: baseEnv, timeoutMs: o.timeoutMs, secrets: o.secrets, ...(o.inheritEnv ? { inheritEnv: true } : {}) });
    if (res.timedOut || res.exitCode !== 0) throw new ResetError(`reset завершился с кодом ${res.exitCode}${res.timedOut ? ' (таймаут)' : ''}\n${res.output}`);
  }
  let storageState: string | undefined;
  if (o.login && !('form' in o.login)) {
    storageState = await resolveStorageState({ ...o, ...(o.env ? { env: o.env } : {}) });
  }

  let proxy: GreenproofProxy | undefined;
  let browser: Browser | undefined;
  try {
    proxy = await startProxy({
      upstream: o.baseUrl,
      caDir: await caDir(),
      ...(o.insecureTls ? { insecureUpstream: true } : {}),
      ...proxyAppOptions(o.appOrigins),
      ...(o.proxyPort !== undefined ? { port: o.proxyPort } : {}),
      ...(o.egressProxy ? { egressProxy: o.egressProxy } : {}),
    });
    browser = await chromium.launch({ proxy: { server: `http://127.0.0.1:${proxy.port}` } });
    const context = await browser.newContext({ ...(storageState ? { storageState } : {}), ignoreHTTPSErrors: true });
    const page = await context.newPage();
    try {
      await doLogin(page, { ...(o.login ? { login: o.login } : {}), timeoutMs: o.timeoutMs }, origin);
    } catch (e) {
      if (e instanceof LoginError) throw e;
      throw new LoginError(`Вход не удался: ${oneLine(e)}`, { cause: e });
    }

    const skipped: PlayResult['skipped'] = [];
    let current = -1;
    // Запрещённые запросы и платёжные домены не доходят даже до прокси движка.
    await context.route('**/*', async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      const blocked = PAYMENT_HOSTS.test(url.hostname) || (url.origin === origin && pathForbidden(o.forbid, req.method(), url.pathname));
      if (!blocked) return route.continue();
      if (current >= 0 && !skipped.some((s) => s.index === current && s.reason === 'forbid')) skipped.push({ index: current, reason: 'forbid' });
      return route.abort('blockedbyclient');
    });
    const collector = attachCollector(context, origin, proxyAppOptions(o.appOrigins));

    const entryUrl = new URL(o.entry, origin);
    await page.goto(entryUrl.href, { timeout: o.timeoutMs });
    await collector.idle(300, o.timeoutMs);
    await collector.settle();

    const observations: Observation[] = [];
    const firstStepMark = collector.mark();
    let executed = 0;
    const locatorWait = Math.min(o.timeoutMs, 3000);

    for (let i = 0; i < o.story.steps.length; i++) {
      const step = o.story.steps[i]!;
      current = i;
      const mark = i === 0 ? firstStepMark : collector.mark();
      let done = true;
      try {
        done = await runStep(page, step, origin, o, locatorWait, (reason) => {
          if (!skipped.some((s) => s.index === i)) skipped.push({ index: i, reason });
        });
      } catch (e) {
        skipped.push({ index: i, reason: 'timeout' });
        done = false;
      }
      if (done) executed++;
      const obs = maskSecretValues(await observe(page, collector, mark, o.timeoutMs), o.secrets);
      observations.push(obs);
      o.onObservation?.(obs, i);
    }
    await proxy.idle(2000);
    return { observations, executed, skipped: skipped.sort((a, b) => a.index - b.index), proxyLog: proxy.takeLog() };
  } finally {
    await browser?.close().catch(() => undefined);
    await proxy?.stop().catch(() => undefined);
  }
}

/** `true` — шаг исполнен; `false` — пропущен (причина передана в `skip`). */
async function runStep(
  page: Page,
  step: Step,
  origin: string,
  o: PlayOptions,
  locatorWait: number,
  skip: (reason: SkipReason) => void,
): Promise<boolean> {
  switch (step.kind) {
    case 'goto': {
      const url = new URL(step.path, origin);
      if (url.origin !== origin || pathForbidden(o.forbid, 'GET', url.pathname)) {
        skip('forbid');
        return false;
      }
      await page.goto(url.href, { timeout: o.timeoutMs });
      return true;
    }
    case 'back':
      await page.goBack({ timeout: o.timeoutMs });
      return true;
    case 'reload':
      await page.reload({ timeout: o.timeoutMs });
      return true;
    case 'wait':
      await page.waitForTimeout(Math.min(Math.max(step.ms, 0), 1000));
      return true;
    case 'click':
    case 'fill': {
      // заведомо запрещённое имя не ищем в странице вовсе
      if (nameForbidden(o.forbid, step.role, [step.name])) {
        skip('forbid');
        return false;
      }
      const loc = page.getByRole(step.role as Parameters<Page['getByRole']>[0], { name: step.name }).first();
      try {
        await loc.waitFor({ state: 'visible', timeout: locatorWait });
      } catch {
        skip('locator-not-found');
        return false;
      }
      const actual = await accessibleName(loc);
      if (actual !== undefined && nameForbidden(o.forbid, step.role, [actual])) {
        skip('forbid');
        return false;
      }
      try {
        if (step.kind === 'click') await loc.click({ timeout: o.timeoutMs });
        else await loc.fill(step.value, { timeout: o.timeoutMs });
      } catch {
        skip('timeout');
        return false;
      }
      return true;
    }
  }
}
