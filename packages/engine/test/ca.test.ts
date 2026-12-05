import { X509Certificate, createPrivateKey } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ensureCa } from '../src/proxy/ca.js';

const matches = async (c: { certPath: string; keyPath: string }) =>
  new X509Certificate(await readFile(c.certPath)).checkPrivateKey(createPrivateKey(await readFile(c.keyPath)));

describe('ensureCa', () => {
  it('regenerates a mismatched pair', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gp-ca-'));
    const dir = join(root, 'ca');
    const a = await ensureCa(dir);
    const other = await ensureCa(join(root, 'other'));
    await writeFile(a.keyPath, await readFile(other.keyPath));
    expect(await matches(a)).toBe(false);
    const fixed = await ensureCa(dir);
    expect(await matches(fixed)).toBe(true);
  });

  it('succeeds when caDir holds only stray files', async () => {
    const dir = join(await mkdtemp(join(tmpdir(), 'gp-ca-')), 'ca');
    await mkdir(dir);
    await writeFile(join(dir, 'junk.tmp'), 'x');
    expect(await matches(await ensureCa(dir))).toBe(true);
  });

  it('concurrent fresh starts get one matching pair', async () => {
    const dir = join(await mkdtemp(join(tmpdir(), 'gp-ca-')), 'ca');
    const rs = await Promise.all([ensureCa(dir), ensureCa(dir), ensureCa(dir)]);
    for (const r of rs) expect(await matches(r)).toBe(true);
    expect(new Set(await Promise.all(rs.map((r) => readFile(r.certPath, 'utf8')))).size).toBe(1);
  });
});
