import { parseEgressRule } from '@greenproof/engine';
import { describe, expect, it } from 'vitest';
import { parseRule } from '../src/egress/proxy.js';

describe('разбор записей egress: копия в прокси не расходится с engine', () => {
  it.each(['x.io', 'X.IO.', '*.cdn.example.org', 'x.io:8443', '[::1]:9000', '[::1]', '::1', '127.0.0.1:80', '*.', '', ' a.b ', 'a:b', '*.x.io:443'])('%j', (raw) => {
    expect(parseRule(raw)).toEqual(parseEgressRule(raw));
  });
});

describe('buildAllowList: стенд из деплоя PR', () => {
  it('base_url деплоя PR открывает ровно свой хост (80 и 443) и не затрагивает base_url репозитория', async () => {
    const { buildAllowList } = await import('../src/allow-list.js');
    const list = buildAllowList({ baseUrl: 'https://pr-42.preview.example.com', apiUrl: 'https://api.greenproof.test' });
    expect(list).toContain('pr-42.preview.example.com:443');
    expect(list).toContain('pr-42.preview.example.com:80');
    expect(list.some((e) => e.includes('stand.example.com'))).toBe(false);
  });
});
