import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

/**
 * Envelope encryption of the PII columns (P4, ADR-23). Every row has its own random data key (DEK)
 * that seals the row's fields with AES-256-GCM; the DEK itself is stored wrapped by a key-encryption
 * key that never reaches the database. A stolen dump or a stray SELECT therefore shows bytes only.
 *
 * Both layers authenticate a `context` (the row's owner): a sealed value copied onto another row does
 * not open there.
 */
export interface KeyWrapper {
  /** Stored as the first byte of the wrapped key, so a row says which wrapper opens it. */
  readonly provider: number;
  createDataKey(context: string): Promise<{ key: Buffer; wrapped: Buffer }>;
  unwrapDataKey(wrapped: Buffer, context: string): Promise<Buffer>;
}

export const PII_KEY_PROVIDER = { LOCAL: 1, KMS: 2 } as const;

/** What one row stores: the wrapped data key and the sealed fields. */
export interface SealedPii {
  dek: Buffer;
  data: Buffer;
}

/** Fixed message: never echoes the ciphertext, the plaintext or the key. */
export class PiiCipherError extends Error {
  /** The only part of this error the logger keeps (`safeErrorMetadata`). */
  readonly code = 'PII_CIPHER_FAILED';

  constructor(message = 'Stored personal data could not be decrypted') {
    super(message);
    this.name = 'PiiCipherError';
  }
}

const FORMAT_V1 = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;

function seal(key: Buffer, plaintext: Buffer, aad: string): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

function open(key: Buffer, sealed: Buffer, aad: string): Buffer {
  if (sealed.length < IV_BYTES + TAG_BYTES) throw new PiiCipherError();
  const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, IV_BYTES), {
    authTagLength: TAG_BYTES,
  });
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(sealed.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  return Buffer.concat([decipher.update(sealed.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]);
}

const dataAad = (context: string) => `dbs:pii:v1:${context}`;
const keyAad = (context: string) => `dbs:pii:dek:v1:${context}`;

/** Wraps data keys with a key derived from a configured secret (Secrets Manager in AWS). */
export class LocalKeyWrapper implements KeyWrapper {
  readonly provider = PII_KEY_PROVIDER.LOCAL;
  private readonly kek: Buffer;

  constructor(secret: string) {
    this.kek = Buffer.from(hkdfSync('sha256', secret, 'dbs-pii', 'kek-v1', 32));
  }

  createDataKey(context: string): Promise<{ key: Buffer; wrapped: Buffer }> {
    const key = randomBytes(32);
    return Promise.resolve({ key, wrapped: seal(this.kek, key, keyAad(context)) });
  }

  unwrapDataKey(wrapped: Buffer, context: string): Promise<Buffer> {
    // Inside the promise chain: a tampered key rejects, it does not throw from the call itself.
    return Promise.resolve().then(() => open(this.kek, wrapped, keyAad(context)));
  }
}

/** Seals with the first wrapper; opens with whichever wrapper the row was sealed by. */
export class PiiCipher {
  constructor(private readonly wrappers: readonly KeyWrapper[]) {}

  async seal(context: string, value: object): Promise<SealedPii> {
    const wrapper = this.wrappers[0];
    if (!wrapper) throw new PiiCipherError('PII encryption key is not configured');
    const { key, wrapped } = await wrapper.createDataKey(context);
    try {
      const body = seal(key, Buffer.from(JSON.stringify(value), 'utf8'), dataAad(context));
      return {
        dek: Buffer.concat([Buffer.from([wrapper.provider]), wrapped]),
        data: Buffer.concat([Buffer.from([FORMAT_V1]), body]),
      };
    } finally {
      key.fill(0);
    }
  }

  async open<T>(context: string, sealed: SealedPii): Promise<T> {
    const wrapper = this.wrappers.find(w => w.provider === sealed.dek[0]);
    if (!wrapper || sealed.data[0] !== FORMAT_V1) throw new PiiCipherError();
    try {
      const key = await wrapper.unwrapDataKey(sealed.dek.subarray(1), context);
      try {
        const plaintext = open(key, sealed.data.subarray(1), dataAad(context));
        return JSON.parse(plaintext.toString('utf8')) as T;
      } finally {
        key.fill(0);
      }
    } catch {
      throw new PiiCipherError();
    }
  }
}
