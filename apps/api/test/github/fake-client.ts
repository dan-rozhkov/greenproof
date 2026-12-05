import {
  GateTooLargeError,
  GitHubPermissionError,
  type CheckRunParams,
  type GitHubClient,
} from '../../src/github/app.js';

export interface FakeCheckRun {
  id: number;
  repo: string;
  name: string;
  headSha: string;
  /** Текущее состояние (после всех обновлений). */
  current: CheckRunParams;
  /** Все тела запросов: создание и обновления по порядку. */
  history: CheckRunParams[];
}

/** Заглушки методов гейта для тестов, которым они не нужны. */
export const gateStubs: Pick<GitHubClient, 'listPullFiles' | 'listSuccessfulDeployments' | 'createCheckRun' | 'updateCheckRun'> = {
  listPullFiles: async () => { throw new Error('не используется'); },
  listSuccessfulDeployments: async () => { throw new Error('не используется'); },
  createCheckRun: async () => { throw new Error('не используется'); },
  updateCheckRun: async () => { throw new Error('не используется'); },
};

/** Фейк GitHub-клиента для сервисных тестов гейта: файлы, файлы PR, check run с историей. Реальных вызовов нет. */
export class FakeGitHubClient implements GitHubClient {
  /** `${repo}@${ref}:${path}` → содержимое */
  files = new Map<string, string>();
  /** `${repo}#${pr}` → файлы PR */
  pullFiles = new Map<string, { path: string; status: string }[]>();
  /** `${repo}@${sha}` → успешные деплои */
  deployments = new Map<string, { environment: string; url: string }[]>();
  checkRuns: FakeCheckRun[] = [];
  /** Все тела запросов к GitHub (для проверки отсутствия секретов). */
  bodies: string[] = [];
  getFileCalls: string[] = [];
  failCreateWith: Error | undefined;
  tooLarge = false;
  private nextId = 1000;

  async installationToken(): Promise<{ token: string; expiresAt: string }> {
    throw new Error('не используется');
  }
  async getFile(_installationId: number, repo: string, path: string, ref: string): Promise<string | null> {
    this.getFileCalls.push(`${repo}@${ref}:${path}`);
    return this.files.get(`${repo}@${ref}:${path}`) ?? null;
  }
  async listSuccessfulDeployments(_i: number, repo: string, sha: string) {
    return this.deployments.get(`${repo}@${sha}`) ?? [];
  }
  async listPullFiles(_i: number, repo: string, pr: number) {
    if (this.tooLarge) throw new GateTooLargeError();
    return this.pullFiles.get(`${repo}#${pr}`) ?? [];
  }
  async createCheckRun(_i: number, repo: string, p: CheckRunParams & { name: string; headSha: string }): Promise<number> {
    if (this.failCreateWith) throw this.failCreateWith;
    this.bodies.push(JSON.stringify(p));
    const { name, headSha, ...rest } = p;
    const cr: FakeCheckRun = { id: this.nextId++, repo, name, headSha, current: { ...rest }, history: [{ ...rest }] };
    this.checkRuns.push(cr);
    return cr.id;
  }
  async updateCheckRun(_i: number, repo: string, id: number, patch: CheckRunParams): Promise<void> {
    this.bodies.push(JSON.stringify(patch));
    const cr = this.checkRuns.find((c) => c.id === id && c.repo === repo);
    if (!cr) throw new Error(`нет check run ${id}`);
    cr.current = { ...cr.current, ...patch };
    cr.history.push({ ...patch });
  }
  forbidChecks(): void {
    this.failCreateWith = new GitHubPermissionError('создания проверки');
  }
}
