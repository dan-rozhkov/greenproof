import { cp, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const fixtures = fileURLToPath(new URL('.', import.meta.url));

/**
 * Копия набора-фикстуры для одного тестового файла. Vitest гоняет файлы параллельно, а движок
 * перезаписывает в папке набора reports/junit.xml: общий набор даёт чужой junit и ложные вердикты.
 * Копия лежит в fixtures/, чтобы node_modules и путь `../demo-app/...` разрешались как у оригинала.
 * @param {string} name папка набора в fixtures/
 * @returns {Promise<{ dir: string; remove(): Promise<void> }>}
 */
export async function copySuite(name) {
  const dir = await mkdtemp(join(fixtures, `.tmp-${name}-`));
  const from = join(fixtures, name);
  // Путь относительно источника: в CI репозиторий лежит в .../greenproof/greenproof/, полный путь совпал бы с шаблоном.
  await cp(from, dir, {
    recursive: true,
    filter: (src) => !/[\\/](greenproof|reports|test-results|\.auth)([\\/]|$)/.test(src.slice(from.length)),
  });
  return { dir, remove: () => rm(dir, { recursive: true, force: true }) };
}
