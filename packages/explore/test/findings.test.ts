import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  confirmByRepeat,
  findingKey,
  findingsPath,
  loadFindings,
  mergeFindings,
  saveFindings,
  visibleFindings,
  type Finding,
} from '../src/findings.js';
import type { Law } from '../src/laws.js';
import type { Violation } from '../src/oracle.js';

let tmp: string;
beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'gp-findings-'));
});
afterAll(() => rm(tmp, { recursive: true, force: true }));

const violation = (over: Partial<Violation> = {}): Violation => ({
  law: 'L1',
  expected: 'итог 90',
  actual: 'итог 100',
  facts: [{ kind: 'net', method: 'GET', path: '/api/cart', json: '$.total', expected: 90, actual: 100 }],
  evidence: [],
  ...over,
});
const finding = (over: Partial<Finding> = {}): Finding => ({
  id: 'F1',
  law: 'L1',
  story: 'S1',
  step: 2,
  expected: 'итог 90',
  actual: 'итог 100',
  facts: violation().facts,
  evidence: ['GET /api/cart'],
  status: 'new',
  ...over,
});

describe('confirmByRepeat', () => {
  it('2 из 2 повторов: true', async () => {
    let n = 0;
    expect(await confirmByRepeat(async () => (n++, [violation()]), violation())).toBe(true);
    expect(n).toBe(2);
  });
  it('второй повтор без нарушения: false', async () => {
    let n = 0;
    expect(await confirmByRepeat(async () => (n++ === 0 ? [violation()] : []), violation())).toBe(false);
  });
  it('другой ключ в повторе не подтверждает', async () => {
    const other = violation({ facts: [{ kind: 'net', method: 'GET', path: '/api/cart', json: '$.count', expected: 1, actual: 2 }] });
    expect(await confirmByRepeat(async () => [other], violation())).toBe(false);
  });
});

describe('mergeFindings', () => {
  it('существующие сохраняют status и reason, дубль не создаётся, новые идут после наибольшего id', () => {
    const existing = {
      area: 'cart',
      findings: [
        finding({ id: 'F1', status: 'confirmed', reason: 'настоящий баг' }),
        finding({ id: 'F4', law: 'L2', status: 'false_alarm', reason: 'оракул ошибся', facts: [{ kind: 'screen', role: 'status', name: 'Итог', expected: '1', actual: '2' }] }),
      ],
    };
    const found = [
      finding({ id: 'F1', expected: 'другой текст', actual: 'ещё другой' }),
      finding({ id: 'F1', law: 'L3', facts: [{ kind: 'screen', role: 'status', name: 'Позиций', expected: '1', actual: '2' }] }),
      finding({ id: 'F1', law: 'L2', facts: existing.findings[1]!.facts }),
    ];
    const merged = mergeFindings(existing, 'cart', found);
    expect(merged.findings.map((f) => [f.id, f.status, f.reason])).toEqual([
      ['F1', 'confirmed', 'настоящий баг'],
      ['F4', 'false_alarm', 'оракул ошибся'],
      ['F5', 'new', undefined],
    ]);
  });
  it('без файла: id с F1', () => {
    const merged = mergeFindings(null, 'cart', [finding({ id: 'X' as never, status: 'confirmed' })]);
    expect(merged.findings[0]).toMatchObject({ id: 'F1', status: 'new' });
  });
});

describe('findingKey', () => {
  it('не зависит от текстов ожидания и факта', () => {
    expect(findingKey(finding())).toBe(findingKey(finding({ expected: 'x', actual: 'y' })));
    const a = violation().facts;
    const b = [{ ...a[0]!, expected: 1, actual: 2 }] as typeof a;
    expect(findingKey({ law: 'L1', facts: a })).toBe(findingKey({ law: 'L1', facts: b }));
    expect(findingKey({ law: 'L2', facts: a })).not.toBe(findingKey({ law: 'L1', facts: a }));
  });
});

describe('файл находок', () => {
  it('сохранение и чтение возвращают то же', async () => {
    const path = findingsPath(tmp, 'cart');
    const file = { area: 'cart', findings: [finding({ status: 'confirmed', reason: 'да' })] };
    await saveFindings(path, file);
    expect(await loadFindings(path, 'cart')).toEqual(file);
    expect(await loadFindings(join(tmp, 'nope.yml'))).toBeNull();
  });
  it('status: maybe — ошибка с путём поля', async () => {
    const path = join(tmp, 'bad.yml');
    await writeFile(path, 'area: cart\nfindings:\n  - id: F1\n    law: L1\n    story: S1\n    step: 0\n    expected: a\n    actual: b\n    facts: []\n    evidence: []\n    status: maybe\n');
    await expect(loadFindings(path, 'cart')).rejects.toThrow(/findings\.0\.status/);
  });
  it('при ошибке записи прежний файл не меняется', async () => {
    const path = findingsPath(tmp, 'keep');
    await saveFindings(path, { area: 'keep', findings: [] });
    const before = await readFile(path, 'utf8');
    await expect(saveFindings(path, { area: 'keep', findings: [finding({ status: 'maybe' as never })] })).rejects.toThrow(/findings\.0\.status/);
    expect(await readFile(path, 'utf8')).toBe(before);
  });
  it('findingsPath отвергает плохое имя области', () => {
    expect(() => findingsPath('/r', '../x')).toThrow();
  });
});

describe('временные законы', () => {
  const law = (id: string, status: Law['status']): Law => ({ id, text: 't', status, endpoints: [], observes: [], source: 's' });
  it('provisional сохраняется в файле находок', async () => {
    const path = findingsPath(tmp, 'prov');
    const file = { area: 'prov', findings: [finding({ provisional: true })] };
    await saveFindings(path, file);
    expect(await loadFindings(path, 'prov')).toEqual(file);
  });
  it('visibleFindings: отклонённый закон скрывает', () => {
    const out = visibleFindings([finding({ id: 'F1', law: 'L1' }), finding({ id: 'F2', law: 'L2' })], [law('L1', 'rejected'), law('L2', 'draft')]);
    expect(out.map((f) => f.id)).toEqual(['F2']);
  });
  it('принятый снимает provisional', () => {
    const out = visibleFindings([finding({ provisional: true }), finding({ id: 'F2', law: 'L2', provisional: true })], [law('L1', 'accepted'), law('L2', 'draft')]);
    expect(out[0]).not.toHaveProperty('provisional');
    expect(out[1]?.provisional).toBe(true);
  });
});
