import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { runCheck, type CheckOptions } from './check.js';

export interface Detected {
  framework: 'playwright' | 'cypress' | 'unknown';
  userConfig?: string;
  baseUrl?: string;
  /** Сколько разных адресов нашлось в конфиге (несколько projects); берётся первый. */
  baseUrlCandidates?: number;
  baseUrlSource: 'playwright-config' | 'cypress-config' | 'env-file' | 'probe' | 'none';
}

const DEFAULT_PORTS = [3000, 5173, 8080, 4200, 8000];
const DEFAULT_URL = 'http://localhost:3000';
const ENV_FILES = ['.env', '.env.local', '.env.development'];
const ENV_KEYS = ['BASE_URL', 'PLAYWRIGHT_BASE_URL', 'CYPRESS_BASE_URL'];
const PW_CONFIGS = ['ts', 'mts', 'js', 'mjs', 'cts', 'cjs'].map((e) => `playwright.config.${e}`);
const CY_CONFIGS = ['ts', 'mts', 'js', 'mjs', 'cts', 'cjs'].map((e) => `cypress.config.${e}`);

async function readIf(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return undefined;
  }
}

function asHttpUrl(s: string): string | undefined {
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:' ? s : undefined;
  } catch {
    return undefined;
  }
}

// Вырезает строчные и блочные комментарии вне строковых литералов, чтобы закомментированный baseURL не принимался за адрес.
function stripComments(text: string): string {
  let out = '';
  let i = 0;
  let quote = '';
  while (i < text.length) {
    const c = text[i]!;
    if (quote) {
      out += c;
      if (c === '\\' && i + 1 < text.length) out += text[++i]!;
      else if (c === quote) quote = '';
      i++;
    } else if (c === '"' || c === "'" || c === '`') {
      quote = c;
      out += c;
      i++;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 2;
      out += ' ';
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** Ищет в ТЕКСТЕ конфига `baseURL: '…'` / `baseUrl: "…"` / `process.env.X ?? '…'`; код клиента не исполняется. Возвращает все разные адреса по порядку. */
function baseUrlsFromConfigText(raw: string, key: 'baseURL' | 'baseUrl'): string[] {
  const text = stripComments(raw);
  // литерал считается адресом, только если сразу за ним конец значения (`,` `}` перевод строки); `'…' + x` не подходит
  const re = new RegExp(`\\b${key}\\s*:\\s*(?:process\\.env(?:\\.\\w+|\\[[^\\]]*\\])\\s*(?:\\?\\?|\\|\\|)\\s*)?(['"\`])([^'"\`\\n]*)\\1\\s*(?=[,}\\r\\n]|$)`, 'g');
  const found: string[] = [];
  for (const m of text.matchAll(re)) {
    if (m[2]!.includes('${')) continue; // шаблонный литерал с подстановкой
    const url = asHttpUrl(m[2]!);
    if (url && !found.includes(url)) found.push(url);
  }
  return found;
}

function baseUrlFromEnvText(text: string): string | undefined {
  const found = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Z_]+)\s*=\s*(.*?)\s*$/.exec(raw);
    if (!m || !ENV_KEYS.includes(m[1]!)) continue;
    found.set(m[1]!, m[2]!.replace(/^(['"])(.*)\1$/, '$2'));
  }
  for (const k of ENV_KEYS) {
    const u = found.get(k) && asHttpUrl(found.get(k)!);
    if (u) return u;
  }
  return undefined;
}

function probePort(port: number): Promise<boolean> {
  return new Promise((res) => {
    const req = request({ host: 'localhost', port, path: '/', method: 'GET', timeout: 500 }, (r) => {
      r.resume();
      res(true);
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => res(false));
    req.end();
  });
}

export async function detectProject(dir: string, o: { probePorts?: number[] } = {}): Promise<Detected> {
  const pkgText = await readIf(join(dir, 'package.json'));
  let deps: Record<string, unknown> = {};
  if (pkgText) {
    try {
      const p = JSON.parse(pkgText) as { dependencies?: Record<string, unknown>; devDependencies?: Record<string, unknown> };
      deps = { ...p.dependencies, ...p.devDependencies };
    } catch {
      // битый package.json: определяем по конфигам
    }
  }
  const pwConfig = PW_CONFIGS.find((f) => existsSync(join(dir, f)));
  const cyConfig = CY_CONFIGS.find((f) => existsSync(join(dir, f)));
  const framework: Detected['framework'] = pwConfig || '@playwright/test' in deps || 'playwright' in deps ? 'playwright' : cyConfig || 'cypress' in deps ? 'cypress' : 'unknown';
  const userConfig = framework === 'playwright' ? pwConfig : framework === 'cypress' ? cyConfig : undefined;
  const out: Detected = { framework, baseUrlSource: 'none', ...(userConfig ? { userConfig } : {}) };

  if (userConfig) {
    const text = await readIf(join(dir, userConfig));
    const urls = text ? baseUrlsFromConfigText(text, framework === 'playwright' ? 'baseURL' : 'baseUrl') : [];
    if (urls.length > 0) return { ...out, baseUrl: urls[0]!, baseUrlCandidates: urls.length, baseUrlSource: framework === 'playwright' ? 'playwright-config' : 'cypress-config' };
  }
  for (const f of ENV_FILES) {
    const text = await readIf(join(dir, f));
    const url = text && baseUrlFromEnvText(text);
    if (url) return { ...out, baseUrl: url, baseUrlSource: 'env-file' };
  }
  const ports = o.probePorts ?? DEFAULT_PORTS;
  const alive = await Promise.all(ports.map(probePort));
  const i = alive.indexOf(true);
  if (i >= 0) return { ...out, baseUrl: `http://localhost:${ports[i]}`, baseUrlSource: 'probe' };
  return out;
}

const JUNIT = '.greenproof/junit.xml';
const PW_BASE = `PLAYWRIGHT_JUNIT_OUTPUT_NAME=${JUNIT} npx playwright test --config .greenproof/playwright.config.ts`;
// mocha-junit-reporter перезаписывает файл на каждый spec: [hash] даёт отдельный файл на spec, run.junit собирает их по шаблону
const CY_JUNIT = '.greenproof/junit-*.xml';
const CY_REPORTER = '--reporter junit --reporter-options mochaFile=.greenproof/junit-[hash].xml';

export function renderConfig(d: Detected): string {
  const url = d.baseUrl ?? DEFAULT_URL;
  if (d.framework === 'playwright') {
    return `# Создано greenproof init. Конфиг Playwright не менялся: greenproof подключает прокси через обёртку .greenproof/playwright.config.ts.
app:
  # Адрес приложения (нашли: ${d.baseUrlSource === 'none' ? 'не нашли, взято по умолчанию' : d.baseUrlSource}).
  base_url: ${JSON.stringify(url)}
  # Если приложение ходит ещё на другие хосты (API на другом порту), перечислите их; по умолчанию они определяются автоматически.
  # origins:
  #   - http://localhost:4000
proxy:
  mode: browser
run:
  command: ${PW_BASE} --reporter=junit
  single: ${PW_BASE} {file} -g {grep} --reporter=junit
  junit: ${JUNIT}
  # Команда, которая возвращает данные стенда к исходным перед каждым прогоном (если тесты меняют данные):
  # reset: npm run db:reset
`;
  }
  if (d.framework === 'cypress') {
    return `# Создано greenproof init. Файлы Cypress не менялись.
app:
  base_url: ${JSON.stringify(url)}
  base_url_env: CYPRESS_BASE_URL
  # ВНИМАНИЕ: если приложение ходит на API по другому порту или хосту, поломки до него не дойдут, пока вы не перечислите его здесь:
  # origins:
  #   - http://localhost:4000
proxy:
  mode: base_url
run:
  command: npx cypress run ${CY_REPORTER}
  single: npx cypress run --spec {file} ${CY_REPORTER}
  junit: ${CY_JUNIT}
  # Команда, которая возвращает данные стенда к исходным перед каждым прогоном:
  # reset: npm run db:reset
`;
  }
  return `# Создано greenproof init. Фреймворк не определён: впишите команду запуска e2e-набора.
app:
  base_url: ${JSON.stringify(url)}
proxy:
  mode: both
run:
  # Команда должна писать отчёт junit в ${JUNIT} (у большинства раннеров есть junit-репортёр).
  command: <ваша команда>
  junit: ${JUNIT}
  # Запуск одного теста; подставляются {file} и {grep}:
  # single: <ваша команда> {file} -g {grep}
`;
}

async function askUrl(): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const a = (await rl.question(`Адрес приложения не найден. Введите адрес (Enter — ${DEFAULT_URL}): `)).trim();
    return a === '' ? DEFAULT_URL : a;
  } finally {
    rl.close();
  }
}

/** Дописывает `.greenproof/` в существующий .gitignore. Возвращает true, если дописали. */
async function ensureGitignore(dir: string): Promise<boolean> {
  const path = join(dir, '.gitignore');
  const text = await readIf(path);
  if (text === undefined) return false;
  if (text.split(/\r?\n/).some((l) => /^\/?\.greenproof\/?$/.test(l.trim()))) return false;
  await appendFile(path, `${text === '' || text.endsWith('\n') ? '' : '\n'}.greenproof/\n`);
  return true;
}

export async function runInit(dirArg: string, o: { force?: boolean; yes?: boolean; probePorts?: number[] } & Pick<CheckOptions, 'egressProxy' | 'proxyPort'>): Promise<number> {
  const dir = resolve(dirArg);
  const target = join(dir, 'greenproof.yml');
  if (existsSync(target) && !o.force) {
    console.error('greenproof.yml уже есть. Чтобы перезаписать, запустите: greenproof init --force');
    return 2;
  }
  const d = await detectProject(dir, o.probePorts ? { probePorts: o.probePorts } : {});
  let detected = d;
  if (!d.baseUrl) {
    if (!o.yes && process.stdin.isTTY && process.stderr.isTTY) {
      const url = asHttpUrl(await askUrl());
      if (!url) {
        console.error('Некорректный адрес: нужен http:// или https://');
        return 2;
      }
      detected = { ...d, baseUrl: url };
    } else {
      detected = { ...d, baseUrl: DEFAULT_URL };
      console.log(`Адрес приложения не найден, записан ${DEFAULT_URL}. Поправьте app.base_url в greenproof.yml, если приложение на другом адресе.`);
    }
  } else {
    const n = d.baseUrlCandidates ?? 1;
    console.log(`Найден адрес приложения: ${d.baseUrl} (${d.baseUrlSource})${n > 1 ? `; выбран первый из ${n} разных baseURL в конфиге, остальные добавьте в app.origins при необходимости` : ''}`);
  }
  await mkdir(join(dir, '.greenproof'), { recursive: true });
  await writeFile(target, renderConfig(detected));
  console.log('Создано: greenproof.yml, .greenproof/');
  if (await ensureGitignore(dir)) console.log('В .gitignore добавлена строка .greenproof/');

  if (detected.framework === 'unknown') {
    console.log('Фреймворк не определён. Впишите run.command в greenproof.yml, затем запустите: greenproof check');
    return 0;
  }
  console.log('Запускаю greenproof check...');
  return runCheck(dir, { ...(o.egressProxy ? { egressProxy: o.egressProxy } : {}), ...(o.proxyPort !== undefined ? { proxyPort: o.proxyPort } : {}) });
}
