import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { Global, Module, type DynamicModule } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test, type TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { RequestHandler } from 'express';
import { DataSource, type QueryRunner } from 'typeorm';
import { appConfig } from '@config/app.config';
import { authConfig } from '@config/auth.config';
import { Mailer } from '../../src/common/mail';
import { RecordingMailer } from './recording-mailer';
import { databaseConfig } from '@config/database.config';
import { idCardConfig } from '@config/id-card.config';
import { hashPin } from '../../src/modules/accounts/transaction-pin';
import { CONTAINER_HMAC_KEY } from './pin-key';
import { SAMPLE_TRANSACTION_PIN } from '../../src/common/id-card/id-card-sample';
import { limitsConfig } from '@config/limits.config';
import { redisConfig } from '@config/redis.config';
import { LookupRateLimitGuard, RateLimitModule, TransferRateLimitGuard } from '@common/rate-limit';
import { HealthModule } from '@modules/health';
import { LOCAL_CLIENT_ID, LOCAL_ISSUER } from '@config/auth-local';
import { TransactionService } from '@database/transaction.service';
import { assertNotMigratorUser } from '@database/database-url.guard';
import { AccountsModule, SuspendedCustomerGuard } from '@modules/accounts';
import { AuditModule } from '@modules/audit';
import { AuditHttpModule } from '@modules/audit/audit-http.module';
import { NotificationHttpModule } from '@modules/notification';
import { OutboxModule } from '@modules/outbox';
import { LedgerModule } from '@modules/ledger';
import { WorkflowModule } from '@modules/workflow';
import { FraudHttpModule } from '@modules/risk/fraud-http.module';
import {
  IdentityModule,
  JwtAuthGuard,
  RolesGuard,
  SessionRevocationModule,
} from '@modules/identity';
import { configureHttpApp } from '../../src/app.setup';
import { createHttpLogging } from '@common/logging/http-logging';
import { createDevTokenIssuer, type DevTokenIssuer } from './dev-tokens';

const settings = {
  role: 'api' as const,
  logLevel: 'fatal',
  trustProxyHops: 0,
  corsOrigins: [],
  isProduction: false,
};
/** The largest amount a bigint column holds: "no cap" for the fixture default. */
const NO_CAP = 2n ** 63n - 1n;

/** Mutable on purpose: a test that moves more than the real limits allow raises them and restores. */
export interface FixtureLimits {
  /** accountConcurrency: the bulkhead; the fixture default is 1000, so it never refuses by surprise. */
  transfer: {
    perTx: bigint;
    perDay: bigint;
    otpAbove: bigint;
    otpDailyAbove: bigint;
    accountConcurrency: number;
  };
  /** Counter deposits: hard cap and maker-checker threshold (the env defaults). */
  deposit: { perTx: bigint; approvalThreshold: bigint };
  /** Maker-checker for unlocking an investigation lock; suites that unlock as a side step switch it off. */
  fourEyesRiskConfig: boolean;
  rateLimit: {
    transfersPerMinute: number;
    requestsPerIpPerMinute: number;
    lookupsPerMinute: number;
  };
}

