import { isIP } from 'node:net';
import { egressEntryProblem, normalizeEgressHost } from '@greenproof/engine';
import { DEFAULT_EGRESS_ALLOW } from './egress/proxy.js';

export class EgressAllowError extends Error {}

/** Проверка записи `egress.allow` репозитория (правила общие с API: @greenproof/engine). */
function validateRepoEntry(raw: string): void {
  const why = egressEntryProblem(raw);
  if (why) throw new EgressAllowError(`egress.allow: запись "${raw}" отклонена: ${why}`);
}

/** Список по умолчанию + хост base_url (80 и 443, если порт не указан) + хост API + `egress.allow` репозитория, без дублей. */
export function buildAllowList(opts: { baseUrl: string; apiUrl: string; repoAllow?: readonly string[] }): string[] {
  const out = new Set<string>(DEFAULT_EGRESS_ALLOW);
  const entry = (host: string, port: string) => (isIP(host) === 6 ? `[${host}]:${port}` : `${host}:${port}`);
  for (const [u, bothDefaults] of [[opts.baseUrl, true], [opts.apiUrl, false]] as const) {
    const url = new URL(u);
    const host = normalizeEgressHost(url.hostname);
    // base_url без явного порта: открываем 80 и 443, иначе обычный редирект http↔https на тот же хост упирается в egress
    const ports = url.port ? [url.port] : bothDefaults ? ['80', '443'] : [url.protocol === 'https:' ? '443' : '80'];
    for (const port of ports) out.add(entry(host, port));
  }
  for (const a of opts.repoAllow ?? []) {
    validateRepoEntry(a);
    out.add(a.trim().toLowerCase());
  }
  return [...out];
}
