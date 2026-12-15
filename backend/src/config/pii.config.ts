import { registerAs } from '@nestjs/config';
import { validateEnv } from './validation.schema';

/**
 * Encryption of the PII columns (ADR-23). The local key is absent only on a deployed worker, which
 * reads none of them; `PII_KMS_KEY_ID` switches new rows to AWS KMS.
 */
export const piiConfig = registerAs('pii', () => {
  const env = validateEnv(process.env);
  return {
    encryptionKey: env.PII_ENCRYPTION_KEY,
    kmsKeyId: env.PII_KMS_KEY_ID || undefined,
    region: env.AWS_REGION,
  };
});
