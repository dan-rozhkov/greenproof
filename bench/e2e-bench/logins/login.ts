// Вход для случаев, где `login.form` не годится: путь не меняется после входа (FreshRSS, Ghost)
// или форма не находится по общим селекторам. Повторяет test.setup их теста и пишет storageState.
// Запуск (storage_state_command): node bench/e2e-bench/logins/login.ts <app> <файл состояния>; адрес из BASE_URL.
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { chromium } from 'playwright';

type AppLogin = {
  url: string;
  user: { label: string; value: string };
  password: string;
  button: string;
  /** Признак успешного входа: ссылка с этим именем или текст. */
  done: { link: string } | { text: string };
};

const APPS: Record<string, AppLogin> = {
  freshrss: {
    url: '/i/',
    user: { label: 'Username', value: 'alice' },
    password: 'Password123!',
    button: 'Login',
    done: { link: 'Subscription management' },
  },
  'freshrss-saved': {
    url: '/i/',
    user: { label: 'Username', value: 'sam' },
    password: 'Password123!',
    button: 'Login',
    done: { link: 'Subscription management' },
  },
  'lubelogger-duplicate': {
    url: '/Login',
    user: { label: 'Username', value: 'admin' },
    password: 'Fleet-Admin-2026',
    button: 'Login',
    done: { text: 'Civic' },
  },
  ghost: {
    url: '/ghost/',
    user: { label: 'Email address', value: 'maya@northwind.test' },
    password: 'Tulip-Harbor-4821',
    button: 'Sign in →',
    done: { link: 'Tags' },
  },
  'lubelogger-supply': {
    url: '/Login',
    user: { label: 'Username', value: 'sam' },
    password: 'Sam-Garage-2026',
    button: 'Login',
    done: { text: 'Civic' },
  },
};

const [app, out] = process.argv.slice(2);
const base = process.env.BASE_URL;
const spec = app ? APPS[app] : undefined;
if (!spec || !out || !base) {
  console.error(`вызов: BASE_URL=… node login.ts <${Object.keys(APPS).join('|')}> <файл состояния>`);
  process.exit(2);
}

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.goto(new URL(spec.url, base).href, { timeout: 60_000 });
  await page.getByLabel(spec.user.label, { exact: true }).fill(spec.user.value, { timeout: 30_000 });
  await page.getByLabel('Password', { exact: true }).fill(spec.password);
  await page.getByRole('button', { name: spec.button }).click();
  const done = 'link' in spec.done ? page.getByRole('link', { name: spec.done.link }) : page.getByText(spec.done.text);
  await done.first().waitFor({ state: 'visible', timeout: 30_000 });
  const file = resolve(out);
  mkdirSync(dirname(file), { recursive: true });
  await page.context().storageState({ path: file });
} finally {
  await browser.close();
}
