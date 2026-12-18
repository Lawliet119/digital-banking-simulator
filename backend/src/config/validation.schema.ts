import * as Joi from 'joi';
import { MoneyError, parsePositiveMoney } from '../common/money';
import {
  RELAY_BATCH_SIZE_MAX,
  RELAY_BATCH_SIZE_MIN,
  RELAY_DEFAULT_BATCH_SIZE,
  RELAY_DEFAULT_IDLE_DELAY_MS,
  RELAY_IDLE_DELAY_MAX_MS,
  RELAY_IDLE_DELAY_MIN_MS,
} from './relay.defaults';

function validatePositiveMoneyString(
  value: string,
  helpers: Joi.CustomHelpers,
): string | Joi.ErrorReport {
  try {
    parsePositiveMoney(value);
    return value;
  } catch (error) {
    if (error instanceof MoneyError) {
      return helpers.error('any.invalid');
    }
    throw error;
  }
}

/**
 * The validated shape of the environment. Money-like values stay strings here and become
 * `bigint` in the config factories (BR-01: money is an integer number of dong, never a float).
 */
export interface Env {
  NODE_ENV: 'development' | 'test' | 'staging' | 'production';
  PORT: number;
  APP_ROLE: 'api' | 'worker' | 'both';
  WORKER_JOBS: string;
  LOG_LEVEL: 'fatal' | 'error' | 'warn' | 'log' | 'debug' | 'verbose';
  CORS_ORIGINS: string;
  TRUST_PROXY_HOPS: number;
  HTTP_DRAIN_TIMEOUT_MS: number;

  DATABASE_URL: string;
  DB_HOST?: string;
  DB_PORT?: string;
  DB_NAME?: string;
  DB_USER?: string;
  DB_PASSWORD?: string;
  REDIS_HOST?: string;
  REDIS_PORT?: string;
  REDIS_AUTH_TOKEN?: string;
  DATABASE_POOL_MAX: number;
  DATABASE_SSL: boolean;
  DATABASE_SSL_CA_PATH?: string;
  DATABASE_LOCK_TIMEOUT_MS: number;
  DATABASE_STATEMENT_TIMEOUT_MS: number;
  DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS: number;

  REDIS_URL: string;
  REDIS_COMMAND_TIMEOUT_MS: number;

  AWS_REGION: string;
  SQS_ENDPOINT?: string;
  SQS_RISK_QUEUE_URL?: string;
  SQS_NOTIFICATION_QUEUE_URL?: string;
  SQS_GRAPH_QUEUE_URL?: string;

  COGNITO_USER_POOL_ID?: string;
  COGNITO_CLIENT_ID?: string;
  COGNITO_ISSUER?: string;
  ID_CARD_HMAC_KEY?: string;
  PII_ENCRYPTION_KEY?: string;
  PII_KMS_KEY_ID?: string;
  TRANSACTION_PIN_ENFORCED: boolean;
  FOUR_EYES_RISK_CONFIG: boolean;
  AUTH_MODE: 'cognito' | 'local';
  AUTH_LOCAL_JWKS_PATH?: string;
  ACCESS_TOKEN_TTL_SECONDS: number;
  JWKS_REFETCH_COOLDOWN_MS: number;

  TRANSFER_LIMIT_PER_TX: string;
  DEPOSIT_LIMIT_PER_TX: string;
  DEPOSIT_APPROVAL_THRESHOLD: string;
  DISPUTE_WINDOW_DAYS: number;
  TRANSFER_LIMIT_PER_DAY: string;
  TRANSFER_OTP_THRESHOLD: string;
  TRANSFER_OTP_DAILY_THRESHOLD: string;
  MAIL_FROM?: string;
  LOCAL_MAIL_DIR?: string;
  TRANSFER_ACCOUNT_CONCURRENCY: number;
  IDEMPOTENCY_KEY_RETENTION_DAYS: number;
  OUTBOX_RETENTION_DAYS: number;
  PROCESSED_EVENTS_RETENTION_DAYS: number;
  RATE_LIMIT_TRANSFERS_PER_MINUTE: number;
  RATE_LIMIT_REQUESTS_PER_IP_PER_MINUTE: number;
  RATE_LIMIT_LOOKUPS_PER_MINUTE: number;

