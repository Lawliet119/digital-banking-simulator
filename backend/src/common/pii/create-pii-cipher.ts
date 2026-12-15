import { createKmsClient, KmsKeyWrapper } from './kms-key-wrapper';
import { type KeyWrapper, LocalKeyWrapper, PiiCipher } from './pii-cipher';

export interface PiiKeySettings {
  /** Secret the local key-encryption key is derived from. */
  encryptionKey?: string;
  /** When set, new rows are sealed with AWS KMS; rows sealed with the local key still open. */
  kmsKeyId?: string;
  region?: string;
}

/** With neither key the cipher exists but every seal and open fails: a worker never needs one. */
export function createPiiCipher(settings: PiiKeySettings): PiiCipher {
  const wrappers: KeyWrapper[] = [];
  if (settings.kmsKeyId) {
    wrappers.push(new KmsKeyWrapper(settings.kmsKeyId, createKmsClient(settings.region)));
  }
  if (settings.encryptionKey) wrappers.push(new LocalKeyWrapper(settings.encryptionKey));
  return new PiiCipher(wrappers);
}
