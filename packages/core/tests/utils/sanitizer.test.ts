import { describe, expect, it } from 'vitest';
import { SENSITIVE_DATA_KEYS, Sanitizer } from '../../src/utils/sanitizer';

describe('Sanitizer', () => {
  describe('sanitize', () => {
    it('should pass through strings within the length limit', () => {
      expect(Sanitizer.sanitize('hello')).toBe('hello');
    });

    it('should trim strings longer than maxStringLen', () => {
      const long = 'a'.repeat(201);
      const result = Sanitizer.sanitize(long);

      expect(result).toBe('a'.repeat(200) + '…');
    });

    it('should pass through short arrays unchanged', () => {
      expect(Sanitizer.sanitize([1, 2, 3])).toEqual([1, 2, 3]);
    });

    it('should truncate arrays over maxArrayLength items and append placeholder', () => {
      const arr = Array.from({ length: 12 }, (_, i) => i);
      const result = Sanitizer.sanitize(arr);

      expect(result).toHaveLength(11);
      expect(result[10]).toBe('<2 more items...>');
    });

    it('should sanitize nested objects recursively', () => {
      const longStr = 'a'.repeat(201);
      const longArr = Array.from({ length: 12 }, (_, i) => i);
      const obj = {
        foo: 'x',
        bar: longStr,
        baz: longArr
      }
      const result = Sanitizer.sanitize(obj);

      expect(result.foo).toBe('x');
      expect(result.bar).toBe('a'.repeat(200) + '…');
      expect(result.baz).toHaveLength(11);
      expect(result.baz[10]).toBe('<2 more items...>');
    });

    it('should replace objects with more than 20 keys with placeholder', () => {
      const big: Record<string, number> = {};

      for (let i = 0; i < 21; i++) {
        big[`k${i}`] = i;
      }

      expect(Sanitizer.sanitize(big)).toBe('<big object>');
    });

    it('should replace deeply nested objects with placeholder', () => {
      const deep = { a: { b: { c: { d: { e: { f: 'bottom' } } } } } };
      const result = Sanitizer.sanitize(deep);

      expect(result.a.b.c.d.e).toBe('<deep object>');
    });

    it('should format a class (not constructed) as "<class Name>"', () => {
      class Foo {}

      expect(Sanitizer.sanitize(Foo)).toBe('<class Foo>');
    });

    it('should format a class instance as "<instance of Name>"', () => {
      class Foo {}

      expect(Sanitizer.sanitize(new Foo())).toBe('<instance of Foo>');
    });

    it('should replace circular references with placeholder', () => {
      const obj: any = { a: 1 };

      obj.self = obj;

      const result = Sanitizer.sanitize(obj);

      expect(result.self).toBe('<circular>');
    });

    it.each([
      { label: 'number', value: 42 },
      { label: 'boolean', value: true },
      { label: 'null', value: null },
    ])('should pass through $label primitives unchanged', ({ value }) => {
      expect(Sanitizer.sanitize(value)).toBe(value);
    });
  });
  describe('sensitive strings', () => {
    it.each(SENSITIVE_DATA_KEYS)('redacts sensitive key %s while preserving valid JSON', (key) => {
      const message = `Variables {"${key}":"sensitive","safe":"visible"}`;
      const sanitized = Sanitizer.sanitize(message) as string;

      expect(sanitized.startsWith('Variables ')).toBe(true);
      expect(JSON.parse(sanitized.slice('Variables '.length))).toEqual({ [key]: '[filtered]', safe: 'visible' });
    });

    it.each(['refresh_token', 'user_token', 'refreshToken'])('redacts token suffix key %s', (key) => {
      expect(Sanitizer.sanitize(`{"${key}":"sensitive"}`)).toBe(`{"${key}":"[filtered]"}`);
    });

    it.each([
      'Variables {"userId":"user-123","message":"ordinary text"}',
      'Variables {"emailAddress":"person@example.invalid","label":"ordinary"}',
      'Variables {"note":"password is mentioned in prose","count":42}',
      '{"note":"password: inside"}',
    ])('preserves ordinary string data: %s', (message) => {
      expect(Sanitizer.sanitize(message)).toBe(message);
    });

    it('parses JSON strings and sanitizes them through object key filtering', () => {
      const message = '  {"profile":{"email":"tester@example.invalid","name":"Ada"},"password":"secret"}';
      const sanitized = Sanitizer.sanitize(message) as string;

      expect(JSON.parse(sanitized)).toEqual({
        profile: { email: '[filtered]', name: 'Ada' },
        password: '[filtered]',
      });
    });

    it('fuzzes JSON.stringify payloads and keeps sanitized results valid JSON', () => {
      const assertSensitiveValuesAreFiltered = (value: unknown): void => {
        if (Array.isArray(value)) {
          value.forEach(assertSensitiveValuesAreFiltered);

          return;
        }

        if (value === null || typeof value !== 'object') {
          return;
        }

        Object.entries(value).forEach(([key, child]) => {
          const normalizedKey = key.toLowerCase();
          const isSensitive = SENSITIVE_DATA_KEYS.includes(
            normalizedKey as typeof SENSITIVE_DATA_KEYS[number]
          ) || /^[a-z0-9]+[_-]?token$/i.test(key);

          if (isSensitive) {
            expect(child).toBe('[filtered]');
          } else {
            assertSensitiveValuesAreFiltered(child);
          }
        });
      };

      for (let index = 0; index < 100; index++) {
        const payload = {
          [SENSITIVE_DATA_KEYS[index % SENSITIVE_DATA_KEYS.length]]: `secret-${index}`,
          profile: {
            email: `person-${index}@example.invalid`,
            name: `User ${index}`,
          },
          items: [
            { token: `token-${index}`, label: `item-${index}` },
            { password: `password-${index}`, active: index % 2 === 0 },
          ],
          user_token: `user-token-${index}`,
        };
        const serialized = JSON.stringify(payload);
        const sanitized = Sanitizer.sanitize(serialized) as string;
        const parsed = JSON.parse(sanitized);

        assertSensitiveValuesAreFiltered(parsed);
        expect(parsed.profile.name).toBe(payload.profile.name);
        expect(parsed.items[0].label).toBe(payload.items[0].label);
      }
    });

    it('redacts a stringified console object without damaging its JSON syntax', () => {
      const message = 'Variables {"email":"test@example.invalid","password":"secret-value"}';

      expect(Sanitizer.sanitize(message)).toBe('Variables {"email":"[filtered]","password":"[filtered]"}');
    });

    it.each([
      ['size 5" {"password":"secret"}', 'size 5" {"password":"[filtered]"}'],
      ['He said "hi {"token":"secret"}', 'He said "hi {"token":"[filtered]"}'],
    ])('redacts quoted fields after an unmatched quote', (message, expected) => {
      expect(Sanitizer.sanitize(message)).toBe(expected);
    });

    it('redacts double-escaped JSON and the pwd alias', () => {
      const message = String.raw`{\"token\":\"secret\"}`;

      expect(Sanitizer.sanitize(message)).toBe(String.raw`{\"token\":\"[filtered]\"}`);
      expect(Sanitizer.sanitize('{"pwd":"secret"}')).toBe('{"pwd":"[filtered]"}');
    });

    it('matches sensitive keys case-insensitively', () => {
      expect(Sanitizer.sanitize('{"PASSWORD":"secret"}')).toBe('{"PASSWORD":"[filtered]"}');
    });

    it('redacts single-quoted and unquoted key formats', () => {
      expect(Sanitizer.sanitize("Variables {'password': 'secret'}")).toBe("Variables {'password': '[filtered]'}");
      expect(Sanitizer.sanitize('Variables {password: secret, safe: visible}')).toBe('Variables {password: "[filtered]", safe: visible}');
      expect(Sanitizer.sanitize('password: secret')).toBe('password: "[filtered]"');
    });

    it('redacts query parameters, fragment parameters, and authorization headers', () => {
      expect(Sanitizer.sanitize('/login?token=secret&next=/home')).toBe('/login?token=[filtered]&next=/home');
      expect(Sanitizer.sanitize('#access_token=secret')).toBe('#access_token=[filtered]');
      expect(Sanitizer.sanitize('Authorization: Basic credential')).toBe('Authorization: [filtered]');
    });

    it('redacts equals assignments in plain strings and after contractions', () => {
      expect(Sanitizer.sanitize('password=secret')).toBe('password=[filtered]');
      expect(Sanitizer.sanitize("don't log password: hunter2")).toBe('don\'t log password: "[filtered]"');
    });

    it('processes long strings with many sensitive assignments', () => {
      const message = 'password=secret&'.repeat(6000);
      const sanitized = Sanitizer.sanitize(message) as string;

      expect(sanitized).toHaveLength(201);
      expect(sanitized).not.toContain('secret');
    });

    it('keeps scanning fields after values ending in escaped backslashes', () => {
      const evenBackslashes = String.raw`{"password":"a\\","token":"secret"}`;
      const oddBackslash = String.raw`{"password":"a\","token":"secret"}`;
      const expected = '{"password":"[filtered]","token":"[filtered]"}';

      expect(Sanitizer.sanitize(evenBackslashes)).toBe(expected);
      expect(Sanitizer.sanitize(oddBackslash)).toBe(expected);
    });
    it('redacts sensitive array and object values and then trims the result', () => {
      const arrayMessage = `{"password":[${'"secret",'.repeat(30)}],"safe":"visible"}`;
      const objectMessage = '{"password":{"nested":{"value":"secret"}},"safe":"visible"}';

      expect(JSON.parse(Sanitizer.sanitize(arrayMessage) as string)).toEqual({ password: '[filtered]', safe: 'visible' });
      expect(JSON.parse(Sanitizer.sanitize(objectMessage) as string)).toEqual({ password: '[filtered]', safe: 'visible' });
    });
  });

});