  RECONCILIATION_INTERVAL_MS: number;
  RECONCILIATION_FULL_INTERVAL_MS: number;
  DEFERRED_CREDIT_INTERVAL_MS: number;
  DEFERRED_CREDIT_BATCH_SIZE: number;
  DONATION_SUMMARY_INTERVAL_MS: number;
  OUTBOX_RELAY_IDLE_DELAY_MS: number;
  OUTBOX_RELAY_BATCH_SIZE: number;
  METRICS_EMF?: boolean;
  METRICS_FLUSH_MS: number;

  NEO4J_URI?: string;
  NEO4J_USER: string;
  NEO4J_PASSWORD?: string;
  NEO4J_DATABASE: string;
  NEO4J_READ_TIMEOUT_MS: number;
  GRAPH_DELAYED_MARK_MS: number;
  GRAPH_DELAYED_MARK_168_MS: number;
}

const isDeployed = Joi.valid('staging', 'production');

/** Not a secret: only for development and test databases (see ID_CARD_HMAC_KEY). */
export const DEVELOPMENT_ID_CARD_HMAC_KEY = 'development-only-id-card-hmac-key-not-secret';
/** Not a secret: only for development and test databases (see PII_ENCRYPTION_KEY). */
export const DEVELOPMENT_PII_ENCRYPTION_KEY = 'development-only-pii-encryption-key-not-secret';

