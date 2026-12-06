import { existsSync, realpathSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const CONFIG_EXTS = ['ts', 'mts', 'js', 'mjs', 'cts', 'cjs'];
export const WRAPPER_DIR = '.greenproof';
export const WRAPPER_FILE = 'playwright.config.ts';

/**
 * Подменяет конфиг Playwright в команде на обёртку. Возвращает команду и путь к конфигу клиента
 * (из `--config X`, `-c X`, `--config=X`); если конфиг в команде не указан, userConfig не задан.
 */
export function rewritePlaywrightCommand(cmd: string, wrapperRel: string): { command: string; userConfig?: string } {
  const re = /(?<=^|\s)(?:--config|-c)(?:=|\s+)(?:"([^"]*)"|'([^']*)'|(\S+))/;
  const m = re.exec(cmd);
  if (m) {
    const userConfig = m[1] ?? m[2] ?? m[3]!;
    return { command: cmd.replace(re, () => `--config ${wrapperRel}`), userConfig };
  }
  const t = /playwright test(?![\w-])/.exec(cmd);
  if (!t) return { command: cmd };
  const at = t.index + t[0].length;
  return { command: `${cmd.slice(0, at)} --config ${wrapperRel}${cmd.slice(at)}` };
}

export function findUserConfig(dir: string): string | undefined {
  return CONFIG_EXTS.map((e) => `playwright.config.${e}`).find((f) => existsSync(join(dir, f)));
}

function wrapperSource(userConfigAbs: string): string {
  return `// Сгенерировано greenproof: подключает прокси к браузеру Playwright, остальной конфиг берётся у клиента.
import * as mod from ${JSON.stringify(userConfigAbs)};
import { dirname, isAbsolute, resolve } from 'node:path';

const userPath: string = ${JSON.stringify(userConfigAbs)};
const base = dirname(userPath);
const user: any = (mod as any).default ?? mod;

const abs = (p: any) => (typeof p === 'string' && !isAbsolute(p) ? resolve(base, p) : p);
const absList = (p: any) => (Array.isArray(p) ? p.map(abs) : abs(p));

const proxy = { server: process.env.GREENPROOF_PROXY!, bypass: '<-loopback>' };
function withProxy(use: any) {
  if (use?.proxy && !process.env.GREENPROOF_PROXY_WARNED) {
    process.env.GREENPROOF_PROXY_WARNED = '1';
    console.error('greenproof: use.proxy из конфига Playwright перекрыт прокси greenproof');
  }
  return { ...use, proxy, ignoreHTTPSErrors: true };
}
function paths(o: any) {
  const r = { ...o };
  for (const k of ['testDir', 'outputDir', 'snapshotDir']) if (k in r) r[k] = abs(r[k]);
  if ('snapshotPathTemplate' in r && typeof r.snapshotPathTemplate === 'string' && !r.snapshotPathTemplate.startsWith('{')) r.snapshotPathTemplate = abs(r.snapshotPathTemplate);
  for (const k of ['globalSetup', 'globalTeardown']) if (k in r) r[k] = absList(r[k]);
  return r;
}
function reporter(rep: any) {
  if (!Array.isArray(rep)) return rep;
  return rep.map((e: any) => {
    if (!Array.isArray(e) || typeof e[1] !== 'object' || !e[1]) return e;
    const o = { ...e[1] };
    for (const k of ['outputFile', 'outputDir', 'outputFolder']) if (k in o) o[k] = abs(o[k]);
    return [e[0], o, ...e.slice(2)];
  });
}
function webServer(ws: any) {
  const one = (w: any) => ({ ...w, cwd: abs(w.cwd ?? '.') });
  return Array.isArray(ws) ? ws.map(one) : one(ws);
}

// Playwright разрешает пути репортёров из окружения относительно каталога конфига, а он теперь .greenproof:
// переводим их в абсолютные от каталога конфига клиента, как было бы без обёртки.
for (const k of ['PLAYWRIGHT_JUNIT_OUTPUT_NAME', 'PLAYWRIGHT_JUNIT_OUTPUT_DIR', 'PLAYWRIGHT_HTML_OUTPUT_DIR', 'PLAYWRIGHT_BLOB_OUTPUT_DIR', 'PLAYWRIGHT_BLOB_OUTPUT_NAME', 'PLAYWRIGHT_BLOB_OUTPUT_FILE', 'PLAYWRIGHT_JSON_OUTPUT_NAME', 'PLAYWRIGHT_JSON_OUTPUT_DIR']) {
  const v = process.env[k];
  if (v) process.env[k] = abs(v);
}

const cfg: any = paths({ testDir: '.', outputDir: 'test-results', ...user });
cfg.use = withProxy(user.use);
if ('reporter' in user) cfg.reporter = reporter(user.reporter);
if (user.webServer) cfg.webServer = webServer(user.webServer);
if (Array.isArray(user.projects)) {
  cfg.projects = user.projects.map((p: any) => ({ ...paths(p), use: withProxy(p.use) }));
}
export default cfg;
`;
}

/** Пишет обёртку в `<dir>/.greenproof/playwright.config.ts`, возвращает путь относительно dir. */
export async function writePlaywrightWrapper(dir: string, userConfig: string): Promise<string> {
  // реальный путь: Playwright считает пути тестов от realpath, и через симлинк (macOS: /var → /private/var) они уезжали бы в `../../..`
  const abs = (() => {
    const p = resolve(dir, userConfig);
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  })();
  await mkdir(join(dir, WRAPPER_DIR), { recursive: true });
  await writeFile(join(dir, WRAPPER_DIR, WRAPPER_FILE), wrapperSource(abs));
  return `${WRAPPER_DIR}/${WRAPPER_FILE}`;
}
