import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { createClient } from 'redis';
import { DataSource } from 'typeorm';
import { RedisClient, RedisMetrics } from '@libs/redis';
import { LATEST_KEY, LATEST_TTL_SECONDS } from '@modules/risk/config/rule-set.repository';
import { startDepositApp, type DepositApp } from '../support/deposit-app';
import { buildRiskConsumer, eventFor, riskFixtures } from '../support/risk-consumer';
import { startPostgresContainer, stopPostgresContainer } from '../support/postgres.container';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';
import { startValkeyContainer, type StartedValkey } from '../support/valkey.container';
import { expectLedgerInvariantsAfterEach } from '../support/ledger-invariants';

/**
 * BL-239 (RSK-06 DoD 4, the Redis half): a rule-set switch while the real cache still holds the old
 * `latest` marker, with requests in flight. Since BL-208 Redis only says which version is current
 * (`cfg:risk:latest:v2`, 60 s); the content always comes from PostgreSQL. The contract being proven:
 * the new version takes effect only when the marker expires or is refreshed, never half way, and no
 * request fails on the way. A fresh database holds versions 1 to 7 (v1 to v6 are history, v7 is the one score of ML M10), so
 * the version in use at the start is 7 and the two switches below create 8 and 9. "60 seconds later" is made by shortening the real key's TTL
 * (the repository's 60 s is a constant, and the deadline lives in Valkey's clock, not in ours).
 * `risk_rule_sets` is append-only, so the tests share one database and run in this order.
 */
