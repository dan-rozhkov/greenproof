/**
 * mockttp печатает `console.error("Failed to handle request:", message)` на любую
 * ошибку обработчика: и на обрыв клиента (таймаут теста, kill дерева процессов),
 * и на настоящий сбой upstream (тот же "socket hang up", "ECONNRESET"). Опции для
 * отключения нет, а по тексту их не различить, поэтому фильтр коррелирует строку с
 * событием mockttp об обрыве downstream (rule-event `passthrough-abort` с downstreamAborted или `abort` без ошибки): совпадающая по тексту
 * строка удерживается HOLD_MS и глушится, только если рядом по времени (±WINDOW_MS)
 * было такое событие. Иначе она печатается без изменений (решение: прочие ошибки
 * остаются видны в stderr). Подавленные обрывы считает прокси (suppressedAborts()),
 * лог-запись обрыва получает status 0 из того же события.
 *
 * Фильтр действует на весь процесс, пока жив хотя бы один прокси (ссылки считаются),
 * и трогает только вызовы с первым аргументом ровно "Failed to handle request:".
 * Всё остальное проходит сквозь него синхронно и без изменений.
 */
const PREFIX = 'Failed to handle request:';
const CLIENT_ABORT = /socket hang up|\baborted\b|ECONNRESET|EPIPE|write after end|premature close/i;
const HOLD_MS = 150;
const WINDOW_MS = 300;

export function isClientAbortCall(args: unknown[]): boolean {
  if (args[0] !== PREFIX) return false;
  const e = args[1];
  const msg = typeof e === 'string' ? e : e instanceof Error ? `${e.message} ${(e as NodeJS.ErrnoException).code ?? ''}` : '';
  return CLIENT_ABORT.test(msg);
}

export interface NoiseTracker {
  /**
   * Вызывать, когда mockttp сообщил об обрыве downstream: rule-event `passthrough-abort`
   * с downstreamAborted=true (приходит синхронно перед строкой в stderr, поэтому надёжнее
   * общего `abort`) либо `abort` без ошибки. requestId убирает дубль: один запрос даёт
   * обе нотификации. Каждый обрыв глушит не более одной строки.
   */
  noteDownstreamAbort(requestId: string): void;
  suppressed(): number;
  release(): void;
}

interface Tracker {
  aborts: Map<string, number>;
  /** Уже использованные обрывы: поздний дубль уведомления не должен глушить чужую строку. */
  consumed: Map<string, number>;
  count: number;
}
interface Held {
  timer: NodeJS.Timeout;
  flush(): void;
}
const trackers = new Set<Tracker>();
const held = new Set<Held>();
function flushAll(): void {
  for (const h of [...held]) h.flush();
}
let wrapper: typeof console.error | undefined;
let original: typeof console.error | undefined;

/** Съедает один подходящий по времени обрыв; true, если строку надо заглушить. */
function consumeAbort(t0: number, now: number): Tracker | undefined {
  for (const t of trackers) {
    for (const [id, at] of t.aborts) {
      if (now - at > WINDOW_MS + HOLD_MS) t.aborts.delete(id); // устарел
    }
    for (const [id, at] of t.consumed) if (now - at > 2 * (WINDOW_MS + HOLD_MS)) t.consumed.delete(id);
    for (const [id, at] of t.aborts) {
      if (at >= t0 - WINDOW_MS && at <= t0 + HOLD_MS + WINDOW_MS) {
        t.aborts.delete(id);
        t.consumed.set(id, now);
        return t;
      }
    }
  }
  return undefined;
}

function install(): void {
  if (wrapper) return;
  const orig = console.error;
  original = orig;
  const w = function (this: unknown, ...args: unknown[]) {
    if (wrapper !== w || !isClientAbortCall(args)) return orig.apply(this, args as []);
    const t0 = Date.now();
    const self = this;
    const h: Held = {
      timer: setTimeout(() => {
        held.delete(h);
        const hit = consumeAbort(t0, Date.now());
        if (hit) hit.count++;
        else orig.apply(self, args as []);
      }, HOLD_MS),
      // при снятии фильтра удержанная строка печатается сразу, без подавления
      flush() {
        clearTimeout(h.timer);
        held.delete(h);
        orig.apply(self, args as []);
      },
    };
    h.timer.unref();
    held.add(h);
  } as typeof console.error;
  wrapper = w;
  console.error = w;
  // таймеры unref'нуты: при выходе процесса удержанные строки печатаем синхронно
  process.on('exit', flushAll);
}

export function installMockttpNoiseFilter(): NoiseTracker {
  install();
  const t: Tracker = { aborts: new Map(), consumed: new Map(), count: 0 };
  trackers.add(t);
  let released = false;
  return {
    noteDownstreamAbort(requestId) {
      if (!t.aborts.has(requestId) && !t.consumed.has(requestId)) t.aborts.set(requestId, Date.now());
    },
    suppressed: () => t.count,
    release() {
      if (released) return;
      released = true;
      trackers.delete(t);
      if (trackers.size === 0 && wrapper) {
        flushAll();
        process.off('exit', flushAll);
        // Если console.error успели заменить, чужую подмену не трогаем, а наш враппер делаем сквозным.
        if (console.error === wrapper) console.error = original!;
        wrapper = undefined;
        original = undefined;
      }
    },
  };
}
