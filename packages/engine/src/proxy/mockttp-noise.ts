/**
 * mockttp печатает `console.error("Failed to handle request:", message)` на любую
 * ошибку обработчика, в том числе на обрыв клиента (таймаут теста, kill дерева процессов).
 * Опции для отключения нет, поэтому на время жизни прокси ставится узкий фильтр:
 * глушатся только вызовы с первым аргументом ровно "Failed to handle request:" и
 * сообщением из набора обрывов клиента. Всё остальное, включая прочие ошибки прокси,
 * идёт в stderr без изменений (решение: другие ошибки остаются видны в stderr).
 * Обрыв при этом не теряется: лог-запись получает status 0 (событие `abort`),
 * а число подавленных строк доступно через getSuppressedAbortCount().
 */
const PREFIX = 'Failed to handle request:';
const CLIENT_ABORT = /socket hang up|\baborted\b|ECONNRESET|EPIPE|write after end|premature close/i;

export function isClientAbortCall(args: unknown[]): boolean {
  if (args[0] !== PREFIX) return false;
  const e = args[1];
  const msg = typeof e === 'string' ? e : e instanceof Error ? `${e.message} ${(e as NodeJS.ErrnoException).code ?? ''}` : '';
  return CLIENT_ABORT.test(msg);
}

let refs = 0;
let original: typeof console.error | undefined;
let suppressed = 0;

export function getSuppressedAbortCount(): number {
  return suppressed;
}

/** Ставит фильтр (с подсчётом ссылок); возвращает функцию снятия. */
export function installMockttpNoiseFilter(): () => void {
  if (refs++ === 0) {
    const orig = console.error;
    original = orig;
    console.error = function (this: unknown, ...args: unknown[]) {
      if (isClientAbortCall(args)) {
        suppressed++;
        return;
      }
      return orig.apply(this, args as []);
    };
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--refs === 0 && original) {
      console.error = original;
      original = undefined;
    }
  };
}
