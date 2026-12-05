import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseJunit } from '../src/junit.js';
import { testId } from '../src/ids.js';

const fx = (n: string) => readFileSync(fileURLToPath(new URL(`./fixtures/junit/${n}`, import.meta.url)), 'utf8');

describe('parseJunit', () => {
  it('parses Playwright output', () => {
    const t = parseJunit(fx('playwright.xml'));
    expect(t.map((x) => x.status)).toEqual(['passed', 'failed', 'skipped', 'passed']);
    expect(t[0]).toMatchObject({ file: 'login.spec.ts', name: 'login › shows form', durationMs: 1234, id: 'login.spec.ts::login › shows form' });
    expect(t[1]?.failureMessage).toContain('rejects bad password');
    expect(t[3]?.file).toBe('cart.spec.ts');
  });

  it('parses node:test output, file attribute, relative to root', () => {
    const t = parseJunit(fx('node-test.xml'), { root: '/repo' });
    expect(t.map((x) => x.status)).toEqual(['passed', 'failed', 'skipped']);
    expect(t[0]?.file).toBe('test/api.test.mjs');
    expect(t[0]?.durationMs).toBe(12);
    expect(t[1]?.failureMessage).toBe("expected 201, got 500\n[Error [ERR_ASSERTION]: expected 201, got 500] { code: 'ERR_ASSERTION' }");
  });

  it('parses Cypress mocha-junit output (file from testsuite, nested ok)', () => {
    const t = parseJunit(fx('cypress.xml'));
    expect(t).toHaveLength(3);
    expect(t.map((x) => x.status)).toEqual(['passed', 'failed', 'skipped']);
    expect(t[1]?.file).toBe('cypress/e2e/checkout.cy.ts');
    expect(t[1]?.failureMessage).toContain('Timed out retrying');
    expect(t[1]?.durationMs).toBe(2200);
  });

  it('uses failure text when no message attribute', () => {
    const t = parseJunit('<testsuite name="s"><testcase name="a" classname="c"><failure>boom text</failure></testcase></testsuite>');
    expect(t[0]).toMatchObject({ status: 'failed', failureMessage: 'boom text', file: 'c' });
  });

  it('falls back to testsuite name, supports nested testsuites and <error>', () => {
    const t = parseJunit('<testsuites><testsuite name="outer"><testsuite name="inner"><testcase name="a" time="0.5"><error message="e"/></testcase></testsuite></testsuite></testsuites>');
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({ file: 'inner', status: 'failed', durationMs: 500, failureMessage: 'e' });
  });

  it('same name in two files yields two ids', () => {
    const t = parseJunit('<testsuites><testsuite name="a"><testcase name="same" file="a.spec.ts"/></testsuite><testsuite name="b"><testcase name="same" file="b.spec.ts"/></testsuite></testsuites>');
    expect(new Set(t.map((x) => x.id)).size).toBe(2);
    expect(testId('a.spec.ts', 'same')).toBe('a.spec.ts::same');
  });
});

describe('parseJunit review fixes', () => {
  it('combines Playwright message and CDATA body', () => {
    const t = parseJunit('<testsuite name="a.spec.ts"><testcase name="x" classname="a.spec.ts"><failure message="a.spec.ts:3:1 › x" type="FAILURE"><![CDATA[Error: Timeout 5000ms exceeded\n  at foo]]></failure></testcase></testsuite>');
    expect(t[0]?.failureMessage).toBe('a.spec.ts:3:1 › x\nError: Timeout 5000ms exceeded\n  at foo');
  });
  it('disambiguates multi-project duplicates by hostname, then #n', () => {
    const xml = '<testsuites><testsuite name="a.spec.ts" hostname="chromium"><testcase name="t" classname="a.spec.ts"/></testsuite><testsuite name="a.spec.ts" hostname="firefox"><testcase name="t" classname="a.spec.ts"/></testsuite></testsuites>';
    expect(parseJunit(xml).map((x) => x.id)).toEqual(['a.spec.ts::t [chromium]', 'a.spec.ts::t [firefox]']);
    const xml2 = '<testsuite name="s"><testcase name="t" file="f"/><testcase name="t" file="f"/><testcase name="u" file="f"/></testsuite>';
    expect(parseJunit(xml2).map((x) => x.id)).toEqual(['f::t', 'f::t #2', 'f::u']);
  });
  it('nested testsuite inherits parent file', () => {
    const t = parseJunit('<testsuites><testsuite name="o" file="cy/a.cy.ts"><testsuite name="i"><testcase name="t" classname="t"/></testsuite></testsuite></testsuites>');
    expect(t[0]?.file).toBe('cy/a.cy.ts');
  });
});
describe('normalizePath', () => {
  it('handles Windows drive letters and ..-prefixed names', async () => {
    const { normalizePath } = await import('../src/ids.js');
    expect(normalizePath('C:\\Repo\\test\\a.ts', 'c:/repo')).toBe('test/a.ts');
    expect(normalizePath('/repo/..foo/a.ts', '/repo')).toBe('..foo/a.ts');
    expect(normalizePath('/other/a.ts', '/repo')).toBe('/other/a.ts');
  });
});

it('testcase прямо внутри testsuites (node:test)', async () => {
  const { parseJunit } = await import('../src/junit.js');
  const xml = '<?xml version="1.0"?><testsuites><testcase name="a" time="0.1" classname="test" file="/r/t/a.mjs"/><testcase name="b" classname="test" file="/r/t/a.mjs"><failure message="x"/></testcase></testsuites>';
  const t = parseJunit(xml, { root: '/r' });
  expect(t.map((x) => [x.id, x.status])).toEqual([['t/a.mjs::a', 'passed'], ['t/a.mjs::b', 'failed']]);
});

it('node:test: top-level test + describe не дублируются', () => {
  const xml = '<testsuites><testcase name="top" classname="test" file="/r/a.mjs"/><testsuite name="grp"><testcase name="in" classname="test" file="/r/a.mjs"/></testsuite></testsuites>';
  expect(parseJunit(xml, { root: '/r' }).map((x) => x.id)).toEqual(['a.mjs::top', 'a.mjs::in']);
});
