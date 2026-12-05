import { execFileSync, spawnSync } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';

const dockerAvailable = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;
const root = new URL('../../..', import.meta.url).pathname;
const tags = { runner: 'greenproof-runner:test-task8', egress: 'greenproof-egress:test-task8' };

afterAll(() => {
  if (!dockerAvailable) return;
  for (const t of Object.values(tags)) spawnSync('docker', ['rmi', '-f', t], { stdio: 'ignore' });
});

describe.skipIf(!dockerAvailable)('docker images (docker)', () => {
  it('egress image builds and denies a non-allowlisted host', { timeout: 600_000 }, () => {
    execFileSync('docker', ['build', '-f', 'docker/egress.Dockerfile', '-t', tags.egress, '.'], { cwd: root, stdio: 'pipe' });
    const name = `gp-egress-test-${process.pid}`;
    try {
      execFileSync('docker', ['run', '-d', '--name', name, '-e', 'EGRESS_ALLOW=allowed.test', '-e', 'PORT=3128', tags.egress], { stdio: 'pipe' });
      const script = "const c=require('net').connect(3128,'127.0.0.1',()=>c.write('CONNECT evil.test:443 HTTP/1.1\\r\\n\\r\\n'));c.on('data',d=>{console.log(String(d).split('\\r')[0]);process.exit(0)})";
      let out = '';
      for (let i = 0; i < 20 && !out; i++) {
        const r = spawnSync('docker', ['exec', name, 'node', '-e', script], { encoding: 'utf8' });
        out = r.stdout;
        if (!out) execFileSync('sleep', ['0.5']);
      }
      expect(out).toContain('403');
      const logs = spawnSync('docker', ['logs', name], { encoding: 'utf8' });
      expect(logs.stderr).toContain('egress запрещён: evil.test');
    } finally {
      spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore' });
    }
  });

  it('runner image builds, runs as non-root, entrypoint greenproof', { timeout: 900_000 }, () => {
    execFileSync('docker', ['build', '-f', 'docker/runner.Dockerfile', '-t', tags.runner, '.'], { cwd: root, stdio: 'pipe' });
    const cfg = JSON.parse(execFileSync('docker', ['image', 'inspect', tags.runner, '--format', '{{json .Config}}'], { encoding: 'utf8' }));
    expect(cfg.Entrypoint).toEqual(['greenproof']);
    expect(cfg.User).toBe('pwuser');
    const help = execFileSync('docker', ['run', '--rm', tags.runner, '--help'], { encoding: 'utf8' });
    expect(help).toContain('greenproof');
    const uid = execFileSync('docker', ['run', '--rm', '--entrypoint', 'id', tags.runner, '-u'], { encoding: 'utf8' }).trim();
    expect(uid).not.toBe('0');
    const w = execFileSync('docker', ['run', '--rm', '--entrypoint', 'sh', tags.runner, '-c', 'touch /work/probe && echo writable'], { encoding: 'utf8' });
    expect(w.trim()).toBe('writable');
  });
});