describe('RSK-06 DoD 4 / BL-239: rule-set switch while Valkey caches the old latest version', () => {
  let valkey: StartedValkey;
  let admin: ReturnType<typeof createClient>;
  let redis: RedisClient;
  let db: TempDatabase;
  let app: DepositApp;
  let source: DataSource;
  let fx: ReturnType<typeof riskFixtures>;

  const q = <T = Record<string, unknown>>(sql: string, args: unknown[] = []): Promise<T[]> =>
    db.runner.query(sql, args) as Promise<T[]>;

  /** 20 of 21 million from a new account to another owner. Whether the model flags it is not what is proven here. */
  async function flaggable(label: string) {
    const sender = await fx.customer(`Gửi ${label}`);
    const recipient = await fx.customer(`Nhận ${label}`);
    await fx.deposit(sender.accounts[0], '21000000');
    const transferId = await fx.transfer(
      sender.token,
      sender.accounts[0],
      recipient.accounts[0],
      '20000000',
    );
    return { transferId, event: await eventFor(db.runner, transferId) };
  }
  type Sale = Awaited<ReturnType<typeof flaggable>>;
  const sales = async (prefix: string, count: number): Promise<Sale[]> => {
    const made: Sale[] = [];
    for (let i = 0; i < count; i++) made.push(await flaggable(`${prefix} ${'ABCDEFGHIJ'[i]}`));
    return made;
  };

  const decisionsOf = (transferId: string) =>
    q<{ rule_set_version: number }>(
      'SELECT rule_set_version FROM risk_decisions WHERE transfer_id = $1',
      [transferId],
    );
  const countOf = async (sql: string, transferId: string): Promise<number> =>
    (await q(sql, [transferId])).length;
  const flagsOf = (transferId: string) =>
    countOf('SELECT 1 FROM fraud_flags WHERE transfer_id = $1', transferId);
  const auditsOf = (transferId: string) =>
    countOf(
      "SELECT 1 FROM audit_log WHERE target_id = $1 AND action = 'fraud.flagged'",
      transferId,
    );

  const cachedVersion = async (): Promise<number | undefined> =>
    (await redis.readExpiringVersion(LATEST_KEY))?.version;
  const latestInPostgres = async (): Promise<number> =>
    Number((await q('SELECT max(version) AS version FROM risk_rule_sets'))[0].version);

  /** Every transfer decided exactly once under the given version; a flag, when the model opens one, has its audit row. */
  async function expectDecided(batch: Sale[], version: number): Promise<void> {
    for (const sale of batch) {
      expect(await decisionsOf(sale.transferId)).toEqual([{ rule_set_version: version }]);
      const flags = await flagsOf(sale.transferId);
      expect(flags).toBeLessThanOrEqual(1);
      expect(await auditsOf(sale.transferId)).toBe(flags);
    }
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = (await startPostgresContainer()).databaseUrl;
    valkey = await startValkeyContainer();
    admin = createClient({ url: valkey.url });
    admin.on('error', () => undefined);
    await admin.connect();
    // A generous command timeout: a Redis timeout would silently fall back to PostgreSQL and show
    // the new version early, which is exactly what this test must not confuse with the cache.
    redis = new RedisClient({ url: valkey.url, commandTimeoutMs: 1000 }, new RedisMetrics());
    const ready = Date.now() + 10_000;
    while (!redis.isReady) {
      if (Date.now() > ready) throw new Error('Valkey did not become ready');
      await wait(20);
    }
    db = await createTempDatabase();
    await migrate(db.url);
    app = await startDepositApp(db.url, { fraud: true });
    fx = riskFixtures(app, await app.issuer.token('operator', { sub: randomUUID() }));
    source = await new DataSource({
      type: 'postgres',
      url: db.url,
      extra: { max: 20 },
    }).initialize();
  }, 180_000);

  afterAll(async () => {
    try {
      redis?.onModuleDestroy();
      if (admin?.isOpen) admin.destroy();
      await source?.destroy();
      await app?.close();
    } finally {
      try {
        await db?.drop();
      } finally {
        try {
          await valkey?.stop();
        } finally {
          await stopPostgresContainer();
        }
      }
    }
  }, 120_000);

  let held: Sale[];
  let withinTtl: Sale[];
  let afterExpiry: Sale[];
  let afterRefresh: Sale[];

  expectLedgerInvariantsAfterEach(() => source);

  it('TC-RSK06-06 in-flight requests and requests inside the 60 s window keep the cached version 7; nobody fails', async () => {
    const warm = await flaggable('làm nóng cache');
    held = await sales('đang bay', 6);
    withinTtl = await sales('trong TTL', 4);
    afterExpiry = await sales('sau hết TTL', 4);
    afterRefresh = await sales('sau làm mới', 3);

    const parts = buildRiskConsumer(source, { redis });
    await parts.consumer.handle(warm.event); // cold read: version 7 from PostgreSQL, latest written to Valkey
    expect(await cachedVersion()).toBe(7);
    const ttl = await admin.ttl(LATEST_KEY);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(LATEST_TTL_SECONDS);

    // Hold six requests inside feature extraction, i.e. after they have read the rule set.
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    let reached = 0;
    const extract = parts.provider.extract.bind(parts.provider);
    jest.spyOn(parts.provider, 'extract').mockImplementation(async event => {
      reached++;
      await gate;
      return extract(event);
    });
    const inFlight = held.map(sale => parts.consumer.handle(sale.event));
    while (reached < held.length) await wait(10);

    // The configuration changes while Valkey still says "latest = 7": version 8 (same configuration as version 7).
    await q(
      `INSERT INTO risk_rule_sets(version, config)
       SELECT max(version) + 1, (SELECT config FROM risk_rule_sets WHERE version = 7)
         FROM risk_rule_sets`,
    );
    expect(await latestInPostgres()).toBe(8);
    release();
    await expect(Promise.all(inFlight)).resolves.toHaveLength(held.length);

    // Requests that start after the change but inside the window still get version 7 from the cache.
    expect(await cachedVersion()).toBe(7);
    await expect(
      Promise.all(withinTtl.map(sale => parts.consumer.handle(sale.event))),
    ).resolves.toHaveLength(withinTtl.length);

    expect(await cachedVersion()).toBe(7); // reading did not refresh the marker early
    await expectDecided([...held, ...withinTtl], 7);
  });

  it('TC-RSK06-07 once the cached latest expires, the next request uses version 8 and rewrites the marker', async () => {
    expect(await latestInPostgres()).toBe(8);
    expect(await cachedVersion()).toBe(7);
    // "60 seconds later": the real key runs out (Valkey drops it after the shortened TTL).
    await admin.pExpire(LATEST_KEY, 1);
    await wait(50);
    expect(await cachedVersion()).toBeUndefined();

    const parts = buildRiskConsumer(source, { redis });
    await expect(
      Promise.all(afterExpiry.map(sale => parts.consumer.handle(sale.event))),
    ).resolves.toHaveLength(afterExpiry.length);

    expect(await cachedVersion()).toBe(8);
    expect(await admin.ttl(LATEST_KEY)).toBeLessThanOrEqual(LATEST_TTL_SECONDS);
    await expectDecided(afterExpiry, 8);
  });

  it('TC-RSK06-08 when the cache is refreshed (marker removed) version 9 is used at once, without waiting for the TTL', async () => {
    // Version 9 is written; the marker still says 8 with most of its minute left.
    await q(
      `INSERT INTO risk_rule_sets(version, config)
       SELECT max(version) + 1, (SELECT config FROM risk_rule_sets WHERE version = 7)
         FROM risk_rule_sets`,
    );
    expect(await latestInPostgres()).toBe(9);
    expect(await cachedVersion()).toBe(8);
    expect(await admin.ttl(LATEST_KEY)).toBeGreaterThan(0);

    const parts = buildRiskConsumer(source, { redis });
    await parts.consumer.handle(afterRefresh[0].event);
    expect(await decisionsOf(afterRefresh[0].transferId)).toEqual([
      { rule_set_version: 8 }, // still the cached version
    ]);

    // The cache is refreshed (a publisher or an operator drops the marker): the very next read wins.
    await admin.del(LATEST_KEY);
    await expect(
      Promise.all(afterRefresh.slice(1).map(sale => parts.consumer.handle(sale.event))),
    ).resolves.toHaveLength(afterRefresh.length - 1);
    expect(await cachedVersion()).toBe(9);
    await expectDecided(afterRefresh.slice(1), 9);
    await expectDecided(afterRefresh.slice(0, 1), 8);
  });
});
