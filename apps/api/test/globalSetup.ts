import { execFileSync } from 'node:child_process';
import pg from 'pg';

let container: string | null = null;

async function waitReady(url: string): Promise<void> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const c = new pg.Client({ connectionString: url });
    try {
      await c.connect();
      await c.query('SELECT 1');
      await c.end();
      return;
    } catch (e) {
      await c.end().catch(() => {});
      if (Date.now() > deadline) throw new Error(`Postgres не поднялся за 60 с: ${String(e)}`);
      await new Promise((r) => setTimeout(r, 300));
    }
  }
}

export async function setup(): Promise<void> {
  if (process.env.GREENPROOF_TEST_DATABASE_URL) return;
  const password = 'gp_test_pw';
  container = execFileSync('docker', ['run', '-d', '--rm', '-e', `POSTGRES_PASSWORD=${password}`, '-p', '127.0.0.1::5432', 'postgres:16-alpine'], { encoding: 'utf8' }).trim();
  try {
  const mapped = execFileSync('docker', ['port', container, '5432/tcp'], { encoding: 'utf8' }).trim().split('\n')[0]!;
  const port = mapped.slice(mapped.lastIndexOf(':') + 1);
  const url = `postgres://postgres:${password}@127.0.0.1:${port}/postgres`;
  await waitReady(url);
  process.env.GREENPROOF_TEST_DATABASE_URL = url;
  } catch (e) {
    execFileSync('docker', ['stop', container], { stdio: 'ignore' });
    container = null;
    throw e;
  }
}

export async function teardown(): Promise<void> {
  if (container) execFileSync('docker', ['stop', container], { stdio: 'ignore' });
  container = null;
}
