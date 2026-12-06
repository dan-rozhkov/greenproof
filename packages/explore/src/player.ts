import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Locator as PwLocator, type Page } from 'playwright';
import { execCommand, matchGlob, proxyAppOptions, startProxy, type GreenproofProxy, type RequestLogEntry } from '@greenproof/engine';
import type { ExploreConfig, ForbidRule } from './config.js';
import { attachCollector, observe, type Locator, type Observation, type Step } from './observe.js';
import { maskSecretValues } from './redact.js';
import { LoginError, doLogin, nameMatches, resolveStorageState } from './walk.js';

export interface Story {
  id: string;
  laws: string[];
  steps: Step[];
  finding?: string;
  /** Set on probes of relation laws: the source story and the substituted input value. */
  probe?: { law: string; of: string; value: string };
  /** Final answer of the agent that recorded the story; ignored by the player. */
  agent?: { answer: string; qa?: unknown };
}

export type SkipReason = 'forbid' | 'locator-not-found' | 'locator-ambiguous' | 'timeout';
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
export const LOGOUT_RE = /logout|sign.?out|выход|выйти/i;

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

/** Маршрут контекста: запросы по `forbid` к приложению и на платёжные домены обрываются; `onBlocked` — после каждого обрыва. */
export async function guardRoutes(context: BrowserContext, origin: string, forbid: ForbidRule[], onBlocked?: () => void): Promise<void> {
  await context.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const blocked = PAYMENT_HOSTS.test(url.hostname) || (url.origin === origin && pathForbidden(forbid, req.method(), url.pathname));
    if (!blocked) return route.continue();
    onBlocked?.();
    return route.abort('blockedbyclient');
  });
}

/** Имя элемента, как его видит браузер: первая строка `ariaSnapshot` локатора (`- button "Удалить Яблоко"`). */
async function accessibleName(loc: PwLocator): Promise<{ role?: string; name?: string } | undefined> {
  try {
    const snap = await loc.ariaSnapshot({ timeout: 1000 });
    const m = /^\s*-\s+(\w+)(?:\s+"((?:[^"\\]|\\.)*)")?/.exec(snap);
    return m ? { role: m[1]!, ...(m[2] !== undefined ? { name: m[2].replace(/\\(.)/g, '$1') } : {}) } : undefined;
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

/** Возвращает стенд в чистое состояние командой `reset` (если задана); сбой — `ResetError`. Общая для проигрывателя и записи агентом. */
export async function runReset(o: Pick<PlayOptions, 'reset' | 'baseUrl' | 'env' | 'dir' | 'timeoutMs' | 'secrets' | 'inheritEnv'>): Promise<void> {
  if (!o.reset) return;
  const res = await execCommand(o.reset, { cwd: o.dir, env: { ...o.env, BASE_URL: o.baseUrl }, timeoutMs: o.timeoutMs, secrets: o.secrets, ...(o.inheritEnv ? { inheritEnv: true } : {}) });
  if (res.timedOut || res.exitCode !== 0) throw new ResetError(`reset завершился с кодом ${res.exitCode}${res.timedOut ? ' (таймаут)' : ''}\n${res.output}`);
}

/**
 * Проигрывает историю: reset, новый контекст, вход, entry, шаги; после каждого шага снимает наблюдение.
 * Браузер идёт через прокси движка, поэтому `proxyLog` показывает, какие запросы реально ушли на стенд.
 */
