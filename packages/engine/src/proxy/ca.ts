import { X509Certificate, createPrivateKey } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { generateCACertificate } from 'mockttp';

async function validPair(certPath: string, keyPath: string): Promise<boolean> {
  try {
    const cert = new X509Certificate(await readFile(certPath));
    return cert.checkPrivateKey(createPrivateKey(await readFile(keyPath)));
  } catch {
    return false;
  }
}

/**
 * Возвращает ca.pem/ca.key из caDir. Существующая согласованная пара переиспользуется;
 * иначе пара генерируется во временном каталоге рядом и каталог целиком переименовывается на место.
 * Если caDir успел появиться (параллельный старт), наша пара выбрасывается.
 */
export async function ensureCa(caDir: string): Promise<{ certPath: string; keyPath: string }> {
  const certPath = join(caDir, 'ca.pem');
  const keyPath = join(caDir, 'ca.key');
  await mkdir(dirname(caDir), { recursive: true });

  for (let attempt = 0; attempt < 4; attempt++) {
    if (await validPair(certPath, keyPath)) return { certPath, keyPath };

    const { cert, key } = await generateCACertificate({
      subject: { commonName: 'greenproof CA', organizationName: 'greenproof' },
    });
    const tmp = await mkdtemp(join(dirname(caDir), `.${basename(caDir)}.tmp-`));
    try {
      await writeFile(join(tmp, 'ca.key'), key, { mode: 0o600 });
      await writeFile(join(tmp, 'ca.pem'), cert);
      await rename(tmp, caDir);
      return { certPath, keyPath };
    } catch {
      await rm(tmp, { recursive: true, force: true });
      if (await validPair(certPath, keyPath)) return { certPath, keyPath };
      // в caDir лежит битая/неполная пара: убираем её файлы и пробуем снова
      await rm(certPath, { force: true });
      await rm(keyPath, { force: true });
    }
  }
  throw new Error(`greenproof: не удалось подготовить CA в ${caDir}`);
}
