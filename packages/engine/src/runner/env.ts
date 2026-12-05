import type { GreenproofConfig } from '../config.js';

/**
 * Окружение прогона. Способ 1 (mode base_url|both): base_url_env указывает на прокси.
 * Способ 2 (mode system|both): системный прокси и доверие к CA.
 * В режиме system base_url_env сохраняет исходный base_url.
 */
export function buildEnv(
  cfg: GreenproofConfig,
  proxy: { port: number; caCertPath: string },
  secrets: Record<string, string>,
): Record<string, string> {
  const addr = `http://127.0.0.1:${proxy.port}`;
  const mode = cfg.proxy.mode;
  const env: Record<string, string> = {};
  if (mode === 'base_url' || mode === 'both') {
    env[cfg.app.base_url_env] = addr;
    env.GREENPROOF_BASE_URL = addr;
  } else {
    env[cfg.app.base_url_env] = cfg.app.base_url;
  }
  if (mode === 'system' || mode === 'both') {
    for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'GREENPROOF_PROXY']) env[k] = addr;
    env.NO_PROXY = '';
    env.NODE_USE_ENV_PROXY = '1';
    for (const k of ['NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'REQUESTS_CA_BUNDLE']) env[k] = proxy.caCertPath;
    env.GREENPROOF_UPSTREAM = cfg.app.base_url;
  }
  return { ...env, ...secrets, ...cfg.env };
}
