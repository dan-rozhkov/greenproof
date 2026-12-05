// Логинится в приложение и пишет storageState для Playwright (используется explore.login.storage_state_command).
import { mkdir, writeFile } from 'node:fs/promises';

const base = process.env.BASE_URL;
if (!base) {
  console.error('login-state: не задан BASE_URL');
  process.exit(2);
}
const res = await fetch(new URL('/api/login', base), { method: 'POST' });
if (!res.ok) {
  console.error(`login-state: вход не удался, статус ${res.status}`);
  process.exit(1);
}
const url = new URL(base);
const cookies = res.headers.getSetCookie().map((line) => {
  const [pair] = line.split(';');
  const i = pair.indexOf('=');
  return {
    name: pair.slice(0, i).trim(),
    value: pair.slice(i + 1).trim(),
    domain: url.hostname,
    path: '/',
    expires: -1,
    httpOnly: /httponly/i.test(line),
    secure: false,
    sameSite: 'Lax',
  };
});
await mkdir('playwright/.auth', { recursive: true });
await writeFile('playwright/.auth/user.json', JSON.stringify({ cookies, origins: [] }, null, 2));
