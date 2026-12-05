import { execFileSync } from 'node:child_process';
import { hostname } from 'node:os';
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadWorkerConfig } from '../src/config.js';
import { cleanupOrphans } from '../src/docker.js';

const sh = (...a: string[]) => { try { return execFileSync('docker', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); } catch { return ''; } };
const hasDocker = sh('version', '--format', '{{.Server.Version}}') !== '';
const image = hasDocker ? sh('images', '--format', '{{.Repository}}:{{.Tag}}').split('\n').find((i) => i && !i.includes('<none>')) : undefined;

describe.skipIf(!hasDocker || !image)('cleanupOrphans на настоящем docker', () => {
  it('чужие ресурсы моложе порога переживают, при пороге 0 удаляются (и сеть, и контейнер)', async () => {
    const tag = randomBytes(4).toString('hex');
    const net = `gp-orphan-test-${tag}`;
    const ctr = `gp-orphan-test-${tag}`;
    const labels = ['--label', `greenproof.host=${hostname()}`, '--label', 'greenproof.instance=foreign-instance'];
    const cfg = loadWorkerConfig({ GREENPROOF_API_URL: 'http://127.0.0.1:1', GREENPROOF_WORKER_TOKEN: 'worker-token-0123456789' });
    try {
      sh('network', 'create', ...labels, net);
      sh('create', '--name', ctr, ...labels, image!);
      const exists = () => ({ net: sh('network', 'ls', '-q', '--filter', `name=${net}`) !== '', ctr: sh('ps', '-aq', '--filter', `name=${ctr}`) !== '' });
      expect(exists()).toEqual({ net: true, ctr: true });
      await cleanupOrphans(cfg); // порог по умолчанию — час+: ничего не удаляется
      expect(exists()).toEqual({ net: true, ctr: true });
      await cleanupOrphans(cfg, Date.now() + 5000, 0);
      expect(exists()).toEqual({ net: false, ctr: false });
    } finally {
      sh('rm', '-f', ctr);
      sh('network', 'rm', net);
    }
  }, 60_000);
});
