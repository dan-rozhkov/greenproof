import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { generateCACertificate } from 'mockttp';

export async function ensureCa(caDir: string): Promise<{ certPath: string; keyPath: string }> {
  await mkdir(caDir, { recursive: true });
  const { cert, key } = await generateCACertificate({ subject: { commonName: 'greenproof CA', organizationName: 'greenproof' } });
  const certPath = join(caDir, 'ca.pem');
  const keyPath = join(caDir, 'ca.key');
  await writeFile(certPath, cert);
  await writeFile(keyPath, key, { mode: 0o600 });
  return { certPath, keyPath };
}