export const validationSchema = Joi.object<Env>({
  NODE_ENV: Joi.string()
    .valid('development', 'test', 'staging', 'production')
    .default('development'),
  PORT: Joi.number().port().default(3000),
  APP_ROLE: Joi.string().valid('api', 'worker', 'both').default('both'),
  // BL-460: which jobs a worker runs, `core` and/or `graph` (app-role.ts). Unset runs both.
  WORKER_JOBS: Joi.string()
    .pattern(/^\s*(core|graph)\s*(,\s*(core|graph)\s*)*$/i)
    .default('core,graph'),
  LOG_LEVEL: Joi.string().valid('fatal', 'error', 'warn', 'log', 'debug', 'verbose').default('log'),
  CORS_ORIGINS: Joi.string().allow('').default(''),
  // How many reverse proxies (the ALB) sit in front. Per-IP rate limiting keys on the client IP:
  // 0 behind the ALB makes every client share the ALB's address, so a deployed environment
  // (staging or production, both behind an ALB) must state it.
  TRUST_PROXY_HOPS: Joi.number().when('NODE_ENV', {
    is: isDeployed,
    then: Joi.number().integer().min(1).max(5).required(),
    otherwise: Joi.number().integer().min(0).max(5).default(0),
  }),
  // BL-381: how long SIGTERM waits for running requests. Keep it below the task's `stopTimeout`
  // (30 s for the api, 120 s at most on Fargate), which ends the process whatever is running.
  HTTP_DRAIN_TIMEOUT_MS: Joi.number().integer().min(0).max(110_000).default(25_000),

  DATABASE_URL: Joi.string()
    .uri({ scheme: ['postgres', 'postgresql'] })
    .required(),
  // Parts of DATABASE_URL for ECS (env.bootstrap joins them when DATABASE_URL is not set). Not read
  // anywhere else; DATABASE_URL stays required, so an incomplete set fails here with a clear error.
  DB_HOST: Joi.string(),
  DB_PORT: Joi.string(),
  DB_NAME: Joi.string(),
  DB_USER: Joi.string(),
  DB_PASSWORD: Joi.string(),
  DATABASE_POOL_MAX: Joi.number().integer().min(1).max(50).default(10),
  // NFR-SEC-03: connections to the database are encrypted in every deployed environment.
  // Staging talks to a real RDS over the same cloud network as production.
  DATABASE_SSL: Joi.boolean().when('NODE_ENV', {
    is: isDeployed,
    then: Joi.boolean().valid(true).required(),
    otherwise: Joi.boolean().default(false),
  }),

  // CA bundle for verifying the server certificate (Node does not trust the RDS CA by default).
  // Without TLS it would be silently ignored while the connection stays unencrypted, so it is an
  // error to set it then.
  DATABASE_SSL_CA_PATH: Joi.string().when('DATABASE_SSL', {
    is: true,
    otherwise: Joi.forbidden(),
  }),
  // Waits that never end exhaust the pool (a hot account), so none may be switched off:
  // PostgreSQL treats 0 as "no limit", which is why the minimum is above 0.
  DATABASE_LOCK_TIMEOUT_MS: Joi.number().integer().min(100).max(30_000).default(2000),
  DATABASE_STATEMENT_TIMEOUT_MS: Joi.number().integer().min(100).max(120_000).default(5000),
  DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS: Joi.number()
    .integer()
    .min(1000)
    .max(600_000)
    .default(10_000),

  // NFR-SEC-03: Redis is reached over TLS (`rediss://`) in every deployed environment.
  REDIS_URL: Joi.string()
    .uri({ scheme: ['redis', 'rediss'] })
    .required()
    .when('NODE_ENV', {
      is: isDeployed,
      then: Joi.string().uri({ scheme: ['rediss'] }),
    }),
  // Redis is an accelerator, never the source of truth: a slow Redis must not slow a transfer.
  REDIS_COMMAND_TIMEOUT_MS: Joi.number().integer().min(10).max(1000).default(50),
  // Parts of REDIS_URL for ECS (DBS-75, env.bootstrap joins them when REDIS_URL is not set). Not read
  // anywhere else; REDIS_URL stays required, so an incomplete set fails here with a clear error.
  REDIS_HOST: Joi.string(),
  REDIS_PORT: Joi.string(),
  REDIS_AUTH_TOKEN: Joi.string(),

  AWS_REGION: Joi.string().default('ap-southeast-2'),
  SQS_ENDPOINT: Joi.string().uri().optional(),
  // Only the worker consumes and publishes; an API-only instance never touches SQS.
  SQS_RISK_QUEUE_URL: Joi.string()
    .uri()
    .when('APP_ROLE', { is: Joi.valid('worker', 'both'), then: Joi.required() }),
  SQS_NOTIFICATION_QUEUE_URL: Joi.string()
    .uri()
    .when('APP_ROLE', { is: Joi.valid('worker', 'both'), then: Joi.required() }),
  // Graph layer (G4): optional queue for graph-sync consumer. Unset = relay does not publish to it.
  SQS_GRAPH_QUEUE_URL: Joi.string().uri().allow('').optional(),

  // DBS-53, ADR-06, threat T3: the test-key path (`local`) must never be reachable in a deployed
  // environment. `Joi.invalid('local')` and not `valid('cognito')`: inside `when`, `valid()` ADDS
  // to the allowed list instead of replacing it, so `production + local` would still pass.
  AUTH_MODE: Joi.string()
    .valid('cognito', 'local')
    .default('cognito')
    .when('NODE_ENV', { is: isDeployed, then: Joi.invalid('local') }),
  // Where the local JWKS lives. Allowed only in local mode and never in a deployed environment,
  // so "a deployed environment holds a test key" is itself a startup error, not just the mode.
  AUTH_LOCAL_JWKS_PATH: Joi.string().when('NODE_ENV', {
    is: isDeployed,
    then: Joi.forbidden(),
    otherwise: Joi.when('AUTH_MODE', {
      is: 'local',
      then: Joi.required(),
      otherwise: Joi.forbidden(),
    }),
  }),
  // One nested rule per key, never two chained `when`: chained, a correctly set COGNITO_* in
  // `production + local` is reported as the error (`any.unknown`) instead of the real culprit.
  COGNITO_USER_POOL_ID: Joi.string().when('NODE_ENV', {
    is: isDeployed,
    then: Joi.required(),
    otherwise: Joi.when('AUTH_MODE', { is: 'local', then: Joi.forbidden() }),
  }),
  COGNITO_CLIENT_ID: Joi.string().when('NODE_ENV', {
    is: isDeployed,
    then: Joi.required(),
    otherwise: Joi.when('AUTH_MODE', { is: 'local', then: Joi.forbidden() }),
  }),
  COGNITO_ISSUER: Joi.string()
    .uri()
    .when('NODE_ENV', {
      is: isDeployed,
      then: Joi.required(),
      otherwise: Joi.when('AUTH_MODE', { is: 'local', then: Joi.forbidden() }),
    }),
  // Also the TTL of the "sessions revoked" marker in Redis (BR-12): after this long, every token
  // issued before the revocation has expired on its own.
  ACCESS_TOKEN_TTL_SECONDS: Joi.number().integer().min(60).max(86_400).default(900),
  // Minimum time between JWKS refetches triggered by an unknown `kid` (DBS-50: at most 1/min).
  JWKS_REFETCH_COOLDOWN_MS: Joi.number().integer().min(1_000).max(300_000).default(60_000),

  // Key of the HMAC that stands for a customer's ID card number (sign-up reads the card's QR). A
  // deployed api must be given one (Secrets Manager); elsewhere a fixed, public development key is
  // used, so local and test databases never hold an HMAC made with the deployed key.
  ID_CARD_HMAC_KEY: Joi.string()
    .min(32)
    .when('NODE_ENV', {
      is: isDeployed,
      then: Joi.when('APP_ROLE', { is: Joi.valid('api', 'both'), then: Joi.required() }),
      otherwise: Joi.string().min(32).default(DEVELOPMENT_ID_CARD_HMAC_KEY),
    }),

  // ADR-23: the PII columns are sealed with a key derived from this secret. Same rule as the HMAC key
  // above: a deployed api must be given one, elsewhere a public development key is used. It must
  // outlive the data: without it the sealed columns cannot be read.
  PII_ENCRYPTION_KEY: Joi.string()
    .min(32)
    .when('NODE_ENV', {
      is: isDeployed,
      then: Joi.when('APP_ROLE', { is: Joi.valid('api', 'both'), then: Joi.required() }),
      otherwise: Joi.string().min(32).default(DEVELOPMENT_PII_ENCRYPTION_KEY),
    }),
  // Optional: AWS KMS key that wraps the data keys of new rows. Empty means the local key above.
  PII_KMS_KEY_ID: Joi.string().allow('').max(2048),

  // ADR-18: every transfer must carry the customer's transaction PIN. `false` exists ONLY so the
  // test suites that post hundreds of transfers need not each carry a PIN; only NODE_ENV=test accepts `false`,
  // every other environment (development, staging, production) refuses it, Terraform never sets it, and the browser tests, the seeds and
  // the load tests all run with it on. `transaction-pin.db-spec` covers the enforced path.
  TRANSACTION_PIN_ENFORCED: Joi.boolean().when('NODE_ENV', {
    is: 'test',
    then: Joi.boolean().default(true),
    otherwise: Joi.boolean().valid(true).default(true),
  }),

  // Maker-checker for a new risk configuration version: an admin files it, another admin approves.
  // Same rule as above: only NODE_ENV=test may switch it off.
  FOUR_EYES_RISK_CONFIG: Joi.boolean().when('NODE_ENV', {
    is: 'test',
    then: Joi.boolean().default(true),
    otherwise: Joi.boolean().valid(true).default(true),
  }),

  TRANSFER_LIMIT_PER_TX: Joi.string().custom(validatePositiveMoneyString).default('50000000'),
  TRANSFER_LIMIT_PER_DAY: Joi.string().custom(validatePositiveMoneyString).default('200000000'),
  // ADR-27: above this amount a transfer needs a code mailed to the customer, on top of the PIN.
  TRANSFER_OTP_THRESHOLD: Joi.string().custom(validatePositiveMoneyString).default('10000000'),
  TRANSFER_OTP_DAILY_THRESHOLD: Joi.string()
    .custom(validatePositiveMoneyString)
    .default('20000000'),
  // Sender of that mail (an address verified in SES). Unset in the cloud, those transfers are refused.
  MAIL_FROM: Joi.string().email().allow(''),
  // AUTH_MODE=local only: the directory the mails are written to instead of being sent.
  LOCAL_MAIL_DIR: Joi.string(),
  // One counter deposit may not exceed this (422 DEPOSIT_LIMIT_EXCEEDED, nothing written but the audit).
  DEPOSIT_LIMIT_PER_TX: Joi.string().custom(validatePositiveMoneyString).default('2000000000'),
  // Maker-checker: a deposit above this waits for a second operator (202 PENDING_APPROVAL).
  DEPOSIT_APPROVAL_THRESHOLD: Joi.string().custom(validatePositiveMoneyString).default('100000000'),
  // ADR-28: how long after a transfer its sender may ask for it to be looked into.
  DISPUTE_WINDOW_DAYS: Joi.number().integer().min(60).max(3650).default(60),
  // Bulkhead: transfers that may wait at once on the same account row, per api task. More are
  // refused with 503 at once, so one hot account cannot take the whole connection pool.
  TRANSFER_ACCOUNT_CONCURRENCY: Joi.number().integer().min(1).max(1000).default(4),
  // ADR-05 guarantees at least seven days of payment retry protection.
  IDEMPOTENCY_KEY_RETENTION_DAYS: Joi.number().integer().min(7).max(3650).default(7),
  // DBS-92. Published outbox rows are deleted after this many days. 3650 stops make_interval from
  // overflowing at run time.
  OUTBOX_RETENTION_DAYS: Joi.number().integer().min(1).max(3650).default(7),
  // The dedup marks must outlive the dead-letter queue (6 days, infra sqs.tf), or an event redriven
  // from it would be handled twice: never below 7.
  PROCESSED_EVENTS_RETENTION_DAYS: Joi.number().integer().min(7).max(3650).default(7),
  RATE_LIMIT_TRANSFERS_PER_MINUTE: Joi.number().integer().min(1).default(10),
  RATE_LIMIT_REQUESTS_PER_IP_PER_MINUTE: Joi.number().integer().min(1).default(100),
  // Account-number lookups per customer per minute (GET /v1/accounts/lookup).
  RATE_LIMIT_LOOKUPS_PER_MINUTE: Joi.number().integer().min(1).default(20),

  RECONCILIATION_INTERVAL_MS: Joi.number().integer().min(1000).max(86_400_000).default(300_000),
  // 0 = every run reads the whole ledger.
  RECONCILIATION_FULL_INTERVAL_MS: Joi.number().integer().min(0).max(86_400_000).default(3_600_000),
  // ADR-17: how often the worker credits deferred-credit (donation) accounts, and how many pending
  // credits one settlement writes at most (the bound of settle_pending_credits is 20000).
  DEFERRED_CREDIT_INTERVAL_MS: Joi.number().integer().min(100).max(60_000).default(1000),
  DEFERRED_CREDIT_BATCH_SIZE: Joi.number().integer().min(1).max(20_000).default(5000),
  // BL-452: how often the worker checks for a donation summary to write (at most one a minute each).
  DONATION_SUMMARY_INTERVAL_MS: Joi.number().integer().min(1000).max(600_000).default(15_000),
  // DBS-175: poll and batch of the outbox relay (docs/03 §10, bounds and defaults in relay.defaults.ts). The poll stays within the 1 s of ADR-03.
  OUTBOX_RELAY_IDLE_DELAY_MS: Joi.number()
    .integer()
    .min(RELAY_IDLE_DELAY_MIN_MS)
    .max(RELAY_IDLE_DELAY_MAX_MS)
    .default(RELAY_DEFAULT_IDLE_DELAY_MS),
  OUTBOX_RELAY_BATCH_SIZE: Joi.number()
    .integer()
    .min(RELAY_BATCH_SIZE_MIN)
    .max(RELAY_BATCH_SIZE_MAX)
    .default(RELAY_DEFAULT_BATCH_SIZE),
  // DBS-144. Unset = on in staging and production, off elsewhere (config/metrics.config.ts).
  METRICS_EMF: Joi.boolean().optional(),
  METRICS_FLUSH_MS: Joi.number().integer().min(1000).max(600_000).default(60_000),

  // Graph layer (Neo4j, G1): optional. Unset/empty means graph features & sync stay disabled.
  NEO4J_URI: Joi.string()
    .uri({ scheme: ['bolt', 'bolt+s', 'bolt+ssc', 'neo4j', 'neo4j+s', 'neo4j+ssc'] })
    .allow('')
    .optional(),
  NEO4J_USER: Joi.string().min(1).max(128).default('neo4j'),
  NEO4J_PASSWORD: Joi.string().when('NEO4J_URI', {
    is: Joi.string().min(1).required(),
    then: Joi.string().min(1).required(),
    otherwise: Joi.string().allow('').optional(),
  }),
  NEO4J_DATABASE: Joi.string()
    .pattern(/^[a-zA-Z0-9.-]{1,63}$/)
    .default('neo4j'),
  // BL-458: longest a graph READ (features, alert rules) may run before Neo4j terminates it. Under the
  // load test of 2026-12-04 one query on a dense graph held the re-scoring loop with no end.
  NEO4J_READ_TIMEOUT_MS: Joi.number().integer().min(100).max(600_000).default(10_000),
  // When the delayed model scores a transfer: 24 h, the mark it was trained on. A demo on staging may
  // shorten it; production may not.
  GRAPH_DELAYED_MARK_MS: Joi.number()
    .integer()
    .min(60_000)
    .max(86_400_000)
    .default(86_400_000)
    .when('NODE_ENV', { is: 'production', then: Joi.valid(86_400_000) }),
  // The 168-hour (7-day) mark of the three-mark model; a demo may shorten it, production may not.
  GRAPH_DELAYED_MARK_168_MS: Joi.number()
    .integer()
    .min(60_000)
    .max(604_800_000)
    .default(604_800_000)
    .when('NODE_ENV', { is: 'production', then: Joi.valid(604_800_000) }),
}).custom((env: Env, helpers) => {
  if (env.GRAPH_DELAYED_MARK_168_MS <= env.GRAPH_DELAYED_MARK_MS) {
    return helpers.message({
      custom: 'GRAPH_DELAYED_MARK_168_MS must be greater than GRAPH_DELAYED_MARK_MS',
    });
  }
  try {
    const perTx = parsePositiveMoney(env.TRANSFER_LIMIT_PER_TX);
    const perDay = parsePositiveMoney(env.TRANSFER_LIMIT_PER_DAY);
    if (perTx > perDay) {
      return helpers.message({
        custom: 'TRANSFER_LIMIT_PER_TX must not be greater than TRANSFER_LIMIT_PER_DAY',
      });
    }
    const depositCap = parsePositiveMoney(env.DEPOSIT_LIMIT_PER_TX);
    const approvalAbove = parsePositiveMoney(env.DEPOSIT_APPROVAL_THRESHOLD);
    if (approvalAbove > depositCap) {
      return helpers.message({
        custom: 'DEPOSIT_APPROVAL_THRESHOLD must not be greater than DEPOSIT_LIMIT_PER_TX',
      });
    }
  } catch (error) {
    if (error instanceof MoneyError) {
      return env;
    }
    throw error;
  }
  return env;
});

