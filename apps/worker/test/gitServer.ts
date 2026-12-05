import { execFileSync, spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'protocol.file.allow=always', '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...args], { cwd, env: gitEnv, encoding: 'utf8' }).trim();
}

export interface Fixture {
  root: string;
  mainSha: string;
  prSha: string;
  appDir: string;
  cleanup(): void;
}

/** acme/app.git (с подмодулем lib → ../lib.git) и acme/lib.git. */
export function buildFixture(opts: { lfsAttributes?: boolean } = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'gp-gitfix-'));
  const work = join(root, 'work');
  mkdirSync(join(root, 'srv', 'acme'), { recursive: true });
  const lib = join(work, 'lib');
  mkdirSync(lib, { recursive: true });
  git(lib, 'init');
  writeFileSync(join(lib, 'lib.txt'), 'lib\n');
  git(lib, 'add', '.');
  git(lib, 'commit', '-m', 'lib');
  git(root, 'clone', '--bare', lib, join(root, 'srv', 'acme', 'lib.git'));

  const app = join(work, 'app');
  mkdirSync(app, { recursive: true });
  git(app, 'init');
  writeFileSync(join(app, 'README.md'), 'app\n');
  if (opts.lfsAttributes) writeFileSync(join(app, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
  git(app, 'add', '.');
  git(app, 'commit', '-m', 'app');
  git(app, 'submodule', 'add', join(root, 'srv', 'acme', 'lib.git'), 'lib');
  writeFileSync(join(app, '.gitmodules'), '[submodule "lib"]\n\tpath = lib\n\turl = ../lib.git\n');
  git(app, 'add', '.');
  git(app, 'commit', '-m', 'submodule');
  const mainSha = git(app, 'rev-parse', 'HEAD');
  git(root, 'clone', '--bare', app, join(root, 'srv', 'acme', 'app.git'));
  // коммит только под не-веточным ref (как у PR из форка)
  writeFileSync(join(app, 'pr.txt'), 'pr\n');
  git(app, 'add', '.');
  git(app, 'commit', '-m', 'pr');
  const prSha = git(app, 'rev-parse', 'HEAD');
  git(app, 'push', join(root, 'srv', 'acme', 'app.git'), 'HEAD:refs/pull/1/head');
  git(app, 'reset', '--hard', mainSha);
  for (const r of ['app', 'lib']) {
    const d = join(root, 'srv', 'acme', `${r}.git`);
    git(d, 'config', 'uploadpack.allowFilter', 'true');
    git(d, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  }
  return { root, mainSha, prSha, appDir: app, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** acme/ext.git: подмодуль lib с абсолютным URL (другой «хост»). */
export function addExternalSubmoduleRepo(fx: Fixture, libUrl: string, name = 'ext'): string {
  const dir = join(fx.root, 'work', name);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init');
  writeFileSync(join(dir, 'a.txt'), 'a\n');
  writeFileSync(join(dir, '.gitmodules'), `[submodule "lib"]\n\tpath = lib\n\turl = ${libUrl}\n`);
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'ext');
  const libSha = git(join(fx.root, 'srv', 'acme', 'lib.git'), 'rev-parse', 'HEAD');
  git(dir, 'update-index', '--add', '--cacheinfo', `160000,${libSha},lib`);
  git(dir, 'commit', '-m', 'sub');
  const sha = git(dir, 'rev-parse', 'HEAD');
  const bare = join(fx.root, 'srv', 'acme', `${name}.git`);
  git(fx.root, 'clone', '--bare', dir, bare);
  git(bare, 'config', 'uploadpack.allowFilter', 'true');
  return sha;
}

export interface GitServer {
  url: string;
  requests: string[];
  /** Authorization каждого запроса (undefined — не было). */
  auths: (string | undefined)[];
  close(): Promise<void>;
}

/** HTTP-сервер с Basic x-access-token:<token>; токен зависит от префикса пути. */
export async function startGitServer(root: string, tokens: Record<string, string | null>): Promise<GitServer> {
  const backend = join(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), 'git-http-backend');
  const requests: string[] = [];
  const auths: (string | undefined)[] = [];
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    requests.push(url.pathname);
    auths.push(req.headers.authorization);
    const prefix = Object.keys(tokens).find((p) => url.pathname.startsWith(p));
    const open = prefix !== undefined && tokens[prefix] === null;
    const expected = prefix && !open ? `Basic ${Buffer.from(`x-access-token:${tokens[prefix]}`).toString('base64')}` : null;
    if (!open && (!expected || req.headers.authorization?.replace(/^basic /i, 'Basic ') !== expected)) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="git"' }).end('unauthorized');
      return;
    }
    const cgi = spawn(backend, [], {
      env: {
        PATH: process.env.PATH ?? '',
        GIT_PROJECT_ROOT: join(root, 'srv'),
        GIT_HTTP_EXPORT_ALL: '1',
        PATH_INFO: url.pathname,
        REQUEST_METHOD: req.method ?? 'GET',
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: req.headers['content-type'] ?? '',
        CONTENT_LENGTH: '',
        HTTP_CONTENT_ENCODING: String(req.headers['content-encoding'] ?? ''),
        HTTP_GIT_PROTOCOL: String(req.headers['git-protocol'] ?? ''),
        REMOTE_USER: 'x-access-token',
        REMOTE_ADDR: '127.0.0.1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_SYSTEM: '/dev/null',
      },
    });
    req.pipe(cgi.stdin);
    cgi.stdin.on('error', () => undefined);
    let buf = Buffer.alloc(0);
    let headersDone = false;
    cgi.stdout.on('data', (chunk: Buffer) => {
      if (headersDone) { res.write(chunk); return; }
      buf = Buffer.concat([buf, chunk]);
      const i = buf.indexOf('\r\n\r\n');
      if (i < 0) return;
      headersDone = true;
      let status = 200;
      const headers: Record<string, string> = {};
      for (const line of buf.subarray(0, i).toString().split('\r\n')) {
        const [k, ...v] = line.split(':');
        if (!k) continue;
        if (k.toLowerCase() === 'status') status = parseInt(v.join(':').trim(), 10);
        else headers[k] = v.join(':').trim();
      }
      res.writeHead(status, headers);
      res.write(buf.subarray(i + 4));
    });
    cgi.stdout.on('end', () => res.end());
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    auths,
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}
