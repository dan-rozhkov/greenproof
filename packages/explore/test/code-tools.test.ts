import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildFileIndex, makeCodeTools, type FileIndex } from '../src/code-tools.js';

let dir: string;
let index: FileIndex;
let tools: ReturnType<typeof makeCodeTools>;

const DURATION = ['<?php', 'class Duration {', '  function parseDecimal($s) {', '    return 1;', '  }', '}'].join('\n');
const TEST_LINES = Array.from({ length: 14 }, (_, i) => `// line ${i + 1}`);
TEST_LINES[11] = 'self::parseDecimal("1.5");';
TEST_LINES[12] = 'password = hunter2';
TEST_LINES[13] = 'token value TOPSECRETVALUE here';

/** One line per secret form; `value` must never come back from read or grep. */
const SECRET_FORMS = [
  { line: '  "password": "hunter2a",', value: 'hunter2a' },
  { line: "  'DB_PASSWORD' => 'hunter2b',", value: 'hunter2b' },
  { line: 'APP_KEY=base64:QUJDREVGR0hJSktM', value: 'QUJDREVGR0hJSktM' },
  { line: 'STRIPE_SK = "sk_live_51abcdef"', value: '51abcdef' },
  { line: 'DATABASE_URL=postgres://admin:pa55wordX@db.local/app', value: 'pa55wordX' },
  { line: "const gh = 'ghp_abcdEFGH1234';", value: 'abcdEFGH1234' },
  { line: 'slack hook xoxb-1111-2222-slackval', value: 'slackval' },
  { line: 'aws id AKIAABCDEFGHIJKLMNOP here', value: 'ABCDEFGHIJKLMNOP' },
  { line: '"client_secret": "csval42"', value: 'csval42' },
  { line: 'private_key: pkval43', value: 'pkval43' },
  { line: 'ACCESS_KEY = akval44', value: 'akval44' },
  { line: 'auth: authval45', value: 'authval45' },
  { line: 'secret_token => tokval46', value: 'tokval46' },
];
const PEM = ['-----BEGIN RSA PRIVATE KEY-----', 'MIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeKLs1Pt8Qu', 'KUpRKfFLfRYC9AIKjbJTWit+CqvjWYzvQwECAwEAAQ', '-----END RSA PRIVATE KEY-----'];

