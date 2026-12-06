import { cp, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));

/**
 * Копия fixtures/<name> в `to` (без node_modules, reports и test-results), node_modules корня — симлинком.
 * Параллельные e2e не должны делить каталог фикстуры: junit.xml и .greenproof/ пишутся рядом с набором.
 */
export async function copySuite(name: string, to: string): Promise<string> {
  await cp(join(root, 'fixtures', name), to, { recursive: true, filter: (s) => !/node_modules|reports|test-results|\.greenproof/.test(s) });
  await symlink(join(root, 'node_modules'), join(to, 'node_modules'));
  return to;
}