/**
 * Validates and normalises an environment (usually `process.env`). Applies defaults, converts
 * numbers/booleans, and throws ONE error listing every problem, so a misconfigured deployment
 * fails at boot instead of the first time a transfer needs the missing value.
 */
export function validateEnv(raw: Record<string, unknown>): Env {
  const result = validationSchema.validate(raw, { abortEarly: false, allowUnknown: true });
  if (result.error) {
    const problems = result.error.details.map(detail => `  - ${detail.message}`).join('\n');
    throw new ConfigValidationError(
      `Invalid environment configuration:\n${problems}`,
      invalidKeysOf(result.error.details),
    );
  }
  return result.value;
}

/** Label for a rule that spans several keys (it reports an empty path). */
export const CROSS_FIELD = '<cross-field>';

/**
 * A startup failure must say which keys are wrong without repeating their values (a value can be
 * a credential or a URL). `message` keeps the full text for callers that already read it; the
 * logger uses only this list. Only names that exist in the schema are accepted.
 */
export class ConfigValidationError extends Error {
  constructor(
    message: string,
    readonly invalidKeys: string[],
  ) {
    super(message);
    this.name = 'ConfigValidationError';
  }
}

const SCHEMA_KEYS = new Set(
  Object.keys((validationSchema.describe().keys ?? {}) as Record<string, unknown>),
);

function invalidKeysOf(details: Joi.ValidationErrorItem[]): string[] {
  const keys = details.map(detail => {
    const key = detail.path[0];
    return typeof key === 'string' && SCHEMA_KEYS.has(key) ? key : CROSS_FIELD;
  });
  return [...new Set(keys)];
}
