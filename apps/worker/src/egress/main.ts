import { parseAllowPrivate, parsePort } from './config.js';
import { startEgressProxy } from './proxy.js';

let port: number;
let allowPrivate: string[];
try {
  port = parsePort(process.env.PORT);
  allowPrivate = parseAllowPrivate(process.env.EGRESS_ALLOW_PRIVATE);
} catch (e) {
  process.stderr.write(`${(e as Error).message}\n`);
  process.exit(2);
}
const allow = (process.env.EGRESS_ALLOW ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const trusted = (process.env.EGRESS_TRUSTED ?? '').split(',').map((x) => x.trim()).filter(Boolean);
const p = await startEgressProxy({ port, allow, allowPrivate, trusted });
process.stderr.write(`egress proxy слушает :${p.port}, разрешено хостов: ${allow.length}\n`);
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => void p.stop().then(() => process.exit(0)));
