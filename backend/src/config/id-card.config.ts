import { registerAs } from '@nestjs/config';
import { validateEnv } from './validation.schema';

/** Sign-up with the ID card QR (customers). The key is absent only on a deployed worker. */
export const idCardConfig = registerAs('idCard', () => {
  const env = validateEnv(process.env);
  return { hmacKey: env.ID_CARD_HMAC_KEY };
});
