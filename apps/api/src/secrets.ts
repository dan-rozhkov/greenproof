import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { Pool } from 'pg';

export interface SecretStore {
  put(repoId: string, name: string, value: string): Promise<void>;
  getAll(repoId: string): Promise<Record<string, string>>;
  delete(repoId: string, name: string): Promise<void>;
}

export class SecretDecryptError extends Error {
  constructor(public readonly secretName: string) {
    super(`Не удалось расшифровать секрет ${secretName}: неверный мастер-ключ или повреждённые данные`);
    this.name = 'SecretDecryptError';
  }
}

/** AES-256-GCM; AAD = `${repoId}:${name}`, чтобы шифротекст нельзя было перенести в другую строку. */
export function createSecretStore(db: Pool, masterKey: Buffer): SecretStore {
  if (masterKey.length !== 32) throw new Error('Мастер-ключ секретов должен быть 32 байта (base64 в GREENPROOF_MASTER_KEY)');
  const aad = (repoId: string, name: string) => Buffer.from(`${repoId}:${name}`, 'utf8');
  return {
    async put(repoId, name, value) {
      const iv = randomBytes(12);
      const c = createCipheriv('aes-256-gcm', masterKey, iv);
      c.setAAD(aad(repoId, name));
      const ciphertext = Buffer.concat([c.update(value, 'utf8'), c.final()]);
      await db.query(
        `INSERT INTO repo_secrets (repo_id, name, ciphertext, iv, tag) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (repo_id, name) DO UPDATE SET ciphertext = EXCLUDED.ciphertext, iv = EXCLUDED.iv, tag = EXCLUDED.tag`,
        [repoId, name, ciphertext, iv, c.getAuthTag()],
      );
    },
    async getAll(repoId) {
      const r = await db.query<{ name: string; ciphertext: Buffer; iv: Buffer; tag: Buffer }>(
        'SELECT name, ciphertext, iv, tag FROM repo_secrets WHERE repo_id = $1 ORDER BY name',
        [repoId],
      );
      const out: Record<string, string> = {};
      for (const row of r.rows) {
        try {
          const d = createDecipheriv('aes-256-gcm', masterKey, row.iv);
          d.setAAD(aad(repoId, row.name));
          d.setAuthTag(row.tag);
          out[row.name] = Buffer.concat([d.update(row.ciphertext), d.final()]).toString('utf8');
        } catch {
          throw new SecretDecryptError(row.name);
        }
      }
      return out;
    },
    async delete(repoId, name) {
      await db.query('DELETE FROM repo_secrets WHERE repo_id = $1 AND name = $2', [repoId, name]);
    },
  };
}
