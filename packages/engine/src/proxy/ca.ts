import { existsSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { generateCACertificate } from 'mockttp';

/** Переиспользует ca.pem/ca.key из caDir, если оба есть; иначе генерирует (атомарно). */
export async function ensureCa(caDir: string): Promise<{ certPath: string; keyPath: string }> {
  await mkdir(caDir, { recursive: true });
  const certPath = join(caDir, 'ca.pem');
  const keyPath = join(caDir, 'ca.key');
  if (existsSync(certPath) && existsSync(keyPath)) return { certPath, keyPath };
  const { cert, key } = await generateCACertificate({
    subject: { commonName: 'greenproof CA', organizationName: 'greenproof' },
  });
  const suffix = `.${process.pid}.${Date.now()}.tmp`;
  await writeFile(keyPath + suffix, key, { mode: 0o600 });
  await writeFile(certPath + suffix, cert);
  await rename(keyPath + suffix, keyPath);
  await rename(certPath + suffix, certPath);
  return { certPath, keyPath };
}
