import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeGitHub {
  url: string;
  /** Заголовки Authorization запросов к access_tokens, по порядку. */
  tokenRequests: string[];
  installations: Map<number, { status: number; token?: string; expiresAt?: string }>;
  /** ключ `${repo}@${ref}:${path}` → содержимое */
  files: Map<string, string>;
  /** репозитории, на которые токен не даёт доступа (403) */
  forbiddenRepos: Set<string>;
  /** репозитории, видимые установке (GET /repos/{repo}); пусто = все видимы */
  repos: Set<string>;
  /** ключи `${repo}@${ref}:${path}`, отдаваемые как JSON (каталог/подмодуль) */
  jsonPaths: Set<string>;
  /** заголовки ответа на любой запрос с лимитом, статус; пока задано, отвечает всем */
  rateLimit?: { status: number; headers: Record<string, string> };
  repoRequests: number;
  /** принудительный статус для GET /repos/{repo} */
  repoStatus?: number;
  
  /** токены, которые сервер считает недействительными (401 на contents) */
  badTokens: Set<string>;
  lastFileRequest?: { url: string; accept?: string; authorization?: string };
  close(): Promise<void>;
}

export async function startFakeGitHub(): Promise<FakeGitHub> {
  const fake: FakeGitHub = {
    url: '',
    tokenRequests: [],
    installations: new Map(),
    files: new Map(),
    forbiddenRepos: new Set(),
    repos: new Set(),
    jsonPaths: new Set(),
    repoRequests: 0,
    badTokens: new Set(),
    close: () => new Promise((r) => server.close(() => r())),
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (fake.rateLimit) return void res.writeHead(fake.rateLimit.status, fake.rateLimit.headers).end('{}');
    const m = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(url.pathname);
    if (req.method === 'POST' && m) {
      fake.tokenRequests.push(String(req.headers.authorization ?? ''));
      const inst = fake.installations.get(Number(m[1]));
      if (!inst) return void res.writeHead(404).end('{}');
      if (inst.status !== 201) return void res.writeHead(inst.status).end('{}');
      res.writeHead(201, { 'content-type': 'application/json' });
      return void res.end(JSON.stringify({ token: inst.token, expires_at: inst.expiresAt }));
    }
    const rp = /^\/repos\/([^/]+\/[^/]+)$/.exec(url.pathname);
    if (req.method === 'GET' && rp) {
      fake.repoRequests++;
      const ok = fake.repos.size === 0 || fake.repos.has(rp[1]!);
      if (fake.repoStatus) return void res.writeHead(fake.repoStatus, { 'retry-after': '3' }).end('{}');
      return void res.writeHead(ok ? 200 : 404).end('{}');
    }
    const c = /^\/repos\/([^/]+\/[^/]+)\/contents\/(.+)$/.exec(url.pathname);
    if (req.method === 'GET' && c) {
      fake.lastFileRequest = { url: req.url ?? '', accept: req.headers.accept, authorization: req.headers.authorization };
      const repo = c[1]!;
      if (fake.badTokens.has(String(req.headers.authorization).replace('Bearer ', ''))) return void res.writeHead(401).end('{}');
      if (fake.forbiddenRepos.has(repo)) return void res.writeHead(403).end('{}');
      const key = `${repo}@${url.searchParams.get('ref')}:${decodeURIComponent(c[2]!)}`;
      if (fake.jsonPaths.has(key)) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return void res.end('[]');
      }
      const body = fake.files.get(key);
      if (body === undefined) return void res.writeHead(404).end('{}');
      res.writeHead(200, { 'content-type': 'application/vnd.github.raw' });
      return void res.end(body);
    }
    res.writeHead(404).end('{}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return fake;
}
