export interface GitHubClient {
  installationToken(installationId: number): Promise<{ token: string; expiresAt: string }>;
  /** null = 404 */
  getFile(token: string, repo: string, path: string, ref: string): Promise<string | null>;
}

export class GitHubAccessError extends Error {
  constructor(public code: 'github_access_revoked' | 'submodule_access_denied', message: string) {
    super(message);
    this.name = 'GitHubAccessError';
  }
}
