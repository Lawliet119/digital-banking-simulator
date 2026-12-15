import { randomBytes } from 'node:crypto';
import { safeErrorMetadata } from '../logging/logging.options';
import { createPiiCipher } from './create-pii-cipher';
import { KmsKeyWrapper, type KmsPort } from './kms-key-wrapper';
import { LocalKeyWrapper, PiiCipher, PiiCipherError, PII_KEY_PROVIDER } from './pii-cipher';

const SECRET = 'unit-test-pii-encryption-key-at-least-32-chars';
const OWNER = '2e859a80-d4d0-471d-8cee-e9d0de9d4bc7';
const OTHER = '5b1f6c2e-8a3d-4e7f-9c21-0d4b6a8e1f37';
const VALUE = { dateOfBirth: '1995-04-12', permanentAddress: 'Số 1 Đường Mẫu', phoneNumber: null };

/** KMS stand-in: a data key is "wrapped" by remembering it under a random handle and its context. */
function fakeKms(): KmsPort & { calls: string[] } {
  const keys = new Map<string, { key: Buffer; context: string }>();
  const calls: string[] = [];
  return {
    calls,
    send: ((command: { constructor: { name: string }; input: Record<string, unknown> }) => {
      calls.push(command.constructor.name);
      const context = (command.input.EncryptionContext as { owner: string }).owner;
      if (command.constructor.name === 'GenerateDataKeyCommand') {
        const key = randomBytes(32);
        const handle = randomBytes(16);
        keys.set(handle.toString('hex'), { key, context });
        return Promise.resolve({ Plaintext: Buffer.from(key), CiphertextBlob: handle });
      }
      const found = keys.get(Buffer.from(command.input.CiphertextBlob as Buffer).toString('hex'));
      if (!found || found.context !== context) return Promise.reject(new Error('denied'));
      return Promise.resolve({ Plaintext: Buffer.from(found.key) });
    }) as KmsPort['send'],
  };
}

describe('PiiCipher (ADR-23)', () => {
  const local = () => createPiiCipher({ encryptionKey: SECRET });

  it('seals and opens, and the stored bytes show none of the values', async () => {
    const sealed = await local().seal(OWNER, VALUE);
    const stored = Buffer.concat([sealed.dek, sealed.data]).toString('latin1');
    expect(stored).not.toContain('1995-04-12');
    expect(stored).not.toContain(Buffer.from('Đường Mẫu', 'utf8').toString('latin1'));
    expect(sealed.dek[0]).toBe(PII_KEY_PROVIDER.LOCAL);
    await expect(local().open(OWNER, sealed)).resolves.toEqual(VALUE);
  });

  it('uses a fresh data key and IV on every seal', async () => {
    const cipher = local();
    const first = await cipher.seal(OWNER, VALUE);
    const second = await cipher.seal(OWNER, VALUE);
    expect(first.dek.equals(second.dek)).toBe(false);
    expect(first.data.equals(second.data)).toBe(false);
  });

  it('refuses a value moved to another row, a flipped byte, a wrong secret and a short value', async () => {
    const sealed = await local().seal(OWNER, VALUE);
    const flipped = Buffer.from(sealed.data);
    flipped[flipped.length - 1] ^= 1;
    const badKey = Buffer.from(sealed.dek);
    badKey[badKey.length - 1] ^= 1;
    const attempts = [
      local().open(OTHER, sealed),
      local().open(OWNER, { dek: sealed.dek, data: flipped }),
      local().open(OWNER, { dek: badKey, data: sealed.data }),
      local().open(OWNER, { dek: sealed.dek, data: Buffer.from([1, 2, 3]) }),
      createPiiCipher({ encryptionKey: `${SECRET}-other` }).open(OWNER, sealed),
    ];
    for (const attempt of attempts) await expect(attempt).rejects.toThrow(PiiCipherError);
  });

  it('never puts the plaintext in the error', async () => {
    const sealed = await local().seal(OWNER, VALUE);
    const error = await local()
      .open(OTHER, sealed)
      .catch((e: unknown) => e as Error);
    expect(String((error as Error).message)).not.toMatch(/1995|Mẫu/);
    expect(safeErrorMetadata(error)).toEqual({ errorType: 'Error', code: 'PII_CIPHER_FAILED' });
  });

  it('with no key configured neither seals nor opens', async () => {
    const none = createPiiCipher({});
    await expect(none.seal(OWNER, VALUE)).rejects.toThrow(/not configured/);
    const sealed = await local().seal(OWNER, VALUE);
    await expect(none.open(OWNER, sealed)).rejects.toThrow(PiiCipherError);
  });

  it('with KMS seals through KMS and still opens rows sealed with the local key', async () => {
    const kms = fakeKms();
    const older = await local().seal(OWNER, VALUE);
    const cipher = new PiiCipher([
      new KmsKeyWrapper('alias/dbs-test-pii', kms),
      new LocalKeyWrapper(SECRET),
    ]);
    const sealed = await cipher.seal(OWNER, VALUE);
    expect(sealed.dek[0]).toBe(PII_KEY_PROVIDER.KMS);
    await expect(cipher.open(OWNER, sealed)).resolves.toEqual(VALUE);
    await expect(cipher.open(OWNER, older)).resolves.toEqual(VALUE);
    await expect(cipher.open(OTHER, sealed)).rejects.toThrow(PiiCipherError);
    expect(kms.calls).toEqual(['GenerateDataKeyCommand', 'DecryptCommand', 'DecryptCommand']);
    // A process without the KMS key cannot open what KMS sealed.
    await expect(local().open(OWNER, sealed)).rejects.toThrow(PiiCipherError);
  });
});
