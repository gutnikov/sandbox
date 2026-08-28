import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  timingSafeEqual,
  createHash,
} from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

/**
 * Envelope encryption (design.md decision 5): every connection owns a data key,
 * the data key is wrapped by the master key, and only wrapped keys reach the database.
 */
export interface SecretCipher {
  /** Mint a data key for a new connection, returning it with its wrapped form. */
  createDataKey(): { dataKey: Buffer; wrappedKey: Buffer };
  unwrapDataKey(wrappedKey: Buffer): Buffer;
  seal(dataKey: Buffer, plaintext: string): Buffer;
  open(dataKey: Buffer, sealed: Buffer): string;
}

function encrypt(key: Buffer, plaintext: Buffer): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

function decrypt(key: Buffer, sealed: Buffer): Buffer {
  if (sealed.length < IV_BYTES + TAG_BYTES) throw new Error('ciphertext is truncated');
  const iv = sealed.subarray(0, IV_BYTES);
  const tag = sealed.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
  const body = sealed.subarray(IV_BYTES + TAG_BYTES);
  const decipher = createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]);
}

export function createSecretCipher(masterKeyBase64: string): SecretCipher {
  const masterKey = Buffer.from(masterKeyBase64, 'base64');
  if (masterKey.length !== KEY_BYTES) throw new Error('master key must be 32 bytes');

  return {
    createDataKey() {
      const dataKey = randomBytes(KEY_BYTES);
      return { dataKey, wrappedKey: encrypt(masterKey, dataKey) };
    },
    unwrapDataKey(wrappedKey) {
      const dataKey = decrypt(masterKey, wrappedKey);
      if (dataKey.length !== KEY_BYTES) throw new Error('unwrapped data key has the wrong length');
      return dataKey;
    },
    seal(dataKey, plaintext) {
      if (dataKey.length !== KEY_BYTES) throw new Error('data key must be 32 bytes');
      return encrypt(dataKey, Buffer.from(plaintext, 'utf8'));
    },
    open(dataKey, sealed) {
      return decrypt(dataKey, sealed).toString('utf8');
    },
  };
}

/** Session and deploy-webhook secrets are compared by hash, in constant time. */
export function hashSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

export function secretMatches(secret: string, expectedHash: string): boolean {
  const actual = Buffer.from(hashSecret(secret), 'hex');
  const expected = Buffer.from(expectedHash, 'hex');
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

export function generateSecret(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}
