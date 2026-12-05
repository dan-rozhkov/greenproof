import { startEgressProxy } from './proxy.js';

const allow = (process.env.EGRESS_ALLOW ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const port = Number(process.env.PORT ?? 3128);
const p = await startEgressProxy({ port, allow });
process.stderr.write(`egress proxy слушает :${p.port}, разрешено хостов: ${allow.length}\n`);
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => void p.stop().then(() => process.exit(0)));
