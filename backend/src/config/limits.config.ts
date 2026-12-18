import { registerAs } from '@nestjs/config';
import { parsePositiveMoney } from '../common/money';
import { validateEnv } from './validation.schema';

/** Business limits (docs/BRD.md BR-06) and protection thresholds (NFR-SEC-05, same file). */
export const limitsConfig = registerAs('limits', () => {
  const env = validateEnv(process.env);
  return {
    transfer: {
      /** Maximum amount of one transfer, in dong. `Money` (`bigint`): money is never a float (BR-01). */
      perTx: parsePositiveMoney(env.TRANSFER_LIMIT_PER_TX),
      /** Maximum total a source account may send per day (Vietnam time), in dong. */
      perDay: parsePositiveMoney(env.TRANSFER_LIMIT_PER_DAY),
      /** ADR-27: a transfer strictly above this also needs a code sent by email. */
      otpAbove: parsePositiveMoney(env.TRANSFER_OTP_THRESHOLD),
      /** ADR-27: and so does one that takes the customer's total of the day strictly above this. */
      otpDailyAbove: parsePositiveMoney(env.TRANSFER_OTP_DAILY_THRESHOLD),
      /** Bulkhead: transfers in flight on one account row, per api task (AccountConcurrencyLimiter). */
      accountConcurrency: env.TRANSFER_ACCOUNT_CONCURRENCY,
    },
    deposit: {
      /** Hard cap of one counter deposit, in dong. */
      perTx: parsePositiveMoney(env.DEPOSIT_LIMIT_PER_TX),
      /** Maker-checker: a deposit strictly above this waits for a second operator. */
      approvalThreshold: parsePositiveMoney(env.DEPOSIT_APPROVAL_THRESHOLD),
    },
    fourEyesRiskConfig: env.FOUR_EYES_RISK_CONFIG,
    idempotencyKeyRetentionDays: env.IDEMPOTENCY_KEY_RETENTION_DAYS,
    outbox: {
      /** Published outbox rows older than this are deleted by the cleanup job (DBS-92). */
      retentionDays: env.OUTBOX_RETENTION_DAYS,
      /** Dedup marks of the consumers; never shorter than the dead-letter queue retention. */
      processedEventsRetentionDays: env.PROCESSED_EVENTS_RETENTION_DAYS,
    },
    rateLimit: {
      transfersPerMinute: env.RATE_LIMIT_TRANSFERS_PER_MINUTE,
      requestsPerIpPerMinute: env.RATE_LIMIT_REQUESTS_PER_IP_PER_MINUTE,
      lookupsPerMinute: env.RATE_LIMIT_LOOKUPS_PER_MINUTE,
    },
    reconciliationIntervalMs: env.RECONCILIATION_INTERVAL_MS,
    /** How often the job reads the whole ledger again; between two such runs it adds only the new lines. */
    reconciliationFullIntervalMs: env.RECONCILIATION_FULL_INTERVAL_MS,
    /** ADR-17: settlement of deferred credits (donation accounts) by the worker. */
    deferredCredit: {
      intervalMs: env.DEFERRED_CREDIT_INTERVAL_MS,
      batchSize: env.DEFERRED_CREDIT_BATCH_SIZE,
    },
  };
});
