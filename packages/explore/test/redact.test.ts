import { describe, it, expect } from 'vitest';
import { redact } from '../src/redact.js';

describe('redact', () => {
  it('прячет поля с чувствительными ключами на любой глубине', () => {
    const out = redact({ token: 'x', nested: { Password: 'y', ok: 1 }, list: [{ 'api-key': 'k' }] }, []);
    expect(out).toEqual({ token: '***', nested: { Password: '***', ok: 1 }, list: [{ 'api-key': '***' }] });
  });
  it('заменяет вхождение секрета в строке и не мутирует вход', () => {
    const input = { text: 'Bearer hunter2 and hunter2', n: 5 };
    const out = redact(input, ['hunter2']);
    expect(out.text).toBe('Bearer *** and ***');
    expect(input.text).toBe('Bearer hunter2 and hunter2');
  });
  it('пустые секреты игнорируются', () => {
    expect(redact({ a: 'abc' }, [''])).toEqual({ a: 'abc' });
  });
});
