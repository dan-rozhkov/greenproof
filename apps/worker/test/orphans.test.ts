import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadWorkerConfig } from '../src/config.js';
import { cleanupOrphans, createNetwork, startEgress } from '../src/docker.js';

const HOST = hostname();

/** Фейковый docker: отдаёт списки из файлов и пишет вызовы в calls.log. */
function fakeDocker(containers: string, networks: string) {
  const dir = mkdtempSync(join(tmpdir(), 'gp-fakedocker-'));
  writeFileSync(join(dir, 'ps.txt'), containers);
  writeFileSync(join(dir, 'net.txt'), networks);
  const bin = join(dir, 'docker');
  writeFileSync(bin, `#!/bin/sh
echo "$@" >> "${dir}/calls.log"
case "$1 $2" in
  "ps -a"*) cat "${dir}/ps.txt" ;;
  "network ls") cat "${dir}/net.txt" ;;
esac
exit 0
`);
  chmodSync(bin, 0o755);
  const cfg = loadWorkerConfig({ GREENPROOF_API_URL: 'http://127.0.0.1:1', GREENPROOF_WORKER_TOKEN: 'worker-token-0123456789', GREENPROOF_DOCKER_BIN: bin, GREENPROOF_WORKER_ID: 'fixed-id' });
  const calls = () => { try { return readFileSync(join(dir, 'calls.log'), 'utf8').split('\n').filter(Boolean); } catch { return []; } };
  return { cfg, calls };
}

describe('cleanupOrphans: переживает перезапуски', () => {
  it('удаляет ресурсы этого хоста с мёртвым или собственным pid; чужой живой воркер и чужой хост не трогает', async () => {
    const dead = spawnSync('true').pid!;
    const alive = 4242;
    const f = fakeDocker(
      [`c-dead ${dead}`, `c-self ${process.pid}`, `c-alive ${alive}`, `c-nopid `].join('\n') + '\n',
      [`n-dead ${dead}`, `n-alive ${alive}`].join('\n') + '\n',
    );
    await cleanupOrphans(f.cfg, (pid) => pid === alive);
    const calls = f.calls();
    // список фильтруется по метке хоста, а не по id воркера
    expect(calls.some((c) => c.startsWith('ps -a') && c.includes(`label=greenproof.host=${HOST}`))).toBe(true);
    expect(calls.some((c) => c.startsWith('network ls') && c.includes(`label=greenproof.host=${HOST}`))).toBe(true);
    const rm = calls.filter((c) => c.startsWith('rm -f')).join(' ');
    expect(rm).toContain('c-dead');
    expect(rm).toContain('c-self');
    expect(rm).toContain('c-nopid');
    expect(rm).not.toContain('c-alive');
    const nets = calls.filter((c) => c.startsWith('network rm')).join(' ');
    expect(nets).toContain('n-dead');
    expect(nets).not.toContain('n-alive');
  });

  it('реальная проверка pid: завершившийся процесс — ESRCH, считается мёртвым', async () => {
    const dead = spawnSync('true').pid!;
    const f = fakeDocker(`c-dead ${dead}\nc-me ${process.ppid}\n`, '');
    await cleanupOrphans(f.cfg);
    const rm = f.calls().filter((c) => c.startsWith('rm -f')).join(' ');
    expect(rm).toContain('c-dead');
    expect(rm).not.toContain('c-me');
  });

  it('ресурсы создаются с метками host и pid', async () => {
    const f = fakeDocker('', '');
    await createNetwork(f.cfg, 'run1', 1);
    await startEgress(f.cfg, 'run1', 1, { allow: [], trusted: [] });
    const all = f.calls().join('\n');
    expect(all.match(new RegExp(`greenproof.host=${HOST}`, 'g'))).toHaveLength(2);
    expect(all.match(new RegExp(`greenproof.pid=${process.pid}`, 'g'))).toHaveLength(2);
    expect(all).toContain('greenproof.worker=fixed-id');
  });
});
