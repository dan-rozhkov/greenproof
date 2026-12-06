#!/usr/bin/env node
// Собирает CLI и упаковывает три пакета в архивы для установки без npm-реестра; рядом кладёт собранный браузерный агент из vendor/.
// Использование: npm run pack:local [-- <папка>]   (по умолчанию dist-local/)
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const out = resolve(process.argv[2] ?? join(root, 'dist-local'));
const workspaces = ['@greenproof/engine', '@greenproof/explore', '@greenproof/cli'];
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

console.log('Сборка…');
execFileSync(npm, ['run', 'build'], { cwd: root, stdio: 'inherit' });

for (const w of workspaces) {
  execFileSync(npm, ['pack', '-w', w, '--pack-destination', out], { cwd: root, stdio: ['ignore', 'ignore', 'inherit'] });
}

// @sideform/browser-agent не в реестре: explore ссылается на него через file:, а такая ссылка из установленного
// архива не разрешается. Архив агента ставится той же командой рядом (нужен только для explore.stories: agent).
const vendored = readdirSync(join(root, 'vendor')).filter((f) => f.endsWith('.tgz'));
for (const f of vendored) copyFileSync(join(root, 'vendor', f), join(out, f));

const files = readdirSync(out).filter((f) => f.endsWith('.tgz')).sort();
if (files.length !== workspaces.length + vendored.length) {
  console.error(`Ожидалось ${workspaces.length + vendored.length} архива, получено ${files.length}: ${files.join(', ')}`);
  process.exit(1);
}

const q = (p) => (/[\s'"]/.test(p) ? JSON.stringify(p) : p);
console.log(`\nАрхивы в ${out}:`);
for (const f of files) console.log(`  ${f}`);
console.log('\nУстановка в проект (все архивы одной командой):');
console.log(`  npm i -D ${files.map((f) => q(join(out, f))).join(' ')}`);
console.log('\nЕсли передаёте архивы файлами — положите их в проект и выполните:');
console.log(`  npm i -D ${files.map((f) => `./${f}`).join(' ')}`);
console.log('\nДальше:  npx greenproof init && npx greenproof check && npx greenproof run');
