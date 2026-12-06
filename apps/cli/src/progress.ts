/** Prefixes a progress line with the time elapsed since `startedMs`, e.g. `[+03:12] line`. */
export function formatProgress(line: string, startedMs: number, nowMs: number): string {
  const total = Math.max(0, Math.floor((nowMs - startedMs) / 1000));
  const mm = String(Math.floor(total / 60)).padStart(2, '0');
  const ss = String(total % 60).padStart(2, '0');
  return `[+${mm}:${ss}] ${line}`;
}

/** Progress sink: adds the elapsed-time prefix only when GREENPROOF_PROGRESS_TIMES=1. */
export function progressReporter(
  env: NodeJS.ProcessEnv,
  startedMs: number,
  write: (line: string) => void,
  now: () => number = Date.now,
): (line: string) => void {
  if (env.GREENPROOF_PROGRESS_TIMES !== '1') return write;
  return (line) => write(formatProgress(line, startedMs, now()));
}
