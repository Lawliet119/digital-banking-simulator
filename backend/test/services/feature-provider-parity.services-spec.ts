import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { toFeatureSnapshot } from '@modules/risk/features/feature-snapshot';
import { parseRuleSet } from '@modules/risk/config/rule-set';
import { OnlineFeatureProvider } from '@modules/risk/features/online-feature-provider';
import {
  OfflineFeatureProvider,
  type OfflineTransferFact,
} from '@modules/risk/features/offline-feature-provider';
import { TransferFacts } from '@modules/risk/features/transfer-facts';
import { OfflineMlFeatures } from '@modules/risk/ml/offline-ml-features';
import type { TransferEvent } from '@modules/risk/features/feature-provider';
import { ScoringService } from '@modules/risk/scoring.service';
import { TransferFixture } from '../support/transfer-facts-fixture';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const BASE_TIME = Date.parse('2026-10-01T12:00:00.000Z');
const PER_TX_LIMIT = 500_000_000n;
const SEED_V1 = {
  mode: 'rule_only' as const,
  thresholds: { medium: 40, high: 70 },
  rules: {
    R1: { enabled: true, weight: 30, maxTransfers: 5, windowMinutes: 10 },
    R2: { enabled: true, weight: 25, medianMultiplier: 5, historyDays: 30, minHistory: 5 },
    R3: {
      enabled: true,
      weight: 35,
      maxAccountAgeHoursExclusive: 24,
      minAmountExclusive: '10000000',
    },
    R4: { enabled: true, weight: 20, reverseWindowMinutes: 60 },
    R5: {
      enabled: true,
      weight: 40,
      minNewRecipients: 5,
      windowMinutes: 60,
      noveltyDays: 30,
      sameOwnerExempt: true,
    },
    R6: {
      enabled: true,
      weight: 30,
      minBalancePercent: 90,
      minBalance: '1000000',
      sameOwnerExempt: true,
    },
  },
};

