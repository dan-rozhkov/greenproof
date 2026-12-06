import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, writeFile, readFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadLaws, saveLaws, lawsPath, mergeDraft, activeLaws, parseObserveNet, type Law, type LawsFile } from '../src/laws.js';
import { MAX_RELATIONS } from '../src/relation.js';

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'gp-laws-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const law = (id: string, status: Law['status'], text = `текст ${id}`): Law => ({
  id, text, status, endpoints: ['GET /api/x'], observes: [{ net: 'GET /api/x', json: '$.a' }], source: 'tests/x.spec.ts:1',
});
const draft = (text: string): Omit<Law, 'id' | 'status'> => ({
  text, endpoints: [], observes: [{ screen: { role: 'status', name: 'Итог' } }], source: 'hints',
});

describe('lawsPath', () => {
  it('кладёт в greenproof/laws/<area>.yml', () => {
    expect(lawsPath('/s', 'billing')).toBe('/s/greenproof/laws/billing.yml');
  });
});

describe('loadLaws', () => {
  const file = (body: string) => { const p = join(dir, 'l.yml'); return writeFile(p, body).then(() => p); };

  it('нет файла → null', async () => {
    expect(await loadLaws(join(dir, 'none.yml'))).toBeNull();
  });

  it('читает корректный файл', async () => {
    const p = await file(
      'area: billing\nlaws:\n  - id: L1\n    text: Итог\n    status: accepted\n    endpoints: [GET /api/cart]\n' +
      '    observes:\n      - { net: GET /api/cart, json: $.total }\n      - { screen: { role: status, name: Итог } }\n    source: tests/cart.spec.ts:14\n',
    );
    const f = await loadLaws(p);
    expect(f?.laws[0]?.observes).toHaveLength(2);
  });

  it('status: maybe → ошибка с путём laws.0.status', async () => {
    const p = await file('area: a\nlaws:\n  - id: L1\n    text: t\n    status: maybe\n    endpoints: []\n    observes: []\n    source: s\n');
    await expect(loadLaws(p)).rejects.toThrow(/laws\.0\.status/);
  });

  it('дубль id', async () => {
    const l = '    text: t\n    status: draft\n    endpoints: []\n    observes: []\n    source: s\n';
    const p = await file(`area: a\nlaws:\n  - id: L1\n${l}  - id: L1\n${l}`);
    await expect(loadLaws(p)).rejects.toThrow(/дубль id L1/);
  });

  it('observes без net/screen → ошибка', async () => {
    const p = await file('area: a\nlaws:\n  - id: L1\n    text: t\n    status: draft\n    endpoints: []\n    observes:\n      - { foo: 1 }\n    source: s\n');
    await expect(loadLaws(p)).rejects.toThrow(/laws\.0\.observes\.0/);
  });

  it('пустой source → ошибка', async () => {
    const p = await file('area: a\nlaws:\n  - id: L1\n    text: t\n    status: draft\n    endpoints: []\n    observes: []\n    source: ""\n');
    await expect(loadLaws(p)).rejects.toThrow(/laws\.0\.source/);
  });

  it('сломанный YAML → ошибка с путём к файлу', async () => {
    const p = await file('area: [unclosed\n');
    await expect(loadLaws(p)).rejects.toThrow(new RegExp(p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  });
});

describe('mergeDraft', () => {
  it('null → L1..Ln, все draft', () => {
    const f = mergeDraft(null, 'billing', [draft('a'), draft('b')]);
    expect(f.area).toBe('billing');
    expect(f.laws.map((l) => [l.id, l.status])).toEqual([['L1', 'draft'], ['L2', 'draft']]);
  });

  it('accepted/rejected не меняются, старый draft удалён, новые L4, L5', () => {
    const ex: LawsFile = { area: 'a', laws: [law('L1', 'accepted'), law('L2', 'rejected'), law('L3', 'draft')] };
    const f = mergeDraft(ex, 'a', [draft('новый 1'), draft('новый 2')]);
    expect(f.laws.map((l) => [l.id, l.status])).toEqual([['L1', 'accepted'], ['L2', 'rejected'], ['L4', 'draft'], ['L5', 'draft']]);
    expect(f.laws[0]).toEqual(ex.laws[0]);
    expect(f.laws[1]).toEqual(ex.laws[1]);
  });

  it('текст отклонённого закона (регистр, пробелы) отбрасывается', () => {
    const ex: LawsFile = { area: 'a', laws: [law('L1', 'rejected', 'Итог равен сумме')] };
    const f = mergeDraft(ex, 'a', [draft('  итог РАВЕН сумме '), draft('другой')]);
    expect(f.laws.map((l) => l.id)).toEqual(['L1', 'L2']);
    expect(f.laws[1]?.text).toBe('другой');
  });

  it('порядок по номеру id', () => {
    const ex: LawsFile = { area: 'a', laws: [law('L10', 'accepted'), law('L2', 'accepted')] };
    expect(mergeDraft(ex, 'a', [draft('x')]).laws.map((l) => l.id)).toEqual(['L2', 'L10', 'L11']);
  });
});

describe('ревью Task 1', () => {
  const file = async (obs: string, extra = '', id = 'L1') => {
    const p = join(dir, 'r.yml');
    await writeFile(p, `area: a\nlaws:\n  - id: ${id}\n    text: t\n    status: draft\n    endpoints: [${extra}]\n    observes:\n      - ${obs}\n    source: s\n`);
    return p;
  };

  it('mergeDraft отбрасывает черновик с текстом accepted-закона', () => {
    const ex: LawsFile = { area: 'a', laws: [law('L1', 'accepted', 'Итог равен сумме')] };
    const f = mergeDraft(ex, 'a', [draft(' ИТОГ равен сумме')]);
    expect(f.laws.map((l) => l.id)).toEqual(['L1']);
  });

  it('lawsPath отклоняет ../ и пустое имя', () => {
    expect(() => lawsPath('/s', '../x')).toThrow(/Недопустимое имя области/);
    expect(() => lawsPath('/s', 'a/b')).toThrow(/Недопустимое имя области/);
    expect(() => lawsPath('/s', '')).toThrow(/Недопустимое имя области/);
    expect(lawsPath('/s', 'a-b_1')).toBe('/s/greenproof/laws/a-b_1.yml');
  });

  it('net и json проверяются с путём поля', async () => {
    await expect(loadLaws(await file('{ net: /api/x, json: $.a }'))).rejects.toThrow(/laws\.0\.observes\.0\.net/);
    await expect(loadLaws(await file('{ net: GET /api/x, json: a.b }'))).rejects.toThrow(/laws\.0\.observes\.0\.json/);
    await expect(loadLaws(await file('{ net: GET /api/x, json: "$.a[0].b" }'))).resolves.toBeTruthy();
    await expect(loadLaws(await file('{ net: GET /api/x, json: $.a }', 'bad'))).rejects.toThrow(/laws\.0\.endpoints\.0/);
  });

  it('? и # в пути отклоняются', async () => {
    expect(() => parseObserveNet('GET /api/x?a=1')).toThrow(/METHOD/);
    expect(() => parseObserveNet('GET /api/x#h')).toThrow(/METHOD/);
    await expect(loadLaws(await file('{ net: GET /api/x?a=1, json: $.a }'))).rejects.toThrow(/observes\.0\.net/);
  });

  it('id: L0, L01 отклоняются', async () => {
    await expect(loadLaws(await file('{ screen: { role: a, name: b } }', '', 'L0'))).rejects.toThrow(/laws\.0\.id/);
    await expect(loadLaws(await file('{ screen: { role: a, name: b } }', '', 'L01'))).rejects.toThrow(/laws\.0\.id/);
  });

  it('area не совпадает с ожидаемой', async () => {
    const p = await file('{ screen: { role: a, name: b } }');
    await expect(loadLaws(p, 'billing')).rejects.toThrow(/area "a" не совпадает/);
    await expect(loadLaws(p, 'a')).resolves.toBeTruthy();
    expect(() => mergeDraft({ area: 'a', laws: [] }, 'b', [])).toThrow(/не совпадает/);
  });
});

describe('saveLaws', () => {
  it('круг без потерь, каталоги создаются', async () => {
    const p = lawsPath(dir, 'billing');
    const f = mergeDraft(null, 'billing', [draft('a')]);
    await saveLaws(p, f);
    expect(await loadLaws(p)).toEqual(f);
    expect(await readdir(join(dir, 'greenproof', 'laws'))).toEqual(['billing.yml']);
  });

  it('невалидный файл не пишется, старый не меняется', async () => {
    const p = lawsPath(dir, 'billing');
    const f = mergeDraft(null, 'billing', [draft('a')]);
    await saveLaws(p, f);
    const before = await readFile(p, 'utf8');
    const bad = { area: 'billing', laws: [{ ...f.laws[0], status: 'maybe' }] } as unknown as LawsFile;
    await expect(saveLaws(p, bad)).rejects.toThrow(/laws\.0\.status/);
    expect(await readFile(p, 'utf8')).toBe(before);
    expect(await readdir(join(dir, 'greenproof', 'laws'))).toEqual(['billing.yml']);
  });
});

describe('parseObserveNet', () => {
  it('разбирает "GET /api/plan"', () => {
    expect(parseObserveNet('GET /api/plan')).toEqual({ method: 'GET', path: '/api/plan' });
    expect(parseObserveNet('post  /api/x')).toEqual({ method: 'POST', path: '/api/x' });
  });
  it('мусор → ошибка', () => {
    expect(() => parseObserveNet('/api/plan')).toThrow(/METHOD/);
  });
});

describe('relation laws', () => {
  const rel = (id: string, status: Law['status'], extra: Partial<Law> = {}): Law => ({
    id, text: `текст ${id}`, status, endpoints: [], observes: [], source: 'hints', kind: 'relation',
    input: { page: '/hours', locator: { kind: 'label', value: 'Hours' } },
    rule: 'rule', output: 'output', ...extra,
  });
  const roundtrip = async (laws: Law[]) => {
    const p = join(dir, 'r.yml');
    await saveLaws(p, { area: 'a', laws });
    return loadLaws(p);
  };

  it('relation: сохраняется и читается', async () => {
    const l = rel('L1', 'draft', { probes: [{ same: ['3.40', '3:24'] }, { values: ['0', '1.15'] }], stories: ['S1'] });
    expect(await roundtrip([l])).toEqual({ area: 'a', laws: [l] });
  });

  it('relation: expect round-trips; empty shown and expect on a fact are rejected', async () => {
    const l = rel('L1', 'draft', { expect: [{ value: '8.2', shown: '8:12' }] });
    expect(await roundtrip([l])).toEqual({ area: 'a', laws: [l] });
    await expect(roundtrip([rel('L1', 'draft', { expect: [{ value: '8.2', shown: '' }] })])).rejects.toThrow(/expect/);
    await expect(roundtrip([{ ...law('L1', 'draft'), expect: [{ value: '1', shown: '2' }] }])).rejects.toThrow(/expect/);
  });

  it('relation: evidence is saved and read; an empty evidence is an error', async () => {
    const l = rel('L1', 'draft', { source: 'docs/hours.md', evidence: 'Hours are shown as h:mm.' });
    expect(await roundtrip([l])).toEqual({ area: 'a', laws: [l] });
    await expect(roundtrip([rel('L1', 'draft', { evidence: '' })])).rejects.toThrow(/evidence/);
  });

  it.each(['input', 'rule', 'output'] as const)('relation без %s — ошибка', async (field) => {
    const l = rel('L1', 'draft');
    delete l[field];
    await expect(roundtrip([l])).rejects.toThrow(field);
  });

  it('probe с same и values сразу — ошибка', async () => {
    const l = rel('L1', 'draft', { probes: [{ same: ['a', 'b'], values: ['c'] }] });
    await expect(roundtrip([l])).rejects.toThrow(/probes/);
  });

  it('same из одного значения — ошибка', async () => {
    await expect(roundtrip([rel('L1', 'draft', { probes: [{ same: ['a'] }] })])).rejects.toThrow(/probes/);
  });

  it('examples допустимы у факта', async () => {
    const l = { ...law('L1', 'draft'), examples: ['1 → 2'] };
    expect(await roundtrip([l])).toEqual({ area: 'a', laws: [l] });
  });

  it('screen.unseen сохраняется', async () => {
    const l = rel('L1', 'draft', { observes: [{ screen: { role: 'status', name: 'x' }, unseen: true }] });
    expect(await roundtrip([l])).toEqual({ area: 'a', laws: [l] });
  });

  it('mergeDraft фактов не трогает черновые отношения', () => {
    const existing: LawsFile = { area: 'a', laws: [law('L1', 'draft'), rel('L2', 'draft')] };
    const out = mergeDraft(existing, 'a', [draft('новый 1'), draft('новый 2')]);
    expect(out.laws.map((l) => l.id)).toEqual(['L2', 'L3', 'L4']);
    expect(out.laws[0]).toEqual(existing.laws[1]);
  });

  it('mergeDraft relation не трогает черновые факты', () => {
    const existing: LawsFile = { area: 'a', laws: [law('L1', 'draft'), rel('L2', 'draft')] };
    const fresh = { ...rel('X', 'draft', { text: 'новое' }) } as Partial<Law>;
    delete fresh.id; delete fresh.status;
    const out = mergeDraft(existing, 'a', [fresh as Omit<Law, 'id' | 'status'>], 'relation');
    expect(out.laws.map((l) => l.id)).toEqual(['L1', 'L3']);
    expect(out.laws[0]).toEqual(existing.laws[0]);
  });

  it('activeLaws: принятые и черновые relation', () => {
    const laws = [law('L1', 'accepted'), law('L2', 'draft'), rel('L3', 'draft'), rel('L4', 'rejected')];
    expect(activeLaws(laws).map((l) => l.id)).toEqual(['L1', 'L3']);
  });

  it('activeLaws: черновых отношений не больше MAX_RELATIONS, старые остаются в файле, но не активны', () => {
    const drafts = Array.from({ length: MAX_RELATIONS + 2 }, (_, i) => rel(`L${i + 2}`, 'draft'));
    const laws = [law('L1', 'accepted'), ...drafts];
    const ids = activeLaws(laws).map((l) => l.id);
    expect(ids).toHaveLength(1 + MAX_RELATIONS);
    expect(ids).toContain('L1');
    expect(ids).not.toContain('L2');
    expect(ids).not.toContain('L3');
    expect(ids).toContain(`L${MAX_RELATIONS + 3}`);
  });
});
