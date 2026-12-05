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
    close: () => new Promise((r) => server.close(() => r())),
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const m = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(url.pathname);
    if (req.method === 'POST' && m) {
      fake.tokenRequests.push(String(req.headers.authorization ?? ''));
      const inst = fake.installations.get(Number(m[1]));
      if (!inst) return void res.writeHead(404).end('{}');
      if (inst.status !== 201) return void res.writeHead(inst.status).end('{}');
      res.writeHead(201, { 'content-type': 'application/json' });
      return void res.end(JSON.stringify({ token: inst.token, expires_at: inst.expiresAt }));
    }
    const c = /^\/repos\/([^/]+\/[^/]+)\/contents\/(.+)$/.exec(url.pathname);
    if (req.method === 'GET' && c) {
      fake.lastFileRequest = { url: req.url ?? '', accept: req.headers.accept, authorization: req.headers.authorization };
      const repo = c[1]!;
      if (fake.forbiddenRepos.has(repo)) return void res.writeHead(403).end('{}');
      const body = fake.files.get(`${repo}@${url.searchParams.get('ref')}:${decodeURIComponent(c[2]!)}`);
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
