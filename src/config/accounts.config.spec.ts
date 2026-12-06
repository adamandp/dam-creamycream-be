import { ConfigService } from '@nestjs/config';
import { generateKeyPairSync } from 'node:crypto';
import { AccountsConfig } from './accounts.config';

describe('Accounts public key configuration', () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });
  const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const der = publicKey
    .export({ type: 'spki', format: 'der' })
    .toString('base64');
  const config = (key: string, roleOverrides: Record<string, string> = {}) =>
    new ConfigService({
      ACCESS_TOKEN_PUBLIC_KEY: key,
      ACCOUNTS_SERVICE_URL: 'https://accounts.example.com',
      ROLE_STORE_ADMIN: 'STORE_ADMIN',
      ROLE_CUSTOMER: 'CUSTOMER',
      FRONTEND_ORIGINS: 'https://store.example.com',
      ...roleOverrides,
    });
  it.each([pem, pem.replace(/\n/g, '\\n'), der])(
    'normalizes supported public key formats',
    (key) => expect(new AccountsConfig(config(key)).publicKey).toBe(pem),
  );
  it.each([
    'invalid',
    privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  ])('rejects invalid or private keys', (key) =>
    expect(() => new AccountsConfig(config(key))).toThrow(
      'Expected a public RSA key',
    ),
  );
  it.each(['ACCOUNT_ADMIN', 'GUEST', 'PASSWORD_CHANGE_REQUIRED'])(
    'rejects reserved non-commerce role %s',
    (role) => {
      expect(
        () => new AccountsConfig(config(pem, { ROLE_CUSTOMER: role })),
      ).toThrow('Invalid accounts security configuration');
      expect(
        () => new AccountsConfig(config(pem, { ROLE_STORE_ADMIN: role })),
      ).toThrow('Invalid accounts security configuration');
    },
  );
  it.each(['customer', 'INVALID ROLE', 'A'.repeat(31), ''])(
    'rejects malformed application role %s',
    (role) => {
      expect(
        () => new AccountsConfig(config(pem, { ROLE_CUSTOMER: role })),
      ).toThrow('Invalid accounts security configuration');
    },
  );
  it('accepts distinct pre-provisioned application role codes', () => {
    expect(
      new AccountsConfig(
        config(pem, { ROLE_CUSTOMER: 'SHOPPER', ROLE_STORE_ADMIN: 'MERCHANT' }),
      ).roles,
    ).toEqual({ CUSTOMER: 'SHOPPER', STORE_ADMIN: 'MERCHANT' });
  });
});
