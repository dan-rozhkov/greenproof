// Working folder of one attempt: greenproof.yml for `explore` and the laws file helpers.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { parse, stringify } from 'yaml';
import type { ManifestCase } from './source.ts';

export type Level = 'blind' | 'hinted';
export type Mode = 'hunt' | 'regress';

export const AREA = 'case';

/** The product accepts only paths without '#': split the manifest entry into a valid entry and the original. */
export function splitEntry(entry: string): { entry: string; original?: string } {
  const i = entry.indexOf('#');
  return i < 0 ? { entry } : { entry: entry.slice(0, i), original: entry };
}

/** Command paths in the manifest are relative to the repo root; the workdir is elsewhere, so make them absolute. */
function absolutizeCommand(cmd: string, repoRoot: string): string {
  return cmd
    .split(/(\s+)/)
    .map((tok) => (/^[\w.-]+\/[^\s]*$/.test(tok) && !isAbsolute(tok) ? join(repoRoot, tok) : tok))
    .join('');
}

function buildLogin(c: ManifestCase, repoRoot: string): Record<string, unknown> {
  if ('form' in c.login) return { form: { ...c.login.form } };
  return {
    storage_state_command: absolutizeCommand(c.login.storage_state_command, repoRoot),
    storage_state: resolve(repoRoot, c.login.storage_state),
  };
}

export async function writeWorkdir(
  dir: string,
  o: { c: ManifestCase; url: string; level: Level; hints?: string; repoRoot: string; appRepo?: string },
): Promise<void> {
  const { entry, original } = splitEntry(o.c.entry);
  const area: Record<string, unknown> = { entry };
  if (o.level === 'hinted') {
    const parts = [o.hints, original ? `Full path of the entry page in the app: ${original}` : undefined].filter(
      (x): x is string => Boolean(x),
    );
    if (parts.length === 0) throw new Error(`writeWorkdir: level 'hinted' for ${o.c.id} but no hint text was given`);
    area.hints = parts.join('\n\n');
  }
  const cfg = {
    app: { base_url: o.url },
    run: { command: 'true' },
    explore: {
      areas: { [AREA]: area },
      // The app's own repository at the release under test: what a real user has, so it is set at every level.
      ...(o.appRepo !== undefined ? { repo: o.appRepo } : {}),
      login: buildLogin(o.c, o.repoRoot),
      // The $1 cap is the intended limit; the default 300k token cap cut attempts off after two stories.
      budget: { model_usd: 1, model_tokens: 20_000_000 },
    },
  };
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'greenproof.yml'), stringify(cfg));
}

/** Points an existing workdir at another base url (replay on another variant). */
export async function setBaseUrl(dir: string, url: string): Promise<void> {
  const file = join(dir, 'greenproof.yml');
  const cfg = parse(await readFile(file, 'utf8')) as { app: { base_url: string } };
  cfg.app.base_url = url;
  await writeFile(file, stringify(cfg));
}

export const lawsFile = (dir: string): string => join(dir, 'greenproof', 'laws', `${AREA}.yml`);

/** draft -> accepted in the laws file; rejected and accepted are untouched. Returns the number changed. */
export async function acceptAllDrafts(dir: string): Promise<number> {
  const file = lawsFile(dir);
  let doc: { laws?: Array<{ status?: string }> };
  try {
    doc = parse(await readFile(file, 'utf8')) as typeof doc;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw e;
  }
  let n = 0;
  for (const l of doc.laws ?? []) {
    if (l.status === 'draft') {
      l.status = 'accepted';
      n++;
    }
  }
  if (n > 0) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, stringify(doc));
  }
  return n;
}
