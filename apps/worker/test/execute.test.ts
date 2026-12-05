import { statSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { FinishInput } from '@greenproof/api';
import { WorkerApiError, type ClaimResponse, type WorkerApi } from '../src/api-client.js';
import { loadWorkerConfig } from '../src/config.js';
import { buildRunnerArgs, RUNNER_SCRIPT, writeEnvFile } from '../src/docker.js';
import { createLogBuffer, executeRun, finishWithFallback, mapStandFailure, reportLooksSuspicious } from '../src/execute.js';

const RUN = '11111111-1111-4111-8111-111111111111';
const cfg = loadWorkerConfig({ GREENPROOF_API_URL: 'http://127.0.0.1:1', GREENPROOF_WORKER_TOKEN: 'worker-token-0123456789' });
const claim = (o: Partial<ClaimResponse> = {}): ClaimResponse => ({
  run: { id: RUN, attempt: 1, lease_until: null }, repo: { full_name: 'acme/app', installation_id: 7 },
  commit_sha: 'a'.repeat(40), ref: 'refs/heads/main', base_url: 'https://stand.test', variables: {}, secrets: {}, egress_allow: [], ...o,
});
function fakeApi(over: Partial<WorkerApi> = {}) {
  const finishes: FinishInput[] = [];
  let tokens = 0;
  const api: WorkerApi = {
    claim: async () => null,
    heartbeat: async () => true,
    finish: async (_id, _a, i) => { finishes.push(i); return true; },
    installationToken: async () => { tokens++; return { token: 'ghs_x', expiresAt: 'x' }; },
    ...over,
  };
  return { api, finishes, tokens: () => tokens };
}

describe('executeRun (без docker)', () => {
  it('без base_url — stand_unavailable, токен не запрашивается', async () => {
    const f = fakeApi();
    await executeRun(claim({ base_url: null }), { api: f.api, config: cfg });
    expect(f.tokens()).toBe(0);
    expect(f.finishes[0]).toMatchObject({ error: { code: 'stand_unavailable', message: expect.stringContaining('модель B') } });
  });

  it('токен: github_access_revoked → failed с текстом API; 409 → без finish', async () => {
    const revoked = fakeApi({ installationToken: async () => { throw new WorkerApiError(403, 'github_access_revoked', 'Доступ к репозиторию отозван: …'); } });
    await executeRun(claim(), { api: revoked.api, config: cfg });
    expect(revoked.finishes[0]).toMatchObject({ error: { code: 'github_access_revoked', message: 'Доступ к репозиторию отозван: …' } });
    const lost = fakeApi({ installationToken: async () => { throw new WorkerApiError(409, 'run_not_running', 'x'); } });
    await executeRun(claim(), { api: lost.api, config: cfg });
    expect(lost.finishes).toEqual([]);
  });

  it('клон: GitHubAccessError подмодуля и обычная ошибка; токен маскируется в сообщении', async () => {
    const f = fakeApi({ installationToken: async () => ({ token: 'ghs_SECRETTOKEN', expiresAt: 'x' }) });
    await executeRun(claim(), { api: f.api, config: cfg, clone: async () => { throw new Error('boom ghs_SECRETTOKEN'); } });
    const e = (f.finishes[0] as { error: { code: string; message: string }; log: string });
    expect(e.error.code).toBe('internal_error');
    expect(JSON.stringify(f.finishes)).not.toContain('ghs_SECRETTOKEN');
  });

  it('нет коммита и repo_missing от API — понятные коды', async () => {
    const a = fakeApi();
    await executeRun(claim({ commit_sha: null }), { api: a.api, config: cfg });
    expect(a.finishes[0]).toMatchObject({ error: { code: 'commit_missing' } });
    const b = fakeApi({ installationToken: async () => { throw new WorkerApiError(422, 'repo_missing', 'Репозиторий удалён'); } });
    await executeRun(claim(), { api: b.api, config: cfg });
    expect(b.finishes[0]).toMatchObject({ error: { code: 'repo_missing', message: 'Репозиторий удалён' } });
  });

  it('недопустимое имя переменной и запрещённый egress.allow', async () => {
    const a = fakeApi();
    await executeRun(claim({ variables: { 'BAD NAME': '1' } }), { api: a.api, config: cfg });
    expect(a.finishes[0]).toMatchObject({ error: { code: 'invalid_variable' } });
    const b = fakeApi();
    await executeRun(claim({ variables: { GREENPROOF_EGRESS_PROXY: 'x' } }), { api: b.api, config: cfg });
    expect(b.finishes[0]).toMatchObject({ error: { code: 'invalid_variable' } });
    const c = fakeApi();
    await executeRun(claim({ egress_allow: ['10.0.0.1'] }), { api: c.api, config: cfg });
    expect(c.finishes[0]).toMatchObject({ error: { code: 'invalid_egress_allow' } });
  });
});

describe('writeEnvFile', () => {
  it('0600, значения с переводом строки идут мимо файла', () => {
    const e = writeEnvFile({ A: '1', B: 'x\ny' });
    try {
      expect(statSync(e.path).mode & 0o777).toBe(0o600);
      expect(readFileSync(e.path, 'utf8')).toBe('A=1\n');
      expect(e.passThrough).toEqual({ B: 'x\ny' });
    } finally {
      e.dispose();
    }
    expect(() => statSync(e.path)).toThrow();
  });
});

describe('createLogBuffer', () => {
  it('секрет на границе обрезки не просачивается даже частично', () => {
    const secret = 'SUPERSECRETVALUE123';
    const mask = (t: string) => t.split(secret).join('***');
    const limit = 100;
    for (let pad = 0; pad < 60; pad++) {
      const b = createLogBuffer(mask, limit);
      b.append('x'.repeat(limit * 2 - 5 - pad));
      b.append(secret.slice(0, 7));
      b.append(secret.slice(7) + 'y'.repeat(pad + 150));
      const out = b.get();
      for (let i = 0; i + 8 <= secret.length; i++) expect(out).not.toContain(secret.slice(i, i + 8));
    }
  });
});

describe('mapStandFailure', () => {
  it('stand_mismatch из stderr раннера', () => {
    const r = mapStandFailure(2, 'шум\nНа https://stand.test отвечает не то приложение: /api/health вернул статус 404, ожидался 200\n');
    expect(r).toMatchObject({ code: 'stand_mismatch', message: expect.stringContaining('отвечает не то приложение') });
  });
  it('stand_unavailable как раньше', () => {
    expect(mapStandFailure(2, 'Стенд недоступен: https://x')).toMatchObject({ code: 'stand_unavailable', message: expect.stringContaining('модель B') });
  });
  it('другая ошибка — null', () => {
    expect(mapStandFailure(2, 'Ошибка конфигурации')).toBeNull();
    expect(mapStandFailure(1, 'отвечает не то приложение')).toBeNull();
  });
});

describe('reportLooksSuspicious', () => {
  const rep = (degraded: string[], baselines: string[]) => ({ degraded, tests: baselines.map((baseline) => ({ baseline })) }) as never;
  it('stand-suspect, no-junit и все красные — подозрительно', () => {
    expect(reportLooksSuspicious(rep(['stand-suspect'], ['passed']))).toBe(true);
    expect(reportLooksSuspicious(rep(['no-junit'], ['passed']))).toBe(true);
    expect(reportLooksSuspicious(rep([], ['failed', 'failed']))).toBe(true);
    expect(reportLooksSuspicious(rep([], ['passed', 'failed']))).toBe(false);
  });
});

describe('finishWithFallback (413)', () => {
  const REPORT_IN = { report: { x: 1 }, log: 'LOG' } as unknown as FinishInput;
  it('413 → повтор без журнала', async () => {
    const seen: FinishInput[] = [];
    const api = fakeApi({ finish: async (_i, _a, input) => { seen.push(input); if ('log' in input) throw new WorkerApiError(413, 'payload_too_large', 'big'); return true; } }).api;
    expect(await finishWithFallback(api, RUN, 1, REPORT_IN)).toEqual({ ok: true, sent: { report: { x: 1 } } });
    expect(seen).toHaveLength(2);
    expect(seen[1]).toEqual({ report: { x: 1 } });
  });
  it('снова 413 → завершает ошибкой report_invalid', async () => {
    const seen: FinishInput[] = [];
    const api = fakeApi({ finish: async (_i, _a, input) => { seen.push(input); if ('report' in input) throw new WorkerApiError(413, 'payload_too_large', 'big'); return true; } }).api;
    expect(await finishWithFallback(api, RUN, 1, REPORT_IN)).toEqual({ ok: true, sent: { error: { code: 'report_invalid', message: 'Отчёт слишком большой' } } });
    expect(seen).toHaveLength(3);
    expect(seen[2]).toEqual({ error: { code: 'report_invalid', message: 'Отчёт слишком большой' } });
  });
  it('другие ошибки пробрасываются, без лишних повторов', async () => {
    let n = 0;
    const api = fakeApi({ finish: async () => { n++; throw new WorkerApiError(500, 'x', 'boom'); } }).api;
    await expect(finishWithFallback(api, RUN, 1, REPORT_IN)).rejects.toThrow('boom');
    expect(n).toBe(1);
  });
});

describe('buildRunnerArgs', () => {
  const env = { path: '/tmp/e.env', passThrough: {}, dispose: () => {} };
  const base = { srcDir: '/tmp/src', envFile: env, baseUrl: 'https://pr-42.preview.example.com', network: 'net', timeoutSec: 60 };

  it('без targetFiles: скрипт и адрес стенда, как раньше (+ shift для «$@»)', () => {
    const a = buildRunnerArgs(cfg, RUN, 1, base);
    const i = a.indexOf('-c');
    expect(a.slice(i, i + 4)).toEqual(['-c', RUNNER_SCRIPT, 'sh', 'https://pr-42.preview.example.com']);
    expect(a.slice(i + 4)).toEqual([]);
    expect(a.join(' ')).toContain('greenproof run /tmp/suite --out /tmp/out --json --base-url "$base" "$@"');
  });

  it('имя файла с пробелом и ведущим «-» доходит одним аргументом; в строку -c не попадает', () => {
    const a = buildRunnerArgs(cfg, RUN, 1, { ...base, targetFiles: ['e2e/my test.spec.ts', '-weird.spec.ts', "q'uote $(x).spec.ts"] });
    const i = a.indexOf('-c');
    expect(a[i + 1]).toBe(RUNNER_SCRIPT);
    expect(a[i + 1]).not.toContain('weird');
    expect(a.slice(i + 4)).toEqual(['--target-files=e2e/my test.spec.ts', '--target-files=-weird.spec.ts', "--target-files=q'uote $(x).spec.ts"]);
  });
});

describe('claim с target_files', () => {
  it('ClaimResponse принимает target_files (null и массив)', () => {
    expect(claim({ target_files: ['a.spec.ts'] }).target_files).toEqual(['a.spec.ts']);
    expect(claim({ target_files: null }).target_files).toBeNull();
  });
});
