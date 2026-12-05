import { execFile, execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile, readdir } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ReportSchema } from '@greenproof/engine';
// @ts-expect-error plain ESM without types
import { startDemoApp } from '../../../fixtures/demo-app/server.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const cli = join(root, 'apps/cli/dist/cli.js');
const suite = join(root, 'fixtures/suite-playwright');

interface Res { code: number; stdout: string; stderr: string }
const run = (args: string[], env: Record<string, string> = {}): Promise<Res> =>
  new Promise((resolve) => {
    execFile('node', [cli, ...args], { env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? ((err as { code?: number }).code ?? 1) : 0;
      resolve({ code: typeof code === 'number' ? code : 1, stdout, stderr });
    });
  });

const MINIMAL_REPORT = {
  schemaVersion: 1, catalogVersion: 'x', startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:00:01.000Z', durationMs: 1000,
  config: { command: 'c', mode: 'both', base_url: 'http://127.0.0.1:1' }, degraded: [], partial: false,
  sensitivity: { status: 'available' }, budget: { limitMinutes: 60, usedMinutes: 0 },
  signals: [], tests: [], corruptions: [], attempts: [], summary: { tests: 0, harmful: 0, catchesNothing: 0, uncaughtCorruptions: [] },
};

let app: { url: string; stop(): Promise<void> };
let tmp: string;
let catalog: string;
beforeAll(async () => {
  execFileSync('npx', ['tsc', '-b'], { cwd: root, stdio: 'inherit' });
  app = await startDemoApp(0);
  tmp = await mkdtemp(join(tmpdir(), 'gp-cli-'));
  catalog = join(tmp, 'catalog.yml');
  await writeFile(catalog, '- id: api-500-plan\n  match: { method: GET, path: /api/plan }\n  action: { fail: 500 }\n');
}, 120_000);
afterAll(async () => {
  await app?.stop();
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

describe('greenproof CLI', () => {
  it('run: creates report.json and index.html, prints summary', { timeout: 300_000 }, async () => {
    const out = join(tmp, 'out');
    const r = await run(['run', suite, '--base-url', app.url, '--catalog', catalog, '--out', out]);
    expect(r.code, r.stderr).toBe(0);
    const report = ReportSchema.parse(JSON.parse(await readFile(join(out, 'report.json'), 'utf8')));
    expect(report.sensitivity.status).toBe('available');
    expect(report.corruptions.map((c) => c.id)).toEqual(['api-500-plan']);
    expect(await readFile(join(out, 'index.html'), 'utf8')).toContain('<html');
    expect(r.stdout).toMatch(/ничего не ловят/);
    expect(r.stdout).toContain(join(out, 'index.html'));
  });

  it('run --json prints the report JSON only', { timeout: 300_000 }, async () => {
    const r = await run(['run', suite, '--base-url', app.url, '--catalog', catalog, '--out', join(tmp, 'out-json'), '--json']);
    expect(r.code, r.stderr).toBe(0);
    expect(ReportSchema.safeParse(JSON.parse(r.stdout)).success).toBe(true);
  });

  it('report: re-renders HTML from JSON', async () => {
    const input = join(tmp, 'in-report.json');
    const out2 = join(tmp, 'out-re');
    await writeFile(input, JSON.stringify(MINIMAL_REPORT));
    const r = await run(['report', input, '--out', out2]);
    expect(r.code, r.stderr).toBe(0);
    expect(await readFile(join(out2, 'index.html'), 'utf8')).toContain('<html');
  });

  it('unreachable stand: exit 2, mentions model B, no run starts', async () => {
    const out = join(tmp, 'out-down');
    const r = await run(['run', suite, '--base-url', 'http://127.0.0.1:1', '--out', out]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('Стенд недоступен: http://127.0.0.1:1. Укажите доступный base_url или запустите агента в CI (модель B)');
    await expect(readdir(out)).rejects.toThrow();
  });

  it('base_url with userinfo is probed without credentials in URL', { timeout: 300_000 }, async () => {
    const u = new URL(app.url);
    u.username = 'u';
    u.password = 'p';
    const r = await run(['run', suite, '--base-url', u.href.replace(/\/$/, ''), '--catalog', catalog, '--out', join(tmp, 'out-userinfo')]);
    expect(r.stderr).not.toContain('Стенд недоступен');
  });

  it.each(['70000', ' ', '0', '12ab'])('invalid GREENPROOF_PROXY_PORT %j: exit 2', async (v) => {
    const r = await run(['run', suite, '--base-url', app.url, '--catalog', catalog, '--out', join(tmp, 'out-badport')], { GREENPROOF_PROXY_PORT: v });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('GREENPROOF_PROXY_PORT');
  });

  it('report: lists schema issues with paths', async () => {
    const bad = join(tmp, 'bad.json');
    await writeFile(bad, JSON.stringify({ ...MINIMAL_REPORT, durationMs: 'x', partial: 1 }));
    const r = await run(['report', bad, '--out', join(tmp, 'out-bad')]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('durationMs');
    expect(r.stderr).toContain('partial');
  });

  it('missing config: exit 2', async () => {
    const r = await run(['run', tmp, '--base-url', app.url]);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/greenproof\.yml/);
  });

  it('busy proxy port: report with sensitivity unavailable, exit 0', { timeout: 300_000 }, async () => {
    const srv: Server = createServer();
    await new Promise<void>((res) => srv.listen(0, res));
    const port = (srv.address() as { port: number }).port;
    try {
      const out = join(tmp, 'out-busy');
      const r = await run(['run', suite, '--base-url', app.url, '--catalog', catalog, '--out', out], { GREENPROOF_PROXY_PORT: String(port) });
      expect(r.code, r.stderr).toBe(0);
      const report = ReportSchema.parse(JSON.parse(await readFile(join(out, 'report.json'), 'utf8')));
      expect(report.sensitivity.status).toBe('unavailable');
      expect(await readFile(join(out, 'index.html'), 'utf8')).toContain('чувствительность недоступна');
    } finally {
      await new Promise((res) => srv.close(res));
    }
  });
});
