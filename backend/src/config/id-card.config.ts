import { registerAs } from '@nestjs/config';
import { validateEnv } from './validation.schema';

/**
 * Sign-up with the ID card QR (customers) and the transaction PIN (ADR-18). The key is absent only
 * on a deployed worker. `pinEnforced` is true everywhere but some test suites (see the schema).
 */
export const idCardConfig = registerAs('idCard', () => {
  const env = validateEnv(process.env);
  return { hmacKey: env.ID_CARD_HMAC_KEY, pinEnforced: env.TRANSACTION_PIN_ENFORCED };
});
