import { describe, expect, it } from 'vitest';
import Sanitizer from '../src/modules/sanitizer';

describe('Sanitizer', () => {
  it('redacts sensitive values embedded in console strings', () => {
    const message = 'Variables {"email":"test@example.invalid","password":"secret-value"}';

    expect(Sanitizer.sanitize(message)).toBe('Variables {"email":"[filtered]","password":"[filtered]"}');
  });

  it('redacts all sensitive keys recognized by the grouper', () => {
    const sensitiveKeys = [
      'auth', 'authorization', 'access_token', 'accesstoken', 'token', 'jwt', 'session', 'sessionid', 'session_id',
      'api_key', 'apikey', 'x-api-key', 'x-auth-token', 'bearer', 'client_secret', 'secret', 'credentials',
      'password', 'passwd', 'mysql_pwd', 'oldpassword', 'old-password', 'old_password',
      'newpassword', 'new-password', 'new_password', 'private_key', 'ssh_key',
      'card', 'cardnumber', 'card[number]', 'creditcard', 'credit_card', 'pan', 'pin', 'security_code',
      'stripetoken', 'cloudpayments_public_id', 'cloudpayments_secret', 'dsn', 'ssn', 'email',
    ];
    const message = `Variables {${sensitiveKeys.map(key => `"${key}":"sensitive"`).join(',')}}`;
    const sanitized = Sanitizer.sanitize(message) as string;

    expect(sanitized).not.toContain('"sensitive"');
    expect(sanitized.match(/\[filtered\]/g)).toHaveLength(sensitiveKeys.length);
  });

  it('still limits string length after redaction', () => {
    expect(Sanitizer.sanitize('x'.repeat(250))).toHaveLength(203);
  });
});
