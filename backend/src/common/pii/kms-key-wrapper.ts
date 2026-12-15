import { DecryptCommand, GenerateDataKeyCommand, KMSClient } from '@aws-sdk/client-kms';
import { type KeyWrapper, PiiCipherError, PII_KEY_PROVIDER } from './pii-cipher';

/** The two KMS calls used; a test passes a fake, production a real `KMSClient`. */
export type KmsPort = Pick<KMSClient, 'send'>;

/**
 * Data keys made and unwrapped by AWS KMS: the key-encryption key never leaves KMS and every unwrap
 * is a CloudTrail record. The encryption context binds the wrapped key to the row's owner.
 */
export class KmsKeyWrapper implements KeyWrapper {
  readonly provider = PII_KEY_PROVIDER.KMS;

  constructor(
    private readonly keyId: string,
    private readonly client: KmsPort,
  ) {}

  async createDataKey(context: string): Promise<{ key: Buffer; wrapped: Buffer }> {
    const out = await this.client.send(
      new GenerateDataKeyCommand({
        KeyId: this.keyId,
        KeySpec: 'AES_256',
        EncryptionContext: { owner: context },
      }),
    );
    if (!out.Plaintext || !out.CiphertextBlob) throw new PiiCipherError('KMS returned no data key');
    return { key: Buffer.from(out.Plaintext), wrapped: Buffer.from(out.CiphertextBlob) };
  }

  async unwrapDataKey(wrapped: Buffer, context: string): Promise<Buffer> {
    const out = await this.client.send(
      new DecryptCommand({
        KeyId: this.keyId,
        CiphertextBlob: wrapped,
        EncryptionContext: { owner: context },
      }),
    );
    if (!out.Plaintext) throw new PiiCipherError();
    return Buffer.from(out.Plaintext);
  }
}

export function createKmsClient(region: string | undefined): KMSClient {
  return new KMSClient({ region, maxAttempts: 3 });
}