export interface DepositApp {
  app: NestExpressApplication;
  url: string;
  source: DataSource;
  issuer: DevTokenIssuer;
  limits: FixtureLimits;
  close(): Promise<void>;
}
/** DBS-89: run the app with the real rate-limit guards against a real Redis (Valkey). */
export interface RateLimitFixture {
  redisUrl: string;
  trustProxyHops?: number;
  transfersPerMinute?: number;
  requestsPerIpPerMinute?: number;
  lookupsPerMinute?: number;
}
/** Per-transaction database waits; defaults match env/.env.example. A test shortens them to hit a timeout quickly. */
export interface DbTimeouts {
  lockTimeoutMs: number;
  statementTimeoutMs: number;
  idleInTransactionTimeoutMs: number;
}
const DEFAULT_TIMEOUTS: DbTimeouts = {
  lockTimeoutMs: 2000,
  statementTimeoutMs: 5000,
  idleInTransactionTimeoutMs: 10000,
};
@Global()
@Module({})
class DepositFixtureConfig {
  static forRoot(
    auth: unknown,
    limits: FixtureLimits,
    timeouts: DbTimeouts,
    pinEnforced: boolean,
  ): DynamicModule {
    return {
      module: DepositFixtureConfig,
      providers: [
        { provide: authConfig.KEY, useValue: auth },
        { provide: appConfig.KEY, useValue: settings },
        {
          provide: databaseConfig.KEY,
          useValue: timeouts,
        },
        {
          provide: limitsConfig.KEY,
          useValue: limits,
        },
        // ADR-18: most suites post hundreds of transfers and are not about the PIN, so by default
        // the fixture switches enforcement off (the schema allows that only under NODE_ENV=test).
        // `transaction-pin.db-spec` starts the app with `pinEnforced: true`.
        {
          provide: idCardConfig.KEY,
          useValue: { hmacKey: CONTAINER_HMAC_KEY, pinEnforced },
        },
        TransactionService,
      ],
      exports: [
        authConfig.KEY,
        appConfig.KEY,
        databaseConfig.KEY,
        limitsConfig.KEY,
        idCardConfig.KEY,
        TransactionService,
      ],
    };
  }
}

