import { registerAs } from '@nestjs/config';
import { validateEnv } from './validation.schema';

/**
 * BL-452 (ADR-17): how often the worker looks for donations to summarize for the owner of a
 * donation account. Each account still gets at most one summary a minute. Kept apart from
 * `limitsConfig` like `relayConfig`: the summary job is its only reader.
 */
export const donationSummaryConfig = registerAs('donationSummary', () => {
  const env = validateEnv(process.env);
  return { intervalMs: env.DONATION_SUMMARY_INTERVAL_MS };
});