async function put(rel: string, content: string | Buffer): Promise<void> {
  await mkdir(join(dir, rel, '..'), { recursive: true });
  await writeFile(join(dir, rel), content);
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'code-tools-'));
  await put('src/Utils/Duration.php', DURATION);
  await put('tests/Utils/DurationTest.php', TEST_LINES.join('\n'));
  await put('.env', 'API_KEY=abc');
  await put('config/secrets.yml', 'a: b');
  await put('.git/config', '[core]');
  await put('node_modules/x/index.js', 'x');
  await put('bin/blob.dat', Buffer.from([1, 2, 0, 3]));
  await put('big/big.txt', 'a\n'.repeat(600_000));
  await symlink('/etc', join(dir, 'link'));
  await put('many/m.txt', Array.from({ length: 250 }, () => 'needle').join('\n'));
  await put('long/l.txt', 'needle ' + 'x'.repeat(500));
  await put('huge/h.txt', Array.from({ length: 20_000 }, (_, i) => `l${i}`.padEnd(44, 'x')).join('\n'));
  await put('straddle/s.txt', 'needle ' + 'y'.repeat(290) + 'SECRETTAIL zzz');
  await put('docs/setup.md', SECRET_FORMS.map((f) => f.line).join('\n') + '\n' + PEM.join('\n') + '\nafter the key block\nauthor: Jane\n');
  await put('redos/r.txt', Array.from({ length: 20 }, () => 'aaaaaaaaaa bbbbbbbbbb cccccccccc dddddddddd eeeeeeeeee fffff').join('\n'));
  // the long line comes after the first 8 KB, so the file is not taken for minified and is indexed
  await put('wide/w.txt', [...Array.from({ length: 200 }, () => 'p'.repeat(60)), 'needle' + 'x'.repeat(2100), 'short line'].join('\n'));
  await put('pkg/deep/nested/a.test.ts', 'it()');
  index = await buildFileIndex({ root: dir });
  tools = makeCodeTools(index, ['TOPSECRETVALUE']);
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('buildFileIndex', () => {
  it('lists source files and skips secrets, vcs, vendor, binaries, symlinks and big files', () => {
    expect(index.files).toContain('src/Utils/Duration.php');
    expect(index.files).toContain('tests/Utils/DurationTest.php');
    for (const bad of ['.env', 'config/secrets.yml', '.git/config', 'node_modules/x/index.js', 'bin/blob.dat', 'big/big.txt']) {
      expect(index.files).not.toContain(bad);
    }
    expect(index.files.some((f) => f.startsWith('link'))).toBe(false);
    expect(index.capped).toBe(false);
  });

  it('resolves relative and absolute paths, rejects the rest', () => {
    expect(index.resolve('src/Utils/Duration.php')).toBe('src/Utils/Duration.php');
    expect(index.resolve(`${index.root}/src/Utils/Duration.php`)).toBe('src/Utils/Duration.php');
    expect(index.resolve('./src/Utils/../Utils/Duration.php')).toBe('src/Utils/Duration.php');
    expect(index.resolve('../outside.txt')).toBeUndefined();
    expect(index.resolve('/etc/hosts')).toBeUndefined();
    expect(index.resolve('link/hosts')).toBeUndefined();
    expect(index.resolve('.env')).toBeUndefined();
  });

  it('marks the index capped when maxFiles is hit', async () => {
    const d = await mkdtemp(join(tmpdir(), 'code-tools-cap-'));
    try {
      for (let i = 0; i < 5; i++) await writeFile(join(d, `f${i}.txt`), 'x');
      const idx = await buildFileIndex({ root: d, maxFiles: 3 });
      expect(idx.capped).toBe(true);
      expect(idx.files).toHaveLength(3);
    } finally {
      await rm(d, { recursive: true, force: true });
    }
  });
});

describe('buildFileIndex through a symlinked root', () => {
  it('honours stateFile and exclude given via the unresolved path', async () => {
    const real = await mkdtemp(join(tmpdir(), 'code-tools-real-'));
    const linkRoot = `${real}-link`;
    await symlink(real, linkRoot);
    try {
      await mkdir(join(real, 'out'), { recursive: true });
      await writeFile(join(real, 'a.txt'), 'x');
      await writeFile(join(real, 'out/o.txt'), 'x');
      await writeFile(join(real, 'auth-state.json'), '{}');
      const idx = await buildFileIndex({ root: linkRoot, stateFile: join(linkRoot, 'auth-state.json'), exclude: [join(linkRoot, 'out'), join(linkRoot, 'missing')] });
      expect(idx.files).toEqual(['a.txt']);
    } finally {
      await rm(linkRoot, { force: true });
      await rm(real, { recursive: true, force: true });
    }
  });
});