describe('DBS-162 FeatureProvider parity (Online PostgreSQL vs Offline in-memory)', () => {
  let db: TempDatabase | undefined;
  let source: DataSource | undefined;
  let fixture: TransferFixture;
  let online: OnlineFeatureProvider;
  const scoring = new ScoringService();
  const ruleConfig = parseRuleSet(1, SEED_V1);

  beforeAll(async () => {
    db = await createTempDatabase();
    await migrate(db.url);
    source = await new DataSource({ type: 'postgres', url: db.url }).initialize();
    fixture = new TransferFixture(db.runner);
    online = new OnlineFeatureProvider({
      facts: new TransferFacts(source),
      perTxLimit: PER_TX_LIMIT,
    });
  });

  afterAll(async () => {
    try {
      if (source?.isInitialized) await source.destroy();
    } finally {
      await db?.drop();
    }
  });

  interface TxSpec {
    from: string;
    to: string;
    amount: string;
    offsetMs: number;
    status?: 'REJECTED';
    sameOwner?: boolean;
    fromBalanceBefore?: string;
  }

  async function buildScenario(specs: TxSpec[]): Promise<{
    events: TransferEvent[];
    facts: OfflineTransferFact[];
  }> {
    const events: TransferEvent[] = [];
    const facts: OfflineTransferFact[] = [];

    for (const spec of specs) {
      const atMs = BASE_TIME + spec.offsetMs;
      const atIso = new Date(atMs).toISOString();
      const row = await fixture.transfer({
        from: spec.from,
        to: spec.to,
        amount: spec.amount,
        status: spec.status,
        at: atIso.replace('Z', '123Z'),
      });

      const event: TransferEvent = {
        eventType: 'TransferCompleted',
        correlationId: 'parity-test',
        eventId: row.id,
        transferId: row.id,
        type: 'TRANSFER',
        fromUserId: 'cust-source',
        toUserId: 'cust-dest',
        fromAccountId: spec.from,
        toAccountId: spec.to,
        amount: spec.amount,
        fromBalanceBefore: spec.fromBalanceBefore ?? '100000000',
        sameOwner: spec.sameOwner ?? false,
        occurredAt: atIso,
        fromAccountCreatedAt: new Date(BASE_TIME - 30 * DAY).toISOString(),
        toAccountCreatedAt: new Date(BASE_TIME - 30 * DAY).toISOString(),
      };

      events.push(event);

      // Only completed transfers become offline facts
      if (spec.status !== 'REJECTED') {
        facts.push({
          id: row.id,
          fromAccountId: spec.from,
          toAccountId: spec.to,
          createdAt: atIso,
          amount: spec.amount,
        });
      }
    }

    return { events, facts };
  }

  it('TC-162-01 & TC-162-02 & TC-162-03 parity across Features, Rule Scoring and FeatureInput', async () => {
    const [accA, accB, accC, accD, accE, accF] = await fixture.accounts(6);

    const specs: TxSpec[] = [
      // History for accA 15 days ago
      { from: accA, to: accB, amount: '100000', offsetMs: -15 * DAY },
      { from: accA, to: accC, amount: '200000', offsetMs: -14 * DAY },
      { from: accA, to: accD, amount: '300000', offsetMs: -10 * DAY },
      { from: accA, to: accB, amount: '400000', offsetMs: -5 * DAY },
      { from: accA, to: accE, amount: '500000', offsetMs: -2 * DAY },
      // Reverse transfer: accB sends to accA 45 minutes before evaluation
      { from: accB, to: accA, amount: '100000', offsetMs: -45 * MIN },
      // Rejected transfer: must be ignored by both
      { from: accA, to: accF, amount: '9999999', offsetMs: -30 * MIN, status: 'REJECTED' },
      // Recent transfers within 1 hour and 10 minutes
      { from: accA, to: accB, amount: '150000', offsetMs: -20 * MIN },
      { from: accA, to: accF, amount: '250000', offsetMs: -5 * MIN }, // New recipient in 1h
      { from: accA, to: accB, amount: '350000', offsetMs: 0 },
    ];

    const { events, facts } = await buildScenario(specs);
    const offline = new OfflineFeatureProvider(facts, PER_TX_LIMIT);

    // Evaluate the target transfer (accA -> accB at offset 0)
    const targetEvent = events[events.length - 1];

    const onlineFeatures = await online.extract(targetEvent);
    const offlineFeatures = await offline.extract(targetEvent);

    // 1. TC-162-01: All 9 Features must be exactly equal
    expect(onlineFeatures).toEqual(offlineFeatures);

    // 2. TC-162-02: Rule scoring and hits must be exactly equal
    const onlineScore = scoring.score(targetEvent, onlineFeatures, ruleConfig);
    const offlineScore = scoring.score(targetEvent, offlineFeatures, ruleConfig);
    expect(onlineScore).toEqual(offlineScore);

    // 3. TC-162-03: FeatureInput 11-field projection must be exactly equal
    const onlineAi = toFeatureSnapshot(targetEvent, onlineFeatures);
    const offlineAi = await offline.extractAiInput(targetEvent);
    expect(onlineAi).toEqual(offlineAi);
  });

  it('TC-162-04 median parity when historyCount < 5: both return null and null in FeatureInput', async () => {
    const [accX, accY] = await fixture.accounts(2);

    // Only 2 historical transfers for accX
    const specs: TxSpec[] = [
      { from: accX, to: accY, amount: '100000', offsetMs: -2 * DAY },
      { from: accX, to: accY, amount: '200000', offsetMs: -1 * DAY },
      { from: accX, to: accY, amount: '300000', offsetMs: 0 },
    ];

    const { events, facts } = await buildScenario(specs);
    const offline = new OfflineFeatureProvider(facts, PER_TX_LIMIT);

    const targetEvent = events[events.length - 1];
    const onlineFeatures = await online.extract(targetEvent);
    const offlineFeatures = await offline.extract(targetEvent);

    expect(onlineFeatures.historyCount30d).toBe(2);
    expect(offlineFeatures.historyCount30d).toBe(2);
    expect(onlineFeatures.medianAmount30dTimes2).toBeNull();
    expect(offlineFeatures.medianAmount30dTimes2).toBeNull();

    const onlineAi = toFeatureSnapshot(targetEvent, onlineFeatures);
    const offlineAi = await offline.extractAiInput(targetEvent);

    expect(onlineAi.medianAmount30d).toBeNull();
    expect(offlineAi.medianAmount30d).toBeNull();
    expect(onlineAi).toEqual(offlineAi);
  });

  it('TC-162-05 rejected transfers are ignored by both providers', async () => {
    const [accM, accN] = await fixture.accounts(2);

    const specs: TxSpec[] = [
      { from: accM, to: accN, amount: '100000', offsetMs: -3 * MIN, status: 'REJECTED' },
      { from: accM, to: accN, amount: '200000', offsetMs: -2 * MIN, status: 'REJECTED' },
      { from: accM, to: accN, amount: '50000', offsetMs: 0 },
    ];

    const { events, facts } = await buildScenario(specs);
    const offline = new OfflineFeatureProvider(facts, PER_TX_LIMIT);

    const targetEvent = events[events.length - 1];
    const onlineFeatures = await online.extract(targetEvent);
    const offlineFeatures = await offline.extract(targetEvent);

    // Rejected transfers must not increment velocity counters
    expect(onlineFeatures.txCount10m).toBe(1);
    expect(offlineFeatures.txCount10m).toBe(1);
    expect(onlineFeatures).toEqual(offlineFeatures);
  });

  it('TC-162-06 comprehensive multi-account sequence parity across every transfer', async () => {
    const accounts = await fixture.accounts(5);
    const specs: TxSpec[] = [];

    // Generate 40 interleaved transfers across 15 days
    for (let i = 0; i < 40; i++) {
      const fromIdx = i % 5;
      const toIdx = (i + 1 + (i % 3)) % 5;
      const amount = String(50_000 + (i % 10) * 25_000);
      // Spread backwards from BASE_TIME
      const offsetMs = -15 * DAY + i * 8 * HOUR + (i % 4) * 15 * MIN;
      specs.push({
        from: accounts[fromIdx],
        to: accounts[toIdx],
        amount,
        offsetMs,
      });
    }

    // Add some reverse transfers and rapid bursts within the last hour
    specs.push({ from: accounts[1], to: accounts[0], amount: '50000', offsetMs: -40 * MIN });
    specs.push({ from: accounts[0], to: accounts[1], amount: '75000', offsetMs: -25 * MIN });
    specs.push({ from: accounts[0], to: accounts[2], amount: '120000', offsetMs: -15 * MIN });
    specs.push({ from: accounts[0], to: accounts[3], amount: '150000', offsetMs: -5 * MIN });
    specs.push({ from: accounts[0], to: accounts[4], amount: '200000', offsetMs: 0 });

    const { events, facts } = await buildScenario(specs);
    const offline = new OfflineFeatureProvider(facts, PER_TX_LIMIT);

    // Verify parity on the last 10 transfers in the sequence
    const sample = events.slice(-10);
    for (const event of sample) {
      const onFeat = await online.extract(event);
      const offFeat = await offline.extract(event);
      expect(onFeat).toEqual(offFeat);

      const onScore = scoring.score(event, onFeat, ruleConfig);
      const offScore = scoring.score(event, offFeat, ruleConfig);
      expect(onScore).toEqual(offScore);

      const onAi = toFeatureSnapshot(event, onFeat);
      const offAi = await offline.extractAiInput(event);
      expect(onAi).toEqual(offAi);
    }
  }, 60_000);
  it('TC-162-07 DoD 1: a few thousand seeded transfers, boundaries and same-millisecond facts: every sampled event has the same features, score and FeatureInput online and offline', async () => {
    // Deterministic PRNG (mulberry32): the same data on every run.
    let seed = 0x5eed162;
    const next = (): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = (n: number): number => Math.floor(next() * n);
    const accounts = await fixture.accounts(12);
    const specs: TxSpec[] = [];

    // 2,400 transfers over 29 days among 12 accounts, amounts 20.000 to 2.000.000, 15 percent sameOwner.
    for (let i = 0; i < 2400; i++) {
      const from = pick(12);
      let to = pick(12);
      if (to === from) to = (to + 1) % 12;
      specs.push({
        from: accounts[from],
        to: accounts[to],
        amount: String((20 + pick(1980)) * 1000),
        offsetMs: -29 * DAY + Math.floor((i / 2400) * 29 * DAY) + pick(1000),
        sameOwner: next() < 0.15,
      });
    }
    // Window boundaries around a target of account 0 -> account 1 at offset 0: exactly 10 min, 10 min
    // minus 1 ms, 60 min, 24 h and 30 d earlier, and two transfers in the very same millisecond.
    const edges = [
      -10 * MIN,
      -10 * MIN + 1,
      -10 * MIN - 1,
      -HOUR,
      -HOUR + 1,
      -DAY,
      -DAY + 1,
      -30 * DAY,
      -30 * DAY + 1,
      -1,
      -1,
    ];
    for (const offsetMs of edges) {
      specs.push({ from: accounts[0], to: accounts[2 + pick(9)], amount: '70000', offsetMs });
    }
    specs.push({ from: accounts[1], to: accounts[0], amount: '55000', offsetMs: -20 * MIN }); // reverse
    specs.push({ from: accounts[0], to: accounts[1], amount: '90000', offsetMs: 0 }); // the target
    specs.push({ from: accounts[0], to: accounts[1], amount: '90000', offsetMs: 0 }); // same millisecond

    const { events, facts } = await buildScenario(specs);
    expect(events.length).toBeGreaterThanOrEqual(2400);
    const offline = new OfflineFeatureProvider(facts, PER_TX_LIMIT);

    const targets = new Set<number>();
    for (let i = 0; i < events.length; i += 8) targets.add(i); // every 8th
    for (let i = events.length - 120; i < events.length; i++) targets.add(i); // all around the boundaries
    let withHits = 0;
    let withMedian = 0;
    for (const index of targets) {
      const event = events[index];
      const onFeat = await online.extract(event);
      const offFeat = await offline.extract(event);
      expect([index, onFeat]).toEqual([index, offFeat]);
      const onScore = scoring.score(event, onFeat, ruleConfig);
      const offScore = scoring.score(event, offFeat, ruleConfig);
      expect([index, onScore]).toEqual([index, offScore]);
      expect([index, toFeatureSnapshot(event, onFeat)]).toEqual([
        index,
        await offline.extractAiInput(event),
      ]);
      if (onScore !== null && onScore.hits.length > 0) withHits++;
      if (offFeat.medianAmount30dTimes2 !== null) withMedian++;
    }
    // The comparison is not vacuous: rules fire and the median is exercised on both sides.
    expect(targets.size).toBeGreaterThan(400);
    expect(withHits).toBeGreaterThan(0);
    expect(withMedian).toBeGreaterThan(0);
  }, 240_000);

  // ------------------------------------------------------------------------------------------
  // ML M2: the fifteen historical ML features, SQL (Online) against the in-memory index (Offline).
  // ------------------------------------------------------------------------------------------
  interface MlSpec {
    from: string;
    to: string;
    amount: number;
    /** `created_at`, whole milliseconds. */
    ms: number;
    /** Microseconds inside that millisecond (0 to 999): the column keeps them, the event does not. */
    micro: number;
  }

  /** Mulberry32: the same data on every run. */
  function prng(seedValue: number): () => number {
    let a = seedValue;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /**
   * `count` transfers among `accounts`. Most times sit exactly on a window edge of an earlier transfer
   * (0, plus or minus 1 ms around 1 minute, 1 hour and 24 hours), so equality at every boundary and
   * several transfers per millisecond are the common case; the microseconds are random.
   */
  function edgeHeavy(
    accounts: string[],
    count: number,
    seedValue: number,
    startMs: number,
  ): MlSpec[] {
    const next = prng(seedValue);
    const pick = (n: number): number => Math.floor(next() * n);
    const edges = [
      0,
      1,
      -1,
      MIN,
      MIN - 1,
      MIN + 1,
      HOUR,
      HOUR - 1,
      HOUR + 1,
      DAY,
      DAY - 1,
      DAY + 1,
      5 * MIN,
      30 * MIN,
    ];
    const specs: MlSpec[] = [];
    for (let i = 0; i < count; i++) {
      const ms =
        specs.length === 0 || next() < 0.15
          ? startMs + pick(3 * DAY)
          : specs[pick(specs.length)].ms + edges[pick(edges.length)];
      const from = accounts[pick(accounts.length)];
      let to = accounts[pick(accounts.length)];
      if (to === from) to = accounts[(accounts.indexOf(to) + 1) % accounts.length];
      specs.push({ from, to, amount: 1_000 * (1 + pick(5_000)), ms, micro: pick(1000) });
    }
    return specs;
  }

  /**
   * Writes `specs` to PostgreSQL (except the indexes in `unwritten`, which get an id but no row) and
   * returns the events and the offline facts of ALL of them. The offline facts carry milliseconds only,
   * as the exported training table does.
   */
  async function seedMl(
    specs: MlSpec[],
    unwritten: ReadonlySet<number> = new Set(),
  ): Promise<{ events: TransferEvent[]; facts: OfflineTransferFact[] }> {
    const events: TransferEvent[] = [];
    const facts: OfflineTransferFact[] = [];
    for (const [index, spec] of specs.entries()) {
      const atIso = new Date(spec.ms).toISOString();
      const id = unwritten.has(index)
        ? randomUUID()
        : (
            await fixture.transfer({
              from: spec.from,
              to: spec.to,
              amount: String(spec.amount),
              at: atIso.replace('Z', `${String(spec.micro).padStart(3, '0')}Z`),
            })
          ).id;
      events.push({
        eventType: 'TransferCompleted',
        correlationId: 'ml-parity',
        eventId: id,
        transferId: id,
        type: 'TRANSFER',
        fromUserId: 'cust-source',
        toUserId: 'cust-dest',
        fromAccountId: spec.from,
        toAccountId: spec.to,
        amount: String(spec.amount),
        fromBalanceBefore: '100000000',
        sameOwner: false,
        occurredAt: atIso,
        fromAccountCreatedAt: new Date(BASE_TIME - 30 * DAY).toISOString(),
        toAccountCreatedAt: new Date(BASE_TIME - 30 * DAY).toISOString(),
      });
      facts.push({
        id,
        fromAccountId: spec.from,
        toAccountId: spec.to,
        createdAt: atIso,
        amount: String(spec.amount),
      });
    }
    return { events, facts };
  }

  it('TC-ML2-80 DoD 1: 1,200 edge-heavy transfers with random microseconds: all 15 ML features equal online and offline for every sampled transfer', async () => {
    const accounts = await fixture.accounts(10);
    const specs = edgeHeavy(accounts, 1200, 0x5eed202, BASE_TIME - 3 * DAY);
    const { events, facts } = await seedMl(specs);
    const offline = new OfflineMlFeatures(facts);

    const sampled = new Set<number>();
    for (let i = 0; i < events.length; i += 4) sampled.add(i);
    for (let i = events.length - 150; i < events.length; i++) sampled.add(i);
    let sameMillisecond = 0;
    let withPrevious = 0;
    let withInflow = 0;
    let secondContact = 0;
    const perMs = new Map<string, number>();
    for (const spec of specs) {
      const key = `${spec.from}@${spec.ms}`;
      perMs.set(key, (perMs.get(key) ?? 0) + 1);
    }
    for (const index of sampled) {
      const event = events[index];
      const onFeat = await online.extractMl(event);
      const offFeat = offline.extract(event);
      expect([index, onFeat]).toEqual([index, offFeat]);
      if ((perMs.get(`${specs[index].from}@${specs[index].ms}`) ?? 0) > 1) sameMillisecond++;
      if (onFeat.time_delta_seconds >= 0) withPrevious++;
      if (onFeat.in_out_ratio > 0) withInflow++;
      if (onFeat.is_first_time_interaction === 0) secondContact++;
    }
    // The comparison is not vacuous: ties inside a millisecond, previous transfers, money in and
    // repeated recipients all occur among what was compared.
    expect(sampled.size).toBeGreaterThan(350);
    expect(sameMillisecond).toBeGreaterThan(8);
    expect(withPrevious).toBeGreaterThan(300);
    expect(withInflow).toBeGreaterThan(100);
    expect(secondContact).toBeGreaterThan(100);
  }, 300_000);

  it('TC-ML2-81 a transfer the database does not show yet gives the features its row would give', async () => {
    // Twelve small, separate worlds (own accounts, own days): in each, one transfer is left out of
    // the table but is in the offline facts, as a transfer is while its event is being scored.
    let compared = 0;
    for (let cluster = 0; cluster < 12; cluster++) {
      const accounts = await fixture.accounts(4);
      const specs = edgeHeavy(accounts, 30, 4000 + cluster, BASE_TIME + (10 + cluster * 5) * DAY);
      const target = 10 + (cluster % 15);
      const { events, facts } = await seedMl(specs, new Set([target]));
      const offline = new OfflineMlFeatures(facts);
      const onFeat = await online.extractMl(events[target]);
      expect([cluster, onFeat]).toEqual([cluster, offline.extract(events[target])]);
      compared++;
    }
    expect(compared).toBe(12);
  }, 300_000);

  it('TC-ML2-82 microseconds decide nothing: two transfers of one millisecond see each other, previous is by id', async () => {
    const [s, r1, r2] = await fixture.accounts(3);
    const ms = BASE_TIME + 40 * DAY;
    const specs: MlSpec[] = [
      { from: s, to: r1, amount: 100_000, ms: ms - 90_000, micro: 0 },
      { from: s, to: r1, amount: 200_000, ms, micro: 900 }, // later in microseconds ...
      { from: s, to: r2, amount: 300_000, ms, micro: 100 }, // ... earlier in microseconds
    ];
    const { events, facts } = await seedMl(specs);
    const offline = new OfflineMlFeatures(facts);
    for (const [index, event] of events.entries()) {
      const onFeat = await online.extractMl(event);
      expect([event.transferId, onFeat]).toEqual([event.transferId, offline.extract(event)]);
      // The first transfer is alone in its minute (the next two are 90 s later); the two sharing one
      // millisecond see each other whatever their microseconds say.
      expect(onFeat.velocity_count_1m).toBe(index === 0 ? 1 : 2);
    }
  }, 60_000);

  it('TC-ML2-83 a recipient that takes donations through review: sender count is 1 online, everything else still equal', async () => {
    const senders = await fixture.accounts(6);
    const [fund] = await fixture.accounts(1);
    await db?.runner.query('UPDATE accounts SET deferred_credit = true WHERE id = $1', [fund]);
    const ms = BASE_TIME + 60 * DAY;
    const specs: MlSpec[] = senders.map((from, i) => ({
      from,
      to: fund,
      amount: 50_000 + i * 1000,
      ms: ms + i * 1000,
      micro: 0,
    }));
    const { events, facts } = await seedMl(specs);
    const offline = new OfflineMlFeatures(facts);
    for (const [index, event] of events.entries()) {
      const onFeat = await online.extractMl(event);
      const offFeat = offline.extract(event);
      expect(onFeat.unique_senders_to_account_24h).toBe(1);
      // The offline table has no funds, so it counts every sender; the first donation has just one.
      expect(offFeat.unique_senders_to_account_24h).toBe(index + 1);
      expect({ ...onFeat, unique_senders_to_account_24h: 0 }).toEqual({
        ...offFeat,
        unique_senders_to_account_24h: 0,
      });
    }
  }, 60_000);

  it('TC-ML2-84 rejected transfers and deposits are ignored by the ML features', async () => {
    const [a, b] = await fixture.accounts(2);
    const ms = BASE_TIME + 70 * DAY;
    await fixture.transfer({
      from: a,
      to: b,
      amount: '999999',
      at: new Date(ms - MIN).toISOString(),
      status: 'REJECTED',
    });
    await fixture.transfer({
      from: a,
      to: b,
      amount: '888888',
      at: new Date(ms - MIN).toISOString(),
      type: 'DEPOSIT',
    });
    await fixture.transfer({
      from: b,
      to: a,
      amount: '777777',
      at: new Date(ms - MIN).toISOString(),
      type: 'DEPOSIT',
    });
    const { events, facts } = await seedMl([{ from: a, to: b, amount: 50_000, ms, micro: 0 }]);
    const onFeat = await online.extractMl(events[0]);
    expect(onFeat).toEqual(new OfflineMlFeatures(facts).extract(events[0]));
    expect(onFeat.velocity_count_1h).toBe(1);
    expect(onFeat.time_delta_seconds).toBe(-1);
    expect(onFeat.in_out_ratio).toBe(0);
    expect(onFeat.is_first_time_interaction).toBe(1);
  }, 60_000);
});
