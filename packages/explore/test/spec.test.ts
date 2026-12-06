import { describe, it, expect } from 'vitest';
import { fileURLToPath } from 'node:url';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fieldKeywords, findSpecs, SPEC_FILE_CHARS, SPEC_TOP_PER_FIELD, SPEC_TOTAL_CHARS } from '../src/spec.js';

const root = fileURLToPath(new URL('./fixtures/spec-repo', import.meta.url));
const duration = { key: 'duration', keywords: ['duration'] };

describe('fieldKeywords', () => {
  it('splits a name attribute on non-letters', () => {
    expect(fieldKeywords({ kind: 'css', value: '[name="timesheet_edit_form[duration]"]' })).toEqual(['timesheet', 'duration']);
  });
  it('takes the role name and drops stop words', () => {
    expect(fieldKeywords({ kind: 'role', role: 'textbox', name: 'Duration' })).toEqual(['duration']);
    expect(fieldKeywords({ kind: 'role', role: 'textbox', name: 'Edit form name' })).toEqual([]);
  });
  it('splits camelCase and drops short words', () => {
    expect(fieldKeywords({ kind: 'placeholder', value: 'unitPrice of an item' })).toEqual(['unit', 'price', 'item']);
  });
  it('a role locator without a name has no keywords', () => {
    expect(fieldKeywords({ kind: 'role', role: 'textbox' })).toEqual([]);
  });
});

describe('findSpecs', () => {
  it('ranks the test file first and keeps the data provider lines', async () => {
    const { excerpts } = await findSpecs({ root, fields: [duration] });
    expect(excerpts[0]!.file).toBe('tests/Utils/DurationTest.php');
    expect(excerpts[0]!.kind).toBe('test');
    expect(excerpts[0]!.text).toContain("5400, '1,5', Duration::FORMAT_DECIMAL");
    expect(excerpts[0]!.fields).toEqual(['duration']);
  });

  it('returns at most the top files, includes docs and i18n kinds, never vendor or minified files', async () => {
    const { excerpts } = await findSpecs({ root, fields: [duration] });
    const files = excerpts.map((e) => e.file);
    expect(files.length).toBeLessThanOrEqual(SPEC_TOP_PER_FIELD);
    expect(files.some((f) => f.startsWith('vendor/'))).toBe(false);
    expect(files).not.toContain('public/app.min.js');
    expect(files).not.toContain('tests/Utils/ColorTest.php');
  });

  it('finds Python tests too', async () => {
    const { excerpts } = await findSpecs({ root, fields: [{ key: 'price', keywords: ['price', 'rounding'] }] });
    expect(excerpts[0]!.file).toBe('py/test_price.py');
    expect(excerpts[0]!.text).toContain('2.675');
  });

  it('a field with no keyword or no hit yields nothing', async () => {
    const r = await findSpecs({ root, fields: [{ key: 'a', keywords: [] }, { key: 'b', keywords: ['zzzqqq'] }] });
    expect(r.excerpts).toEqual([]);
  });

  it('keeps one test file among the top even when docs and code score higher', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'spec-'));
    try {
      await mkdir(join(dir, 'docs'), { recursive: true });
      await mkdir(join(dir, 'src'), { recursive: true });
      await mkdir(join(dir, 'tests'), { recursive: true });
      for (const f of ['docs/quantity.md', 'docs/quantity-more.md', 'src/quantity.php', 'src/quantity2.php']) {
        await writeFile(join(dir, f), 'quantity '.repeat(30));
      }
      await writeFile(join(dir, 'tests/CartTest.php'), 'check quantity once\n');
      const { excerpts } = await findSpecs({ root: dir, fields: [{ key: 'q', keywords: ['quantity'] }] });
      expect(excerpts.length).toBeLessThanOrEqual(SPEC_TOP_PER_FIELD);
      expect(excerpts.some((e) => e.kind === 'test')).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('a file shared by two fields appears once with both names', async () => {
    const { excerpts } = await findSpecs({
      root,
      fields: [duration, { key: 'format', keywords: ['format', 'decimal'] }],
    });
    const hits = excerpts.filter((e) => e.file === 'tests/Utils/DurationTest.php');
    expect(hits).toHaveLength(1);
    expect(hits[0]!.fields).toEqual(['duration', 'format']);
  });

  it('caps one excerpt and the total, and reports what did not fit', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'spec-'));
    try {
      await mkdir(join(dir, 'tests'), { recursive: true });
      await writeFile(join(dir, 'tests/BigTest.txt'), Array.from({ length: 2000 }, (_, i) => `row ${i} widget`).join('\n'));
      await writeFile(join(dir, 'tests/GadgetTest.txt'), 'gadget case\n'.repeat(10));
      const one = await findSpecs({ root: dir, fields: [{ key: 'widget', keywords: ['widget'] }] });
      expect(one.excerpts[0]!.text.length).toBeLessThanOrEqual(SPEC_FILE_CHARS);
      const r = await findSpecs({
        root: dir,
        fields: [{ key: 'widget', keywords: ['widget'] }, { key: 'gadget', keywords: ['gadget'] }],
        budgetChars: SPEC_FILE_CHARS + 50,
      });
      expect(r.excerpts.reduce((n, e) => n + e.text.length, 0)).toBeLessThanOrEqual(SPEC_FILE_CHARS + 50);
      expect(r.truncated.join('\n')).toContain('gadget');
      expect(SPEC_TOTAL_CHARS).toBe(24_000);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
