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
    expect(t[1]?.failureMessage).toBe('expected 201, got 500');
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
