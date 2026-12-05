import { describe, it, expect } from 'vitest';
import { isNewTest, isTestLike, matchTargets, testTitle } from '../src/gate/targets.js';

describe('isTestLike', () => {
  it('распознаёт тестовые файлы', () => {
    for (const p of ['a/x.spec.ts', 'x.test.js', 'pkg/foo_test.go', 'tests/test_api.py', 'E2E/Checkout.SPEC.ts']) expect(isTestLike(p), p).toBe(true);
    for (const p of ['README.md', 'src/app.ts', 'tests/helpers.ts', 'latest_api.py', 'spec/readme.txt']) expect(isTestLike(p), p).toBe(false);
  });
});

describe('testTitle', () => {
  it('берёт последний сегмент после ›', () => {
    expect(testTitle('checkout.spec.ts › applies discount')).toBe('applies discount');
    expect(testTitle('Suite › inner › deep test ')).toBe('deep test');
    expect(testTitle('plain')).toBe('plain');
  });
});

describe('matchTargets', () => {
  const tests = [
    { id: 'checkout.spec.ts::a', file: 'checkout.spec.ts' },
    { id: 'checkout.spec.ts::b', file: 'checkout.spec.ts' },
    { id: 'other.spec.ts::c', file: 'other.spec.ts' },
  ];
  it('суффикс пути: e2e/tests/checkout.spec.ts ↔ checkout.spec.ts', () => {
    const m = matchTargets(['e2e/tests/checkout.spec.ts'], tests);
    expect([...m.targetIds].sort()).toEqual(['checkout.spec.ts::a', 'checkout.spec.ts::b']);
    expect(m.byTest.get('checkout.spec.ts::a')).toBe('e2e/tests/checkout.spec.ts');
    expect(m.unmatched).toEqual([]);
  });
  it('регистр и обратный слэш нормализуются', () => {
    const m = matchTargets(['E2E\\Tests\\Checkout.Spec.ts'], tests);
    expect(m.targetIds.size).toBe(2);
  });
  it('файл без junit — в unmatched; нетестовые не попадают', () => {
    const m = matchTargets(['x.spec.ts', 'README.md'], tests);
    expect(m.targetIds.size).toBe(0);
    expect(m.unmatched).toEqual(['x.spec.ts']);
  });
  it('не путает суффикс без границы каталога', () => {
    expect(matchTargets(['mycheckout.spec.ts'], tests).targetIds.size).toBe(0);
  });
  it('junit с абсолютным путём вне корня набора: суффикс со стороны junit', () => {
    const m = matchTargets(['tests/plan.test.mjs'], [{ id: 'a', file: '/private/tmp/x/tests/plan.test.mjs' }, { id: 'b', file: '/private/tmp/x/tests/other.test.mjs' }]);
    expect([...m.targetIds]).toEqual(['a']);
  });
  it('два файла PR на один file — тест берётся', () => {
    const m = matchTargets(['a/checkout.spec.ts', 'b/checkout.spec.ts'], tests);
    expect(m.targetIds.has('checkout.spec.ts::a')).toBe(true);
    expect(m.unmatched).toEqual([]);
  });
});

describe('isNewTest', () => {
  it('нет файла в базе — новый', () => expect(isNewTest('f.spec.ts › t1', null)).toBe(true));
  it('заголовок есть в базе — старый', () => expect(isNewTest('f.spec.ts › t1', "test('t1', () => {})")).toBe(false));
  it('заголовка нет в базе — новый', () => expect(isNewTest('f.spec.ts › t2', "test('t1', () => {})")).toBe(true));
  it('«renders» не совпадает с «renders header» (подстрока литерала)', () => {
    expect(isNewTest('f.spec.ts › renders', "test('renders header', () => {})")).toBe(true);
    expect(isNewTest('f.spec.ts › renders', 'test("renders", () => {})')).toBe(false);
    expect(isNewTest('f.spec.ts › renders', 'it(`renders`, () => {})')).toBe(false);
  });
  it('экранированные кавычки в литерале', () => {
    expect(isNewTest("f.spec.ts › it's ok", "test('it\\'s ok', () => {})")).toBe(false);
    expect(isNewTest("f.spec.ts › it's ok", 'test("it\'s ok", () => {})')).toBe(false);
    expect(isNewTest('f.spec.ts › say "hi"', "test('say \"hi\"', () => {})")).toBe(false);
  });
  it('функции pytest/Go — целое слово', () => {
    expect(isNewTest('test_login', 'def test_login():\n  pass')).toBe(false);
    expect(isNewTest('test_login', 'def test_login_admin():\n  pass')).toBe(true);
  });
});
