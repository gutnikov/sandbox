import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  createSecretCipher,
  generateSecret,
  hashSecret,
  secretMatches,
} from '../src/lib/crypto.js';

const masterKey = randomBytes(32).toString('base64');

function flipLastByte(buffer: Buffer): void {
  const last = buffer.length - 1;
  buffer.writeUInt8(buffer.readUInt8(last) ^ 0xff, last);
}

describe('envelope encryption', () => {
  it('round trips a secret through a wrapped data key', () => {
    const cipher = createSecretCipher(masterKey);
    const { dataKey, wrappedKey } = cipher.createDataKey();
    const sealed = cipher.seal(dataKey, 'gho_averysecretaccesstokenvalue');

    const reopened = cipher.open(cipher.unwrapDataKey(wrappedKey), sealed);
    expect(reopened).toBe('gho_averysecretaccesstokenvalue');
  });

  it('never stores the plaintext in the ciphertext', () => {
    const cipher = createSecretCipher(masterKey);
    const { dataKey } = cipher.createDataKey();
    const sealed = cipher.seal(dataKey, 'gho_averysecretaccesstokenvalue');
    expect(sealed.toString('utf8')).not.toContain('gho_');
  });

  it('produces a different ciphertext for the same plaintext', () => {
    const cipher = createSecretCipher(masterKey);
    const { dataKey } = cipher.createDataKey();
    expect(cipher.seal(dataKey, 'same').equals(cipher.seal(dataKey, 'same'))).toBe(false);
  });

  it('detects tampering with the ciphertext', () => {
    const cipher = createSecretCipher(masterKey);
    const { dataKey } = cipher.createDataKey();
    const sealed = cipher.seal(dataKey, 'token');
    flipLastByte(sealed);
    expect(() => cipher.open(dataKey, sealed)).toThrow();
  });

  it('detects tampering with the wrapped data key', () => {
    const cipher = createSecretCipher(masterKey);
    const { wrappedKey } = cipher.createDataKey();
    flipLastByte(wrappedKey);
    expect(() => cipher.unwrapDataKey(wrappedKey)).toThrow();
  });

  it('refuses a data key sealed under a different master key', () => {
    const first = createSecretCipher(masterKey);
    const second = createSecretCipher(randomBytes(32).toString('base64'));
    const { wrappedKey } = first.createDataKey();
    expect(() => second.unwrapDataKey(wrappedKey)).toThrow();
  });

  it('rejects a master key of the wrong size', () => {
    expect(() => createSecretCipher(randomBytes(16).toString('base64'))).toThrow(/32 bytes/);
  });

  it('compares secrets by hash without leaking them', () => {
    const secret = generateSecret();
    const hash = hashSecret(secret);
    expect(hash).not.toContain(secret);
    expect(secretMatches(secret, hash)).toBe(true);
    expect(secretMatches(generateSecret(), hash)).toBe(false);
  });
});
