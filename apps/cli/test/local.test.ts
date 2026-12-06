import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { GreenproofConfig, ProbeResult, Report } from '@greenproof/engine';
import { noTrafficReasons } from '../src/check.js';
import { exploreWalkOptions, installStopHandlers, changedTestFiles, defaultBaseRef, localSummaryLines, shouldOpenReport, softStopAllowed, stopExitCode } from '../src/local.js';

const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'pipe' }).toString();
function repo(branch: string | null): string {
  const d = mkdtempSync(join(tmpdir(), 'gp-git-'));
  if (branch === null) return d;
  sh(d, 'init', '-q', '-b', branch);
  writeFileSync(join(d, 'a.spec.ts'), 'a');
  writeFileSync(join(d, 'b.spec.ts'), 'b');
  sh(d, 'add', '.');
  sh(d, 'commit', '-q', '-m', 'init');
  return d;
}

describe('defaultBaseRef', () => {
  it('main', async () => { expect(await defaultBaseRef(repo('main'))).toBe('main'); });
  it('только master', async () => { expect(await defaultBaseRef(repo('master'))).toBe('master'); });
  it('origin/HEAD приоритетнее', async () => {
    const d = repo('main');
    sh(d, 'update-ref', 'refs/remotes/origin/trunk', 'HEAD');
    sh(d, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
    expect(await defaultBaseRef(d)).toBe('origin/HEAD');
  });
  it('без веток и не git → ошибка', async () => {
    const msg = '--changed: не найдена основная ветка (origin/HEAD, main, master). Укажите --base-ref';
    await expect(defaultBaseRef(repo('dev'))).rejects.toThrow(msg);
    await expect(defaultBaseRef(repo(null))).rejects.toThrow(msg);
    const empty = mkdtempSync(join(tmpdir(), 'gp-git-'));
    sh(empty, 'init', '-q', '-b', 'main');
    await expect(defaultBaseRef(empty)).rejects.toThrow(msg);
  });
});

describe('changedTestFiles', () => {
  it('закоммиченный в ветке, изменённый и новый неотслеживаемый', async () => {
    const d = repo('main');
    sh(d, 'checkout', '-q', '-b', 'feat');
    mkdirSync(join(d, 'sub'));
    writeFileSync(join(d, 'sub/c.spec.ts'), 'c');
    sh(d, 'add', '.');
    sh(d, 'commit', '-q', '-m', 'c');
    writeFileSync(join(d, 'a.spec.ts'), 'a2');
    writeFileSync(join(d, 'new.spec.ts'), 'n');
    expect((await changedTestFiles(d, 'main')).sort()).toEqual(['a.spec.ts', 'new.spec.ts', 'sub/c.spec.ts']);
  });
  it('ничего не менялось → пусто', async () => {
    expect(await changedTestFiles(repo('main'), 'main')).toEqual([]);
  });
});

describe('shouldOpenReport', () => {
  it('только TTY без --no-open, --json и CI', () => {
    expect(shouldOpenReport({ isTTY: true, noOpen: false, json: false, ci: undefined })).toBe(true);
    expect(shouldOpenReport({ isTTY: false, noOpen: false, json: false, ci: undefined })).toBe(false);
    expect(shouldOpenReport({ isTTY: true, noOpen: true, json: false, ci: undefined })).toBe(false);
    expect(shouldOpenReport({ isTTY: true, noOpen: false, json: true, ci: undefined })).toBe(false);
    expect(shouldOpenReport({ isTTY: true, noOpen: false, json: false, ci: 'true' })).toBe(false);
  });
});

const T = (verdict: string, reason?: string) => ({ verdict, baseline: 'passed', ...(reason ? { reason } : {}) });
const rep = (o: Record<string, unknown>) => ({ local: true, config: { base_url: 'http://localhost:3000' }, degraded: [], tests: [], attempts: [], ...o }) as unknown as Report;

describe('localSummaryLines', () => {
  it('не локальный отчёт → пусто', () => {
    expect(localSummaryLines(rep({ local: undefined }))).toEqual([]);
  });
  it('шапка, повтор в baseline, дальше — explore', () => {
    const lines = localSummaryLines(rep({ app_origins_seen: ['localhost:3000', 'localhost:4000'], tests: [T('strong', 'passed-on-retry'), T('strong', 'passed-on-retry'), T('strong')] }));
    expect(lines).toEqual([
      'Локальный прогон, dev-сервер http://localhost:3000; адреса приложения: localhost:3000, localhost:4000',
      '2 тестов упали в baseline и прошли при повторе — вероятно, холодный dev-сервер',
      'Дальше: greenproof explore',
    ]);
  });
  it('сторонний loopback и catches_nothing', () => {
    const lines = localSummaryLines(rep({ degraded: ['loopback-third-party'], loopback_third_party_hosts: ['localhost:9999'], tests: [T('catches_nothing'), T('catches_nothing'), T('strong')] }));
    expect(lines).toContain('тесты ходят на localhost:9999, но они не в app.origins — поломки туда не идут');
    expect(lines.at(-1)).toBe('Дальше: откройте отчёт: 2 тестов ничего не ловят');
  });
  it('больше половины зелёных мимо прокси → первая строка', () => {
    const lines = localSummaryLines(rep({ tests: [T('unavailable', 'no-traffic-through-proxy'), T('unavailable', 'no-traffic-through-proxy'), T('strong')] }));
    expect(lines[0]).toBe('Большая часть трафика прошла мимо прокси — запустите greenproof check');
    expect(lines[1]).toMatch(/^Локальный прогон/);
  });
});


describe('stopExitCode', () => {
  it('сигнала не было → обычный выход', () => {
    expect(stopExitCode(undefined, { partial_reason: undefined })).toBeUndefined();
  });
  it('частичный по остановке → 130 / 143', () => {
    expect(stopExitCode('SIGINT', { partial_reason: 'stopped_by_user' })).toBe(130);
    expect(stopExitCode('SIGTERM', { partial_reason: 'stopped_by_user' })).toBe(143);
  });
  it('сигнал, но отчёт полный или частичный по бюджету → обычный выход', () => {
    expect(stopExitCode('SIGINT', {})).toBeUndefined();
    expect(stopExitCode('SIGINT', { partial_reason: 'budget' })).toBeUndefined();
  });
  it('прогон оборван без отчёта → 130 / 143', () => {
    expect(stopExitCode('SIGINT')).toBe(130);
    expect(stopExitCode('SIGTERM')).toBe(143);
  });
  it('жёсткий сигнал после полного отчёта → 130 / 143', () => {
    expect(stopExitCode('SIGINT', {}, true)).toBe(130);
    expect(stopExitCode('SIGTERM', {}, true)).toBe(143);
    expect(stopExitCode('SIGINT', { partial_reason: 'budget' }, true)).toBe(130);
  });
});

describe('installStopHandlers.escalate', () => {
  it('после escalate первый сигнал сразу жёсткий; без него — мягкий', () => {
    const quiet = () => { const o = console.error; console.error = () => {}; return () => { console.error = o; }; };
    const restore = quiet();
    const a = installStopHandlers();
    process.emit('SIGINT');
    expect(a.stop.aborted).toBe(true);
    expect(a.hard.aborted).toBe(false);
    a.dispose();
    const b = installStopHandlers();
    b.escalate();
    process.emit('SIGTERM');
    restore();
    expect(b.hard.aborted).toBe(true);
    expect(b.signalled()).toBe('SIGTERM');
    expect(stopExitCode(b.signalled(), { partial_reason: undefined as never }, b.hard.aborted)).toBe(143);
    b.dispose();
  });
});

describe('softStopAllowed и режим сигналов', () => {
  it('мягкая остановка: TTY или loopback', () => {
    expect(softStopAllowed({ isTTY: true, baseUrl: 'https://staging.example.com' })).toBe(true);
    expect(softStopAllowed({ isTTY: false, baseUrl: 'http://localhost:3000' })).toBe(true);
    expect(softStopAllowed({ isTTY: false, baseUrl: 'https://staging.example.com' })).toBe(false);
  });
  it('soft: false — первый SIGINT сразу жёсткий', () => {
    const o = console.error; console.error = () => {};
    const h = installStopHandlers({ soft: false });
    process.emit('SIGINT');
    console.error = o;
    expect(h.hard.aborted).toBe(true);
    expect(h.signalled()).toBe('SIGINT');
    h.dispose();
  });
  it('SIGTERM жёсткий даже при soft', () => {
    const o = console.error; console.error = () => {};
    const h = installStopHandlers({ soft: true });
    process.emit('SIGTERM');
    console.error = o;
    expect(h.hard.aborted).toBe(true);
    h.dispose();
  });
});

describe('noTrafficReasons: loopback', () => {
  const cfg = (base_url: string) => ({ run: { command: 'node t.js' }, proxy: { mode: 'both' }, app: { base_url, origins: [] } }) as unknown as GreenproofConfig;
  const probe = { hosts: [], test: undefined } as unknown as ProbeResult;
  it('0.0.0.0 — loopback: нет подсказки про «не на loopback»', () => {
    expect(noTrafficReasons(cfg('http://0.0.0.0:3000'), probe).join('|')).not.toContain('не на loopback');
    expect(noTrafficReasons(cfg('https://staging.example.com'), probe).join('|')).toContain('не на loopback');
  });
});

describe('exploreWalkOptions', () => {
  const cfg = (origins: 'auto' | string[]) =>
    ({ app: { insecure_tls: false, origins }, env: {}, run: { inherit_env: false } }) as unknown as Parameters<typeof exploreWalkOptions>[0];
  const args = { dir: '/d', baseUrl: 'http://localhost:3000', entry: '/', forbid: [], secrets: [] } as unknown as Parameters<typeof exploreWalkOptions>[1];

  it('loopback (auto): обход видит API на втором порту', () => {
    expect(exploreWalkOptions(cfg('auto'), args).app).toEqual({ loopbackIsApp: true });
  });
  it('явные app.origins передаются в обход', () => {
    expect(exploreWalkOptions(cfg(['http://localhost:4000']), args).app).toEqual({ appOrigins: ['http://localhost:4000'] });
  });
  it('хостед ([]): адресов приложения нет', () => {
    expect(exploreWalkOptions(cfg([]), args).app).toEqual({});
  });
});