export async function playStory(o: PlayOptions): Promise<PlayResult> {
  const origin = new URL(o.baseUrl).origin;
  await runReset(o);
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
    await guardRoutes(context, origin, o.forbid, () => {
      if (current >= 0 && !skipped.some((s) => s.index === current && s.reason === 'forbid')) skipped.push({ index: current, reason: 'forbid' });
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
    case 'fill':
    case 'select':
    case 'press': {
      const legacy = 'role' in step && 'name' in step ? { role: step.role, name: step.name } : undefined;
      const spec: Locator | undefined = legacy ? { kind: 'role', role: legacy.role, name: legacy.name } : 'locator' in step ? step.locator : undefined;
      // press без locator жмёт клавишу на странице
      if (!spec) {
        try {
          await page.keyboard.press((step as { key: string }).key);
        } catch {
          skip('timeout');
          return false;
        }
        return true;
      }
      // заведомо запрещённое имя не ищем в странице вовсе
      if (spec.kind === 'role' && spec.name !== undefined && nameForbidden(o.forbid, spec.role, [spec.name])) {
        skip('forbid');
        return false;
      }
      const found = await resolveLocator(page, spec, legacy !== undefined, step.kind === 'click', locatorWait);
      if (found === 'none') {
        skip('locator-not-found');
        return false;
      }
      if (found === 'ambiguous') {
        skip('locator-ambiguous');
        return false;
      }
      const actual = await accessibleName(found);
      if (actual?.name !== undefined && nameForbidden(o.forbid, spec.kind === 'role' ? spec.role : (actual.role ?? ''), [actual.name])) {
        skip('forbid');
        return false;
      }
      try {
        if (step.kind === 'click') await found.click({ timeout: o.timeoutMs });
        else if (step.kind === 'fill') await found.fill(step.value, { timeout: o.timeoutMs });
        else if (step.kind === 'select') await found.selectOption(step.value, { timeout: o.timeoutMs });
        else await found.press(step.key, { timeout: o.timeoutMs });
      } catch {
        skip('timeout');
        return false;
      }
      return true;
    }
  }
}

/** Playwright-локатор по описанию из истории. */
export function playwrightLocator(page: Page, l: Locator): PwLocator {
  switch (l.kind) {
    case 'testid': return page.getByTestId(l.value);
    case 'attr': return page.locator(`[${l.name}=${JSON.stringify(l.value)}]`);
    case 'role': return page.getByRole(l.role as Parameters<Page['getByRole']>[0], l.name !== undefined ? { name: l.name, exact: true } : {});
    case 'placeholder': return page.getByPlaceholder(l.value, { exact: true });
    case 'label': return page.getByLabel(l.value, { exact: true });
    case 'alt': return page.getByAltText(l.value, { exact: true });
    case 'text': return page.getByText(l.value, { exact: true });
    case 'title': return page.getByTitle(l.value, { exact: true });
    case 'css': return page.locator(l.value);
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Запасной поиск role-локатора из записи агента. Библиотека называет элемент по-своему: `aria-label`, иначе текст
 * внутри, иначе `title` (без `<label>` и `aria-labelledby`). Поэтому `<select>` с подписью «Период» записан с именем
 * из текста вариантов («День Неделя»), а `getByRole` по такому имени его не находит. Здесь ищется видимый элемент
 * той же роли с таким же именем по правилу библиотеки: ровно один — он, больше одного — неоднозначно.
 */
async function byAgentName(page: Page, role: string, name: string): Promise<PwLocator | 'ambiguous' | undefined> {
  const all = page.getByRole(role as Parameters<Page['getByRole']>[0]).filter({ visible: true });
  const hits = await all
    .evaluateAll((els, want) => {
      const norm = (s: string | null | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim();
      return els.flatMap((el, i) => {
        const n = norm(el.getAttribute('aria-label')) || norm(el.textContent) || norm(el.getAttribute('title'));
        return n === want ? [i] : [];
      });
    }, name)
    .catch(() => [] as number[]);
  if (hits.length === 1) return all.nth(hits[0]!);
  return hits.length > 1 ? 'ambiguous' : undefined;
}

/**
 * Ждёт до `wait` мс появления видимого элемента. Старый вид (`role`/`name`) берёт первый подходящий,
 * локатор требует ровно один. Для `option` без роли в странице (самописный список) есть запасной поиск по тексту.
 */
async function resolveLocator(page: Page, spec: Locator, legacy: boolean, click: boolean, wait: number): Promise<PwLocator | 'none' | 'ambiguous'> {
  const primary = (legacy ? page.getByRole(spec.kind === 'role' ? (spec.role as Parameters<Page['getByRole']>[0]) : 'button', { name: spec.kind === 'role' ? spec.name : undefined }) : playwrightLocator(page, spec)).filter({ visible: true });
  const fallback =
    click && spec.kind === 'role' && spec.role === 'option' && spec.name !== undefined
      ? page.locator('[role=listbox], [role=menu], .ts-dropdown, [aria-expanded=true] ~ *').getByText(spec.name, { exact: true }).filter({ visible: true })
      : undefined;
  const deadline = Date.now() + wait;
  for (;;) {
    for (const cand of fallback ? [primary, fallback] : [primary]) {
      const n = await cand.count();
      if (n === 1 || (n > 1 && legacy)) return legacy ? cand.first() : cand;
      if (n > 1) return 'ambiguous';
    }
    if (!legacy && spec.kind === 'role' && spec.name !== undefined) {
      const byName = await byAgentName(page, spec.role, spec.name);
      if (byName !== undefined) return byName;
    }
    if (Date.now() >= deadline) return 'none';
    await sleep(100);
  }
}
