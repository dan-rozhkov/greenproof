import type { RequestLogEntry } from '../proxy/proxy.js';

/**
 * Эвристика без app.expect: стенд подозрителен, если ни один baseline-запрос не получил настоящего
 * ответа стенда (сторонние хосты, ошибки и обрывы прокси не считаются) или все тесты красные.
 */
export function isStandSuspect(log: RequestLogEntry[], tests: { status: string }[]): boolean {
  const reached = log.some((e) => !e.thirdParty && !e.proxyGenerated && e.status > 0);
  if (!reached) return true;
  return tests.length > 0 && tests.every((t) => t.status === 'failed');
}