describe('read', () => {
  it('returns numbered lines', async () => {
    const r = await tools.read({ path: 'tests/Utils/DurationTest.php' });
    expect(r.blocked).toBeUndefined();
    expect(r.text).toContain('12: self::parseDecimal("1.5");');
    expect(r.text.split('\n')[0]).toBe('1: // line 1');
  });

  it('returns exactly the requested range', async () => {
    const r = await tools.read({ path: 'tests/Utils/DurationTest.php', from: 3, to: 4 });
    expect(r.text).toBe('3: // line 3\n4: // line 4');
  });

  it.each(['../outside.txt', '/etc/hosts', 'link/hosts', '.env'])('blocks %s', async (path) => {
    expect(await tools.read({ path })).toEqual({ text: 'not available', blocked: true });
  });

  it('caps at 400 lines and says where to continue', async () => {
    const r = await tools.read({ path: 'huge/h.txt' });
    const lines = r.text.split('\n');
    expect(lines.filter((l) => /^\d+: /.test(l))).toHaveLength(400);
    expect(lines[lines.length - 1]).toMatch(/more: from=401$/);
  });

  it('masks secret lines and secret values', async () => {
    const r = await tools.read({ path: 'tests/Utils/DurationTest.php', from: 13, to: 14 });
    expect(r.text).toContain('13: ');
    expect(r.text).toContain('<masked>');
    expect(r.text).not.toContain('hunter2');
    expect(r.text).not.toContain('TOPSECRETVALUE');
  });

  it('masks a secret value that is not on a secret-looking line', async () => {
    const t = makeCodeTools(index, ['parseDecimal']);
    const r = await t.read({ path: 'src/Utils/Duration.php' });
    expect(r.text).toContain('***');
    expect(r.text).not.toContain('parseDecimal');
  });
});

describe('grep', () => {
  it('finds matches as path:line: text', async () => {
    const r = await tools.grep({ pattern: 'parseDecimal' });
    expect(r.text).toContain('src/Utils/Duration.php:3:');
    expect(r.text).toContain('tests/Utils/DurationTest.php:12:');
  });

  it('searches an invalid regex literally', async () => {
    const r = await tools.grep({ pattern: '(' });
    expect(r.text).toContain('tests/Utils/DurationTest.php:12: self::parseDecimal(');
  });

  it('supports ignoreCase and a path scope', async () => {
    const r = await tools.grep({ pattern: 'PARSEDECIMAL', ignoreCase: true, path: 'src' });
    expect(r.text).toContain('src/Utils/Duration.php:3:');
    expect(r.text).not.toContain('tests/');
  });

  it('caps at 200 results', async () => {
    const r = await tools.grep({ pattern: 'needle', path: 'many' });
    const lines = r.text.split('\n');
    expect(lines).toHaveLength(201);
    expect(lines[200]).toBe('… more matches');
  });

  it('cuts long lines at 300 chars', async () => {
    const r = await tools.grep({ pattern: 'needle', path: 'long' });
    const line = r.text.split('\n')[0]!;
    expect(line.length).toBeLessThanOrEqual('long/l.txt:1: '.length + 300 + 1);
  });

  it('reports no matches', async () => {
    expect((await tools.grep({ pattern: 'zzzzqqq' })).text).toBe('no matches');
  });

  it('cannot be used as an oracle for masked values', async () => {
    expect((await tools.grep({ pattern: 'hunter' })).text).toBe('no matches');
    expect((await tools.grep({ pattern: '^password = h' })).text).toBe('no matches');
    expect((await tools.grep({ pattern: 'TOPSECRET' })).text).toBe('no matches');
  });

  it('masks a secret that straddles the 300-char cut', async () => {
    const t = makeCodeTools(index, ['SECRETTAIL']);
    const r = await t.grep({ pattern: 'needle', path: 'straddle' });
    expect(r.text).not.toContain('SECRET');
    expect(r.text).not.toContain('TAIL');
  });

  it('masks secrets in results', async () => {
    const r = await tools.grep({ pattern: 'hunter2' });
    expect(r.text).not.toContain('hunter2');
    const r2 = await tools.grep({ pattern: 'TOPSECRETVALUE' });
    expect(r2.text).not.toContain('TOPSECRETVALUE');
  });
});

describe('find', () => {
  it('matches a glob', async () => {
    expect((await tools.find({ pattern: '**/*Test.php' })).text).toContain('tests/Utils/DurationTest.php');
  });

  it('a glob without a folder matches at any depth', async () => {
    expect((await tools.find({ pattern: '*.test.ts' })).text).toBe('pkg/deep/nested/a.test.ts');
  });

  it('matches a case-insensitive substring', async () => {
    const r = await tools.find({ pattern: 'duration' });
    expect(r.text).toContain('tests/Utils/DurationTest.php');
    expect(r.text).toContain('src/Utils/Duration.php');
  });
});

