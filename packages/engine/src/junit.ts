import { XMLParser } from 'fast-xml-parser';
import { normalizePath, testId, type TestCase } from './ids.js';

type Node = Record<string, unknown>;
const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  parseAttributeValue: false,
  parseTagValue: false,
  trimValues: true,
  isArray: (name) => name === 'testsuite' || name === 'testcase',
});

const arr = (v: unknown): Node[] => (Array.isArray(v) ? (v as Node[]) : []);
const attr = (n: Node, k: string): string | undefined => {
  const v = n[`@_${k}`];
  return typeof v === 'string' && v !== '' ? v : undefined;
};
const textOf = (v: unknown): string | undefined => {
  if (typeof v === 'string') return v.trim() || undefined;
  if (v && typeof v === 'object') {
    const t = (v as Node)['#text'];
    return typeof t === 'string' ? t.trim() || undefined : undefined;
  }
  return undefined;
};

function failureOf(tc: Node): string | undefined | null {
  // null — нет отказа; undefined — отказ без сообщения
  for (const key of ['failure', 'error']) {
    if (!(key in tc)) continue;
    const raw = tc[key];
    const node = (Array.isArray(raw) ? raw[0] : raw) as unknown;
    const msg = node && typeof node === 'object' ? attr(node as Node, 'message') : undefined;
    const body = textOf(node);
    return msg && body && body !== msg ? `${msg}\n${body}` : (msg ?? body ?? '');
  }
  return null;
}

type Tagged = TestCase & { project?: string };

function walk(suite: Node, root: string | undefined, out: Tagged[], inheritedFile?: string): void {
  const suiteName = attr(suite, 'name') ?? '';
  const suiteFile = attr(suite, 'file') ?? inheritedFile;
  for (const tc of arr(suite.testcase)) {
    const name = attr(tc, 'name') ?? '';
    const rawFile = attr(tc, 'file') ?? suiteFile ?? attr(tc, 'classname') ?? suiteName;
    const file = normalizePath(rawFile, root);
    const fail = failureOf(tc);
    const status: TestCase['status'] = fail !== null ? 'failed' : 'skipped' in tc ? 'skipped' : 'passed';
    const t: Tagged = {
      id: testId(file, name),
      file,
      name,
      status,
      durationMs: Math.round(Number(attr(tc, 'time') ?? 0) * 1000) || 0,
    };
    if (fail !== null) t.failureMessage = fail;
    const project = attr(suite, 'hostname');
    if (project) t.project = project;
    out.push(t);
  }
  for (const s of arr(suite.testsuite)) walk(s, root, out, suiteFile);
}

export function parseJunit(xml: string, opts: { root?: string } = {}): TestCase[] {
  const doc = parser.parse(xml) as Node;
  const out: Tagged[] = [];
  const top = doc.testsuites as Node | string | undefined;
  const suites = top && typeof top === 'object' ? arr(top.testsuite) : arr(doc.testsuite);
  // node:test кладёт testcase прямо в <testsuites>
  if (top && typeof top === 'object' && arr(top.testcase).length) walk(top, opts.root, out); // рекурсивно заходит и в вложенные testsuite
  else for (const s of suites) walk(s, opts.root, out);
  return dedupeIds(out);
}

/** Одинаковые id (несколько проектов Playwright и т.п.) различаем по hostname, затем по #n. */
function dedupeIds(tests: Tagged[]): TestCase[] {
  const count = new Map<string, number>();
  for (const t of tests) count.set(t.id, (count.get(t.id) ?? 0) + 1);
  const withProject = tests.map((t) => (count.get(t.id)! > 1 && t.project ? `${t.id} [${t.project}]` : t.id));
  const seen = new Map<string, number>();
  return tests.map((t, i) => {
    const base = withProject[i]!;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    const { project: _p, ...rest } = t;
    return { ...rest, id: n > 1 ? `${base} #${n}` : base };
  });
}
