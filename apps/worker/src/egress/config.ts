import { BlockList, isIP } from 'node:net';

export function parsePort(raw: string | undefined): number {
  if (raw === undefined) return 3128;
  if (!/^\d+$/.test(raw) || Number(raw) > 65535) throw new Error(`PORT: ожидается целое число 0..65535, получено "${raw}"`);
  return Number(raw);
}

/** Разбирает `10.0.0.0/8,::1/128`; пустая строка — пустой список. */
export function parseAllowPrivate(raw: string | undefined): string[] {
  const out: string[] = [];
  for (const part of (raw ?? '').split(',')) {
    const c = part.trim();
    if (!c) continue;
    const m = /^(.+)\/(\d+)$/.exec(c);
    const fam = m ? isIP(m[1]!) : 0;
    if (!m || !fam || Number(m[2]) > (fam === 4 ? 32 : 128)) {
      throw new Error(`EGRESS_ALLOW_PRIVATE: ожидается список CIDR через запятую, получено "${c}"`);
    }
    out.push(c);
  }
  return out;
}

/** CIDR-список для проверки адресов. */
export function cidrList(cidrs: readonly string[]): BlockList {
  const bl = new BlockList();
  for (const c of cidrs) {
    const [addr, len] = c.split('/') as [string, string];
    bl.addSubnet(addr, Number(len), isIP(addr) === 4 ? 'ipv4' : 'ipv6');
  }
  return bl;
}
