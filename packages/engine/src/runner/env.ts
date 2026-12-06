import type { GreenproofConfig } from '../config.js';

/**
 * Окружение прогона. Способ 1 (mode base_url|both): base_url_env указывает на прокси.
 * Способ 2 (mode system|both|browser): системный прокси и доверие к CA.
 * В режимах system и browser base_url_env сохраняет исходный base_url.
 */
export function buildEnv(
  cfg: GreenproofConfig,
  proxy: { port: number; caCertPath: string },
  secrets: Record<string, string>,
): Record<string, string> {
  const addr = `http://127.0.0.1:${proxy.port}`;
  const mode = cfg.proxy.mode;
  const forced: Record<string, string> = {};
  if (mode === 'base_url' || mode === 'both') {
    forced[cfg.app.base_url_env] = addr;
    forced.GREENPROOF_BASE_URL = addr;
  }
  if (mode === 'system' || mode === 'both' || mode === 'browser') {
    for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'GREENPROOF_PROXY']) forced[k] = addr;
    forced.NO_PROXY = '';
    forced.no_proxy = '';
    forced.NODE_USE_ENV_PROXY = '1';
    for (const k of ['NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'REQUESTS_CA_BUNDLE']) forced[k] = proxy.caCertPath;
    forced.GREENPROOF_UPSTREAM = cfg.app.base_url;
  }
  const base = mode === 'system' || mode === 'browser' ? { [cfg.app.base_url_env]: cfg.app.base_url } : {};
  // служебные ключи применяются последними: cfg.env и secrets не могут обойти прокси
  return { ...base, ...secrets, ...cfg.env, ...forced };
}

/** Значения, которые маскируются в выводе клиентских команд: GREENPROOF_SECRET_*, токен API и ключ LLM. */
export function maskedSecrets(): string[] {
  return Object.entries(process.env)
    .filter(([k, v]) => v && (k.startsWith('GREENPROOF_SECRET_') || k === 'GREENPROOF_TOKEN' || k === 'GREENPROOF_LLM_API_KEY'))
    .map(([, v]) => v!);
}