describe('secret forms', () => {
  it('read masks every form and a whole PEM private key block, and keeps ordinary lines', async () => {
    const r = await tools.read({ path: 'docs/setup.md' });
    for (const f of SECRET_FORMS) expect(r.text, f.line).not.toContain(f.value);
    for (const l of PEM) expect(r.text).not.toContain(l);
    expect(r.text).toContain('after the key block');
    expect(r.text).toContain('author: Jane');
    const rows = r.text.split('\n');
    expect(rows.slice(0, SECRET_FORMS.length + PEM.length).every((l) => l.endsWith(': <masked>'))).toBe(true);
  });

  it('a read range inside the PEM block is masked too', async () => {
    const at = SECRET_FORMS.length + 2;
    const r = await tools.read({ path: 'docs/setup.md', from: at, to: at + 1 });
    expect(r.text).toBe(`${at}: <masked>\n${at + 1}: <masked>`);
  });

  it.each(SECRET_FORMS.map((f) => [f.line, f.value]))('grep cannot match or show %s', async (_line, value) => {
    expect((await tools.grep({ pattern: value!, path: 'docs' })).text).toBe('no matches');
  });

  it('grep cannot match inside a PEM block nor show it', async () => {
    expect((await tools.grep({ pattern: 'MIIBOg', path: 'docs' })).text).toBe('no matches');
    expect((await tools.grep({ pattern: 'PRIVATE KEY', path: 'docs' })).text).toBe('no matches');
    const all = (await tools.grep({ pattern: '.', path: 'docs' })).text;
    for (const f of SECRET_FORMS) expect(all).not.toContain(f.value);
    expect(all).not.toContain('KUpRKf');
    expect(all).toContain('author: Jane');
  });
});

describe('grep safety', () => {
  it('a catastrophic pattern times out with a hint instead of freezing the process', { timeout: 15_000 }, async () => {
    const t0 = Date.now();
    const r = await tools.grep({ pattern: '(\\w+\\s?)+:', path: 'redos' });
    expect(r).toEqual({ text: 'grep timed out: simplify the pattern' });
    expect(Date.now() - t0).toBeLessThan(5_000);
    // the next call works as before
    expect((await tools.grep({ pattern: 'parseDecimal', path: 'src' })).text).toContain('src/Utils/Duration.php:3:');
  });

  it('lines longer than 2000 characters are not matched', async () => {
    expect((await tools.grep({ pattern: 'needle', path: 'wide' })).text).toBe('no matches');
    expect((await tools.grep({ pattern: 'short', path: 'wide' })).text).toBe('wide/w.txt:202: short line');
  });
});

describe('read ranges', () => {
  it('a non-numeric bound or to < from is explained, not empty', async () => {
    const path = 'tests/Utils/DurationTest.php';
    expect((await tools.read({ path, from: 'abc' as never })).text).toBe('bad range: from=abc, to=undefined');
    expect((await tools.read({ path, from: 1, to: Number.NaN })).text).toBe('bad range: from=1, to=NaN');
    expect((await tools.read({ path, from: 5, to: 3 })).text).toBe('bad range: from=5, to=3');
    expect((await tools.read({ path, from: '3' as never, to: '4' as never })).text).toBe('3: // line 3\n4: // line 4');
  });
});

describe('ls', () => {
  it('lists top-level directories with file counts', async () => {
    const r = await tools.ls({});
    expect(r.text).toContain('src/ (1)');
    expect(r.text).toContain('tests/ (1)');
  });

  it('lists a subdirectory', async () => {
    const r = await tools.ls({ path: 'src' });
    expect(r.text).toContain('Utils/ (1)');
  });
});
