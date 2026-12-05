import { parseEgressRule } from '@greenproof/engine';
import { describe, expect, it } from 'vitest';
import { parseRule } from '../src/egress/proxy.js';

describe('разбор записей egress: копия в прокси не расходится с engine', () => {
  it.each(['x.io', 'X.IO.', '*.cdn.example.org', 'x.io:8443', '[::1]:9000', '[::1]', '::1', '127.0.0.1:80', '*.', '', ' a.b ', 'a:b', '*.x.io:443'])('%j', (raw) => {
    expect(parseRule(raw)).toEqual(parseEgressRule(raw));
  });
});
