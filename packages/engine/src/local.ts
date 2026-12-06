const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1', '0.0.0.0']);

/** Хост — loopback (localhost, 127.0.0.1, [::1], ::1, 0.0.0.0). */
export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

/** URL указывает на loopback-хост; нечитаемый адрес — не loopback. */
export function isLoopbackUrl(url: string): boolean {
  try {
    return isLoopbackHost(new URL(url).hostname);
  } catch {
    return false;
  }
}

/** Ключ хоста `hostname:port`: порт по умолчанию 80/443, нижний регистр. */
export function hostKey(u: URL): string {
  return `${u.hostname.toLowerCase()}:${u.port || (u.protocol === 'https:' ? '443' : '80')}`;
}
