export interface SecretStore {
  put(repoId: string, name: string, value: string): Promise<void>;
  getAll(repoId: string): Promise<Record<string, string>>;
  delete(repoId: string, name: string): Promise<void>;
}
