import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadWorkerConfig } from '../src/config.js';
import { cleanupOrphans, createNetwork, INSTANCE_ID, startEgress } from '../src/docker.js';

const HOST = hostname();
const ago = (sec: number) => new Date(Date.now() - sec * 1000).toISOString();

/** Фейковый docker: списки id и результаты inspect берутся из файлов, вызовы пишутся в calls.log. */
function fakeDocker(o: { ps?: string; inspect?: string; nets?: string; netInspect?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'gp-fakedocker-'));
  for (const [f, v] of Object.entries({ ps: o.ps, inspect: o.inspect, nets: o.nets, netInspect: o.netInspect })) writeFileSync(join(dir, `${f}.txt`), v ?? '');
  const bin = join(dir, 'docker');
  writeFileSync(bin, `#!/bin/sh
echo "$@" >> "${dir}/calls.log"
case "$1 $2" in
  "ps -aq") cat "${dir}/ps.txt" ;;
  "inspect --format"*) cat "${dir}/inspect.txt" ;;
  "network ls") cat "${dir}/nets.txt" ;;
  "network inspect") cat "${dir}/netInspect.txt" ;;
esac
exit 0
`);
  chmodSync(bin, 0o755);
  const cfg = loadWorkerConfig({ GREENPROOF_API_URL: 'http://127.0.0.1:1', GREENPROOF_WORKER_TOKEN: 'worker-token-0123456789', GREENPROOF_DOCKER_BIN: bin, GREENPROOF_WORKER_ID: 'fixed-id', GREENPROOF_RUN_TIMEOUT_SEC: '600' });
  const calls = () => { try { return readFileSync(join(dir, 'calls.log'), 'utf8').split('\n').filter(Boolean); } catch { return []; } };
  return { cfg, calls };
}

describe('cleanupOrphans: только старые ресурсы чужого экземпляра', () => {
  // runTimeoutSec = 600 → порог 600 + 600 = 1200 с
  it('молодой контейнер живой реплики и свой переживают; старый чужой удаляется', async () => {
    const f = fakeDocker({
      ps: 'c-young\nc-old\nc-self-old\n',
      inspect: [`c-young other-instance ${ago(60)}`, `c-old other-instance ${ago(5000)}`, `c-self-old ${INSTANCE_ID} ${ago(5000)}`].join('\n') + '\n',
      nets: 'n-young\nn-old\n',
      netInspect: [`n-young other-instance ${ago(60)}`, `n-old other-instance ${ago(5000)}`].join('\n') + '\n',
    });
    await cleanupOrphans(f.cfg);
    const calls = f.calls();
    expect(calls.some((c) => c.startsWith('ps -aq') && c.includes(`label=greenproof.host=${HOST}`))).toBe(true);
    expect(calls.some((c) => c.includes('greenproof.worker='))).toBe(false); // фильтра по workerId больше нет
    const rm = calls.filter((c) => c.startsWith('rm -f')).join(' ');
    expect(rm).toContain('c-old');
    expect(rm).not.toContain('c-young');
    expect(rm).not.toContain('c-self-old');
    const nets = calls.filter((c) => c.startsWith('network rm')).join(' ');
    expect(nets).toContain('n-old');
    expect(nets).not.toContain('n-young');
  });

  it('метка без экземпляра (повреждённая) и невалидная дата не удаляются', async () => {
    const f = fakeDocker({ ps: 'c-a\nc-b\n', inspect: `c-a <no value> ${ago(5000)}\nc-b other not-a-date\n` });
    await cleanupOrphans(f.cfg);
    expect(f.calls().filter((c) => c.startsWith('rm -f'))).toEqual([]);
  });

  it('ресурсы создаются с метками host и instance', async () => {
    const f = fakeDocker();
    await createNetwork(f.cfg, 'run1', 1);
    await startEgress(f.cfg, 'run1', 1, { allow: [], trusted: [] });
    const all = f.calls().join('\n');
    expect(all.match(new RegExp(`greenproof.host=${HOST}`, 'g'))).toHaveLength(2);
    expect(all.match(new RegExp(`greenproof.instance=${INSTANCE_ID}`, 'g'))).toHaveLength(2);
  });
});