/** Actual modules, JWT/identity and Pino context. Only test configuration supplied. */
export async function startDepositApp(
  databaseUrl: string,
  options: {
    timeouts?: Partial<DbTimeouts>;
    rateLimit?: RateLimitFixture;
    poolMax?: number;
    /** DBS-144: the HTTP metrics middleware, mounted as `main.ts` mounts it. */
    metrics?: RequestHandler;
    revocation?: { redisUrl: string };
    /** Opt-in to keep unrelated HTTP fixtures independent of fraud schema. */
    fraud?: boolean;
    /** DBS-135: mount `GET /v1/audit/entries` (the auditor lookup), as `AppModule` does on the API. */
    audit?: boolean;
    /** UI plan, stage B: mount `GET /v1/notifications`, as `AppModule` does on the API. */
    notifications?: boolean;
    /** Bulkhead (TRANSFER_ACCOUNT_CONCURRENCY); default 1000 so concurrency tests are not refused. */
    accountConcurrency?: number;
    /** ADR-18: check the transaction PIN of every transfer. Default false here; see the config above. */
    pinEnforced?: boolean;
    /** ADR-27: mail a code above this amount. Default: never, the older suites move large sums. */
    otpAbove?: bigint;
    /** ADR-27: and once the customer's total of the day goes above this. Default: never. */
    otpDailyAbove?: bigint;
    /** ADR-27: where the codes go. Default: an in-memory mailer nobody reads. */
    mailer?: Mailer;
    /**
     * Counter deposit cap and maker-checker threshold. Default: no cap and no approval (like the PIN, the
     * older suites deposit freely); `maker-checker.db-spec` passes the real values.
     */
    deposit?: { perTx: bigint; approvalThreshold: bigint };
    /** Maker-checker for unlocking an investigation lock. Default false here, true in production. */
    /** ADR-25: mount the workflow engine and its routes, as `AppModule` does on the API. */
    workflow?: boolean;
  } = {},
): Promise<DepositApp> {
  const issuer = await createDevTokenIssuer(),
    tempRoot = resolve(tmpdir());
  const dir = mkdtempSync(join(tempRoot, 'dbs60-jwks-')),
    jwksPath = join(dir, 'jwks.json');
  writeFileSync(jwksPath, JSON.stringify(issuer.jwks));
  const limits: FixtureLimits = {
    transfer: {
      perTx: 50_000_000n,
      perDay: 200_000_000n,
      otpAbove: options.otpAbove ?? NO_CAP,
      otpDailyAbove: options.otpDailyAbove ?? NO_CAP,
      accountConcurrency: options.accountConcurrency ?? 1000,
    },
    deposit: options.deposit ?? { perTx: NO_CAP, approvalThreshold: NO_CAP },
    fourEyesRiskConfig: false,
    rateLimit: {
      transfersPerMinute: options.rateLimit?.transfersPerMinute ?? 10,
      requestsPerIpPerMinute: options.rateLimit?.requestsPerIpPerMinute ?? 100,
      lookupsPerMinute: options.rateLimit?.lookupsPerMinute ?? 20,
    },
  };
  const appSettings = { ...settings, trustProxyHops: options.rateLimit?.trustProxyHops ?? 0 };
  let app: NestExpressApplication | undefined, module: TestingModule | undefined;
  const close = async () => {
    if (dirname(resolve(dir)) !== tempRoot || !basename(dir).startsWith('dbs60-jwks-'))
      throw new Error('Unsafe temporary JWKS path');
    try {
      if (app) await app.close();
      else await module?.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  try {
    assertNotMigratorUser(databaseUrl);
    const rateLimit = options.rateLimit;
    const builder = Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'postgres',
          url: databaseUrl,
          entities: [],
          synchronize: false,
          retryAttempts: 0,
          extra: { max: options.poolMax ?? 30, connectionTimeoutMillis: 1000 },
        }),
        DepositFixtureConfig.forRoot(
          {
            local: { jwksPath },
            cognito: { clientId: LOCAL_CLIENT_ID, issuer: LOCAL_ISSUER, jwksCooldownMs: 60000 },
            accessTokenTtlSeconds: 900,
          },
          limits,
          { ...DEFAULT_TIMEOUTS, ...options.timeouts },
          options.pinEnforced ?? false,
        ),
        IdentityModule,
        ...(options.revocation ? [SessionRevocationModule] : []),
        AccountsModule,
        AuditModule,
        OutboxModule,
        LedgerModule,
        ...(options.fraud ? [FraudHttpModule] : []),
        ...(options.audit ? [AuditHttpModule] : []),
        ...(options.notifications ? [NotificationHttpModule] : []),
        ...(options.workflow ? [WorkflowModule] : []),
        ...(rateLimit ? [RateLimitModule, HealthModule] : []),
      ],
      // The same order as AppModule: JWT, roles, per-customer transfer limit (the IP limit is the
      // middleware of RateLimitModule).
      providers: [
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
        // ML M10: mirrors AppModule (a customer with a LOCKED account gets 403 ACCOUNT_SUSPENDED).
        { provide: APP_GUARD, useClass: SuspendedCustomerGuard },
        ...(rateLimit
          ? [
              { provide: APP_GUARD, useClass: TransferRateLimitGuard },
              { provide: APP_GUARD, useClass: LookupRateLimitGuard },
            ]
          : []),
      ],
    });
    const redisUrl = options.revocation?.redisUrl ?? rateLimit?.redisUrl;
    if (redisUrl) {
      builder.overrideProvider(redisConfig.KEY).useValue({ url: redisUrl, commandTimeoutMs: 50 });
    }
    builder.overrideProvider(Mailer).useValue(options.mailer ?? new RecordingMailer());
    module = await builder.compile();
    app = module.createNestApplication<NestExpressApplication>({ logger: false });
    configureHttpApp(app, appSettings, createHttpLogging(appSettings), options.metrics);
    await app.listen(0, '127.0.0.1');
    return { app, url: await app.getUrl(), source: app.get(DataSource), issuer, limits, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/** SQL INPUT fixture: no balances or ledger rows specified; accounts start at migration default zero. */
export async function seedDepositTarget(
  runner: Pick<QueryRunner, 'query'>,
  status: 'ACTIVE' | 'LOCKED' = 'ACTIVE',
) {
  const userId = randomUUID(),
    customerId = randomUUID(),
    accountId = randomUUID(),
    sub = randomUUID();
  await runner.query('INSERT INTO users(id,cognito_sub) VALUES($1,$2)', [userId, sub]);
  // ADR-18: a customer made in SQL has the sample PIN too, hashed with the key of the production
  // image suites (`app-container.ts`), so a transfer with PIN enforcement on works for it.
  await runner.query('INSERT INTO customers(id,user_id,full_name,pin_hash) VALUES($1,$2,$3,$4)', [
    customerId,
    userId,
    'Nguyễn Minh Anh',
    hashPin(SAMPLE_TRANSACTION_PIN, userId, CONTAINER_HMAC_KEY),
  ]);
  await runner.query(
    "INSERT INTO accounts(id,customer_id,type,status) VALUES($1,$2,'CHECKING',$3)",
    [accountId, customerId, status],
  );
  return { userId, customerId, accountId, sub };
}
