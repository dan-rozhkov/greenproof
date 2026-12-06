import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ensureAppRepo } from '../src/apprepo.ts';
import type { ManifestCase } from '../src/source.ts';

const base: ManifestCase = { id: 'k', app: 'kimai', entry: '/', login: { form: { url: '/l', user: 'u', password: 'p' } }, split: 'dev', status: 'ok' };
const withRepo: ManifestCase = { ...base, repo: { url: 'https://example.test/app.git', refs: { buggy: '1.0', clean: '1.1', decoy: '1.1' } } };

describe('ensureAppRepo', () => {
  it('is undefined for a case without repo and runs nothing', async () => {
    const calls: string[][] = [];
    expect(await ensureAppRepo('/nowhere', base, 'buggy', async (_c, a) => (calls.push(a), ''))).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it('shallow-clones the ref of the variant once into apps/<app>-<ref>', async () => {
    const cache = mkdtempSync(join(tmpdir(), 'apprepo-'));
    const calls: string[][] = [];
    const exec = async (_cmd: string, args: string[]): Promise<string> => {
      calls.push(args);
      mkdirSync(join(args.at(-1)!, '.git'), { recursive: true });
      return '';
    };
    const dir = await ensureAppRepo(cache, withRepo, 'clean', exec);
    expect(dir).toBe(join(cache, 'apps', 'kimai-1.1'));
    expect(existsSync(join(dir!, '.git'))).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.slice(0, 6)).toEqual(['clone', '--quiet', '--depth', '1', '--branch', '1.1']);
    expect(await ensureAppRepo(cache, withRepo, 'decoy', exec)).toBe(dir);
    expect(calls).toHaveLength(1);
  });

  it('leaves no half clone when git fails', async () => {
    const cache = mkdtempSync(join(tmpdir(), 'apprepo-'));
    const exec = async (_cmd: string, args: string[]): Promise<string> => {
      mkdirSync(join(args.at(-1)!, 'partial'), { recursive: true });
      throw new Error('network');
    };
    await expect(ensureAppRepo(cache, withRepo, 'buggy', exec)).rejects.toThrow('network');
    expect(existsSync(join(cache, 'apps', 'kimai-1.0'))).toBe(false);
  });
});
