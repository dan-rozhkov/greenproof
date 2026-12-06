import { createInterface } from 'node:readline/promises';
import { killAllActive } from '@greenproof/engine';

export interface StopHandlers {
  /** Первый SIGINT/SIGTERM: остановиться после текущей проверки. */
  stop: AbortSignal;
  /** Второй сигнал: прервать сразу (как раньше), отчёта не будет. */
  hard: AbortSignal;
  /** Какой сигнал пришёл первым. */
  signalled(): NodeJS.Signals | undefined;
  dispose(): void;
}

/**
 * Первый сигнал — мягкая остановка, второй — жёсткая, третий — немедленный выход (код 130/143).
 * До конца baseline движок трактует `stop` как `hard`.
 */
export function installStopHandlers(opts: { onForceExit?: () => void } = {}): StopHandlers {
  const stop = new AbortController();
  const hard = new AbortController();
  let first: NodeJS.Signals | undefined;
  let count = 0;
  const onSignal = (sig: NodeJS.Signals) => {
    count++;
    if (count === 1) {
      first = sig;
      console.error('Останавливаюсь после текущей проверки, пишу частичный отчёт. Ещё раз Ctrl-C — выйти сразу');
      stop.abort();
    } else if (count === 2) {
      hard.abort();
    } else {
      killAllActive();
      opts.onForceExit?.();
      process.exit(first === 'SIGTERM' ? 143 : 130);
    }
  };
  const onInt = () => onSignal('SIGINT');
  const onTerm = () => onSignal('SIGTERM');
  process.on('SIGINT', onInt);
  process.on('SIGTERM', onTerm);
  return {
    stop: stop.signal,
    hard: hard.signal,
    signalled: () => first,
    dispose() {
      process.off('SIGINT', onInt);
      process.off('SIGTERM', onTerm);
    },
  };
}

const LONG_MS = 10 * 60_000;

/** Печатает оценку; на TTY при долгой серии без --yes ждёт Enter (Ctrl-C на паузе — мягкая остановка). */
export async function confirmEstimate(
  e: { pairs: number; perPairMs: number; totalMs: number },
  opts: { yes: boolean },
): Promise<void> {
  const minutes = Math.max(e.pairs > 0 ? 1 : 0, Math.round(e.totalMs / 60_000));
  console.error(`Оценка: ${e.pairs} проверок, ~${minutes} мин`);
  if (opts.yes || e.totalMs <= LONG_MS || !process.stdin.isTTY) return;
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const ac = new AbortController();
  let interrupted = false;
  rl.on('SIGINT', () => { interrupted = true; ac.abort(); });
  try {
    await rl.question('Это надолго. Enter — продолжить, Ctrl-C — остановиться и записать отчёт\n', { signal: ac.signal });
  } catch (err) {
    if (!interrupted) throw err;
  } finally {
    rl.close();
  }
  // на паузе Ctrl-C приходит в readline, а не процессу: передаём его обработчикам как обычный сигнал
  if (interrupted) process.kill(process.pid, 'SIGINT');
}

/**
 * Код выхода после сигнала. 130/143 — если прогон оборван без отчёта (`report` не задан), жёсткий сигнал (`hardAborted`: всегда) или отчёт частичный
 * по остановке пользователя; иначе (сигнал пришёл, но отчёт полный) — undefined: завершаем как обычно.
 */
export function stopExitCode(sig: NodeJS.Signals | undefined, report?: { partial_reason?: string }, hardAborted = false): number | undefined {
  if (sig === undefined) return undefined;
  if (!hardAborted && report !== undefined && report.partial_reason !== 'stopped_by_user') return undefined;
  return sig === 'SIGTERM' ? 143 : 130;
}
