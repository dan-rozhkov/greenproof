import { describe, expect, it } from 'vitest';
import { hostKey, isLoopbackHost, isLoopbackUrl } from '../src/local.js';

describe('local', () => {
  it('isLoopbackHost: пять loopback-хостов', () => {
    for (const h of ['localhost', '127.0.0.1', '[::1]', '::1', '0.0.0.0']) expect(isLoopbackHost(h)).toBe(true);
    expect(isLoopbackHost('LocalHost')).toBe(true);
    expect(isLoopbackHost('example.com')).toBe(false);
    expect(isLoopbackHost('10.0.0.1')).toBe(false);
  });
  it('isLoopbackUrl', () => {
    expect(isLoopbackUrl('http://localhost:3000')).toBe(true);
    expect(isLoopbackUrl('http://[::1]:3000/x')).toBe(true);
    expect(isLoopbackUrl('https://stage.example.com')).toBe(false);
    expect(isLoopbackUrl('не url')).toBe(false);
  });
  it('hostKey: порт по умолчанию и нижний регистр', () => {
    expect(hostKey(new URL('http://LocalHost:3000/x'))).toBe('localhost:3000');
    expect(hostKey(new URL('http://example.com'))).toBe('example.com:80');
    expect(hostKey(new URL('https://example.com/a'))).toBe('example.com:443');
  });
});

describe('proxyAppOptions', () => {
  it('auto — loopbackIsApp, список — appOrigins, пусто и undefined — без опций', async () => {
    const { proxyAppOptions } = await import('../src/local.js');
    expect(proxyAppOptions('auto')).toEqual({ loopbackIsApp: true });
    expect(proxyAppOptions(['http://localhost:4000'])).toEqual({ appOrigins: ['http://localhost:4000'] });
    expect(proxyAppOptions([])).toEqual({});
    expect(proxyAppOptions(undefined)).toEqual({});
  });
});
