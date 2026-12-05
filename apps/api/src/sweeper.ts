import { expireGateChecks, settleGateChecks } from './gate.js';
import { requeueExpired } from './runs.js';
import { runRetention } from './retention.js';
import { reprocessPendingDeliveries } from './routes/github.js';
import type { ServerDeps } from './server.js';

const RETENTION_EVERY_MS = 60 * 60 * 1000;

export interface Sweeper {
  stop(): Promise<void>;
  /** Один проход (для тестов). */
  tick(): Promise<void>;
}

export function startSweeper(deps: ServerDeps, opts: { intervalSec?: number; log?: Pick<Console, 'error'> } = {}): Sweeper {
  const log = opts.log ?? console;
  let lastRetention = 0;
  let inflight: Promise<void> | undefined;
  let stopped = false;
  const step = async (name: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (err) {
      log.error(`sweeper: шаг ${name} упал: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const run = async () => {
    await step('requeueExpired', () => requeueExpired(deps.db));
    await step('settleGateChecks', () => settleGateChecks(deps, undefined, { warn: (m) => log.error(m) }));
    await step('expireGateChecks', () => expireGateChecks(deps, { warn: (m) => log.error(m) }));
    await step('reprocessPendingDeliveries', () => reprocessPendingDeliveries(deps));
    if (Date.now() - lastRetention >= RETENTION_EVERY_MS) {
      lastRetention = Date.now();
      await step('retention', () => runRetention(deps.db, deps.config.retentionDays));
    }
  };
  const tick = () => (inflight ??= run().finally(() => { inflight = undefined; }));
  const timer = setInterval(() => { if (!stopped) void tick(); }, (opts.intervalSec ?? 30) * 1000);
  timer.unref();
  return {
    tick,
    async stop() {
      stopped = true;
      clearInterval(timer);
      await inflight;
    },
  };
}
