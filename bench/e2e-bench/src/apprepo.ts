// The app's own repository at the release a variant runs: explore reads its tests and docs as the source of truth.
// Clones live in .cache/apps/ and never enter git.
import { existsSync } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Variant } from './host.ts';
import { defaultExec, type Exec, type ManifestCase } from './source.ts';

/** Shallow clone of `c.repo.url` at the variant's ref into `<cacheDir>/apps/<app>-<ref>` (once). Undefined if the case has no repo. */
export async function ensureAppRepo(cacheDir: string, c: ManifestCase, v: Variant, exec: Exec = defaultExec): Promise<string | undefined> {
  if (!c.repo) return undefined;
  const ref = c.repo.refs[v];
  const dir = join(cacheDir, 'apps', `${c.app}-${ref.replace(/[^A-Za-z0-9._-]+/g, '_')}`);
  if (existsSync(join(dir, '.git'))) return dir;
  // Clone next to the target and rename, so an interrupted clone never looks complete.
  const tmp = `${dir}.tmp-${process.pid}`;
  await mkdir(dirname(dir), { recursive: true });
  await rm(tmp, { recursive: true, force: true });
  try {
    await exec('git', ['clone', '--quiet', '--depth', '1', '--branch', ref, c.repo.url, tmp]);
    await rename(tmp, dir);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
  return dir;
}
