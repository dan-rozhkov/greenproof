import type { Action } from './schema.js';

export type HeaderValue = string | string[];
export interface ResponseLike {
  status: number;
  headers: Record<string, HeaderValue>;
  body: Buffer;
}

function dropHeader(h: Record<string, HeaderValue>, name: string): Record<string, HeaderValue> {
  const out: Record<string, HeaderValue> = {};
  for (const [k, v] of Object.entries(h)) if (k.toLowerCase() !== name) out[k] = v;
  return out;
}

type Step = string | number;

/** Поддерживаются только `$.a.b` и `$.a[0].b`. */
export function parseJsonPath(path: string): Step[] | null {
  if (!path.startsWith('$')) return null;
  const rest = path.slice(1);
  if (rest === '') return null;
  const steps: Step[] = [];
  const re = /\.([A-Za-z_][\w-]*)|\[(\d+)\]/y;
  let pos = 0;
  while (pos < rest.length) {
    re.lastIndex = pos;
    const m = re.exec(rest);
    if (!m) return null;
    steps.push(m[1] !== undefined ? m[1] : Number(m[2]));
    pos = re.lastIndex;
  }
  return steps;
}

function setPath(root: unknown, steps: Step[], value: unknown): boolean {
  let cur: any = root;
  for (let i = 0; i < steps.length - 1; i++) {
    if (cur === null || typeof cur !== 'object') return false;
    cur = cur[steps[i]!];
  }
  if (cur === null || typeof cur !== 'object') return false;
  const last = steps[steps.length - 1]!;
  if (typeof last === 'number') {
    if (!Array.isArray(cur) || last >= cur.length) return false;
  } else if (Array.isArray(cur) || !Object.prototype.hasOwnProperty.call(cur, last)) {
    return false;
  }
  // подмена тем же значением ничего не ломает: не считаем поломку применённой
  if (JSON.stringify(cur[last]) === JSON.stringify(value)) return false;
  cur[last] = value;
  return true;
}

/**
 * Применяет action к ответу. `strip_header` и `delay_ms` действуют на запрос/тайминг,
 * поэтому ответ возвращается без изменений (их исполняет прокси).
 * `json_path` на не-JSON или по несуществующему пути → 'not_applicable'.
 */
export function applyAction(action: Action, res: ResponseLike): ResponseLike | 'not_applicable' {
  if ('fail' in action) {
    const body = Buffer.from(`greenproof: injected failure ${action.fail}`);
    return { status: action.fail, headers: { 'content-type': 'text/plain; charset=utf-8' }, body };
  }
  if ('body' in action) {
    let type = 'text/plain; charset=utf-8';
    try {
      JSON.parse(action.body);
      type = 'application/json';
    } catch {
      /* not json */
    }
    return { status: 200, headers: { 'content-type': type }, body: Buffer.from(action.body) };
  }
  if ('redirect' in action) {
    return { status: 302, headers: { location: action.redirect }, body: Buffer.alloc(0) };
  }
  if ('json_path' in action) {
    const steps = parseJsonPath(action.json_path);
    if (!steps) return 'not_applicable';
    let doc: unknown;
    try {
      doc = JSON.parse(res.body.toString('utf8'));
    } catch {
      return 'not_applicable';
    }
    if (!setPath(doc, steps, action.value)) return 'not_applicable';
    const body = Buffer.from(JSON.stringify(doc));
    const headers = dropHeader(dropHeader(dropHeader(res.headers, 'content-encoding'), 'content-length'), 'transfer-encoding');
    headers['content-length'] = String(body.length);
    return { status: res.status, headers, body };
  }
  return res;
}
