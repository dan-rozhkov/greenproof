import { createWorkerApi, WorkerApiError } from './api-client.js';
import { loadWorkerConfig } from './config.js';
import { cleanupOrphans, ensureImages } from './docker.js';
import { executeRun } from './execute.js';

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((r) => {
  const t = setTimeout(r, ms);
  signal.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true });
});
const log = (line: string) => process.stderr.write(`${new Date().toISOString()} ${line}\n`);

async function main(): Promise<void> {
  const config = loadWorkerConfig();
  const api = createWorkerApi({ apiUrl: config.apiUrl, token: config.workerToken });
  await cleanupOrphans(config);
  await ensureImages(config);
  const stop = new AbortController(); // первый SIGTERM: не брать новые прогоны, текущий дорабатывает
  const hard = new AbortController(); // второй сигнал: убить контейнер, прибрать, не публиковать
  let signals = 0;
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
      if (++signals === 1) { log(`${sig}: дорабатываю текущий прогон и выхожу (повторный сигнал прервёт его)`); stop.abort(); } else hard.abort();
    });
  }
  log(`воркер ${config.workerId} запущен, API ${config.apiUrl}`);
  while (!stop.signal.aborted) {
    let claimed;
    try {
      claimed = await api.claim({ leaseSec: config.leaseSec, workerId: config.workerId });
    } catch (e) {
      log(`claim не удался${e instanceof WorkerApiError ? ` (${e.status} ${e.code})` : ''}: ${(e as Error).message}`);
      await sleep(config.idleBackoffMs, stop.signal);
      continue;
    }
    if (!claimed) { await sleep(config.idleBackoffMs, stop.signal); continue; }
    log(`взят прогон ${claimed.run.id} (${claimed.repo.full_name}), попытка ${claimed.run.attempt}`);
    await executeRun(claimed, { api, config, log, signal: hard.signal });
  }
  log('остановлен');
}

main().catch((e: unknown) => {
  log(`фатальная ошибка: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
  process.exit(1);
});
