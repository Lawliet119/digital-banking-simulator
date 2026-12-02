import type { OfflineTransferFact } from '../features/offline-feature-provider';
import type { TransferEvent } from '../features/feature-provider';
import { OfflineMlFeatures } from './offline-ml-features';
import {
  deriveMlFeatures,
  ML_FEATURE_NAMES,
  type MlFeatures,
  type MlRawFacts,
} from './ml-features';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** 12:00 Vietnam time: time-of-day risk 0 everywhere, so only the other columns vary. */
const T0 = Date.parse('2026-03-10T05:00:00.000Z');

let counter = 0;
/** A fact whose id sorts in creation order unless `id` is given. */
function fact(
  from: string,
  to: string,
  atMs: number,
  amount: number,
  id?: string,
): OfflineTransferFact {
  counter += 1;
  return {
    id: id ?? `tx-${String(counter).padStart(6, '0')}`,
    fromAccountId: from,
    toAccountId: to,
    createdAt: new Date(atMs).toISOString(),
    amount: String(amount),
  };
}

function eventOf(f: OfflineTransferFact): TransferEvent {
  return {
    eventType: 'TransferCompleted',
    eventId: f.id,
    correlationId: `c-${f.id}`,
    transferId: f.id,
    fromAccountId: f.fromAccountId,
    toAccountId: f.toAccountId,
    fromUserId: `cust-${f.fromAccountId}`,
    toUserId: `cust-${f.toAccountId}`,
    type: 'TRANSFER',
    amount: f.amount,
    fromBalanceBefore: '1000000000',
    sameOwner: false,
    occurredAt: f.createdAt,
    fromAccountCreatedAt: '2020-01-01T00:00:00.000Z',
    toAccountCreatedAt: '2020-01-01T00:00:00.000Z',
  };
}

const ms = (f: OfflineTransferFact): number => Date.parse(f.createdAt);
const featuresOf = (facts: OfflineTransferFact[], target: OfflineTransferFact): MlFeatures =>
  new OfflineMlFeatures(facts).extract(eventOf(target));

/**
 * The definitions of plan §4.1 written the slow, obvious way: a filter over every fact for every
 * transfer. It shares only `deriveMlFeatures` with the implementation, so it checks the gathering.
 */
function oracle(all: OfflineTransferFact[], target: OfflineTransferFact): MlFeatures {
  const t = ms(target);
  const S = target.fromAccountId;
  const R = target.toAccountId;
  const inWindow = (f: OfflineTransferFact, width: number): boolean =>
    ms(f) > t - width && ms(f) <= t;
  const sent = all.filter(f => f.fromAccountId === S);
  const sentIn = (width: number): OfflineTransferFact[] => sent.filter(f => inWindow(f, width));
  const before = sent
    .filter(f => ms(f) < t || (ms(f) === t && f.id < target.id))
    .sort((a, b) => ms(a) - ms(b) || (a.id < b.id ? -1 : 1))
    .pop();
  const sum = (rows: OfflineTransferFact[]): bigint =>
    rows.reduce((total, f) => total + BigInt(f.amount), 0n);
  const raw: MlRawFacts = {
    occMs: t,
    amount: BigInt(target.amount),
    count1m: sentIn(MINUTE).length,
    count1h: sentIn(HOUR).length,
    sum1h: sum(sentIn(HOUR)),
    previous: before ? { atMs: ms(before), amount: BigInt(before.amount) } : null,
    uniqueRecipients1h: new Set(sentIn(HOUR).map(f => f.toAccountId)).size,
    uniqueRecipients24h: new Set(sentIn(DAY).map(f => f.toAccountId)).size,
    uniqueSenders24h: new Set(
      all.filter(f => f.toAccountId === R && inWindow(f, DAY)).map(f => f.fromAccountId),
    ).size,
    firstTime: !sent.some(f => f.toAccountId === R && ms(f) < t),
    inflow24h: sum(all.filter(f => f.toAccountId === S && f.id !== target.id && inWindow(f, DAY))),
    outflow24h: sum(sentIn(DAY)),
  };
  return deriveMlFeatures(raw);
}

describe('OfflineMlFeatures: every column on a hand-made history', () => {
  it('TC-ML2-10 the first transfer of an account: counts of one, no previous, first contact', () => {
    const only = fact('A', 'B', T0, 500_000);
    const f = featuresOf([only], only);
    expect(f).toMatchObject({
      amount_received: 500_000,
      time_of_day_risk: 0,
      time_delta_seconds: -1,
      velocity_count_1m: 1,
      velocity_count_1h: 1,
      velocity_sum_amount_1h: 500_000,
      velocity_spike_ratio: 1,
      amount_diff: 0,
      amount_diff_ratio: 0,
      unique_recipients_1h: 1,
      unique_recipients_24h: 1,
      unique_senders_to_account_24h: 1,
      is_first_time_interaction: 1,
      in_out_ratio: 0,
    });
    expect(f.amount_log).toBe(Math.log(500_000));
  });

  it('TC-ML2-11 previous transfer: seconds since it (rounded down), amount difference and ratio', () => {
    const earlier = fact('A', 'B', T0 - 90_999, 1_000_000);
    const now = fact('A', 'C', T0, 750_000);
    const f = featuresOf([earlier, now], now);
    expect(f.time_delta_seconds).toBe(90);
    expect(f.amount_diff).toBe(-250_000);
    expect(f.amount_diff_ratio).toBe(-0.25);
    expect(f.velocity_count_1m).toBe(1); // 90.999 s ago is outside the minute
    expect(f.velocity_count_1h).toBe(2);
    expect(f.velocity_sum_amount_1h).toBe(1_750_000);
    expect(f.velocity_spike_ratio).toBeCloseTo(750_000 / 1_750_000, 15);
  });

  it('TC-ML2-12 one-minute window is (t - 60 s, t]: exactly 60 s ago is out, 1 ms later is in', () => {
    const out = fact('A', 'B', T0 - MINUTE, 100_000);
    const inside = fact('A', 'B', T0 - MINUTE + 1, 100_000);
    const now = fact('A', 'B', T0, 100_000);
    expect(featuresOf([out, now], now).velocity_count_1m).toBe(1);
    expect(featuresOf([inside, now], now).velocity_count_1m).toBe(2);
    expect(featuresOf([out, inside, now], now).velocity_count_1m).toBe(2);
    expect(featuresOf([out, inside, now], now).velocity_count_1h).toBe(3);
  });

  it('TC-ML2-13 one-hour window is (t - 1 h, t]: count, total and distinct recipients', () => {
    const out = fact('A', 'X', T0 - HOUR, 300_000);
    const inside = fact('A', 'Y', T0 - HOUR + 1, 200_000);
    const now = fact('A', 'Z', T0, 100_000);
    const f = featuresOf([out, inside, now], now);
    expect(f.velocity_count_1h).toBe(2);
    expect(f.velocity_sum_amount_1h).toBe(300_000);
    expect(f.unique_recipients_1h).toBe(2);
    expect(f.unique_recipients_24h).toBe(3); // all three are inside 24 h
  });

  it('TC-ML2-14 24-hour windows: recipients, senders into the recipient, and money in and out', () => {
    const outOfDay = fact('A', 'X', T0 - DAY, 400_000);
    const insideDay = fact('A', 'Y', T0 - DAY + 1, 300_000);
    const now = fact('A', 'Z', T0, 100_000);
    const oldSender = fact('Q', 'Z', T0 - DAY, 10_000);
    const newSender = fact('P', 'Z', T0 - DAY + 1, 10_000);
    const sameSender = fact('A', 'Z', T0 - 5 * MINUTE, 10_000);
    const moneyIn = fact('M', 'A', T0 - 2 * HOUR, 900_000);
    const moneyInOld = fact('M', 'A', T0 - DAY, 5_000_000);
    const f = featuresOf(
      [outOfDay, insideDay, now, oldSender, newSender, sameSender, moneyIn, moneyInOld],
      now,
    );
    expect(f.unique_recipients_24h).toBe(2); // Y and Z; X is exactly 24 h old
    // Into Z in the day: P, A (twice, counted once) and this transfer's own sender A.
    expect(f.unique_senders_to_account_24h).toBe(2);
    // out: Y 300k + sameSender 10k + now 100k = 410k; in: 900k (the 5M one is 24 h old)
    expect(f.in_out_ratio).toBeCloseTo(900_000 / 410_001, 12);
  });

  it('TC-ML2-15 the same recipient repeated is one distinct recipient and not a first contact', () => {
    const first = fact('A', 'B', T0 - 3 * HOUR, 100_000);
    const again = fact('A', 'B', T0 - 30 * MINUTE, 100_000);
    const now = fact('A', 'B', T0, 100_000);
    const f = featuresOf([first, again, now], now);
    expect(f.unique_recipients_1h).toBe(1);
    expect(f.unique_recipients_24h).toBe(1);
    expect(f.is_first_time_interaction).toBe(0);
    expect(featuresOf([first, again, now], first).is_first_time_interaction).toBe(1);
  });

  it('TC-ML2-16 a first contact is judged strictly before this millisecond', () => {
    const a = fact('A', 'B', T0, 100_000, 'tx-a');
    const b = fact('A', 'B', T0, 100_000, 'tx-b');
    // Two transfers to the same new recipient in one millisecond: both are first contacts.
    expect(featuresOf([a, b], a).is_first_time_interaction).toBe(1);
    expect(featuresOf([a, b], b).is_first_time_interaction).toBe(1);
    const later = fact('A', 'B', T0 + 1, 100_000);
    expect(featuresOf([a, b, later], later).is_first_time_interaction).toBe(0);
  });

  it('TC-ML2-17 transfers of one millisecond see each other in every window', () => {
    const a = fact('A', 'B', T0, 100_000, 'tx-a');
    const b = fact('A', 'C', T0, 200_000, 'tx-b');
    for (const target of [a, b]) {
      const f = featuresOf([a, b], target);
      expect(f.velocity_count_1m).toBe(2);
      expect(f.velocity_count_1h).toBe(2);
      expect(f.velocity_sum_amount_1h).toBe(300_000);
      expect(f.unique_recipients_1h).toBe(2);
    }
  });

  it('TC-ML2-18 previous of a same-millisecond pair is decided by transfer id, then by time', () => {
    const older = fact('A', 'B', T0 - 10 * SECOND, 100_000, 'tx-0');
    const a = fact('A', 'B', T0, 200_000, 'tx-a');
    const b = fact('A', 'B', T0, 500_000, 'tx-b');
    const first = featuresOf([older, a, b], a);
    expect(first.time_delta_seconds).toBe(10); // before "tx-a" comes the older transfer
    expect(first.amount_diff).toBe(100_000);
    const second = featuresOf([older, a, b], b);
    expect(second.time_delta_seconds).toBe(0); // before "tx-b" comes "tx-a", same millisecond
    expect(second.amount_diff).toBe(300_000);
    expect(second.amount_diff_ratio).toBe(1.5);
  });

  it('TC-ML2-19 microseconds are ignored: the time is the millisecond', () => {
    const a = fact('A', 'B', T0, 100_000);
    const micro: OfflineTransferFact = {
      ...fact('A', 'B', T0 + MINUTE, 100_000),
      createdAt: new Date(T0 + MINUTE - 1).toISOString().replace('Z', '999Z'),
    };
    // 59.999999 s later is still 59.999 s: inside the window of the minute.
    expect(micro.createdAt.endsWith('.999999Z')).toBe(true);
    expect(featuresOf([a, micro], micro).velocity_count_1m).toBe(2);
  });

  it('TC-ML2-20 money that arrived is the 24 h before t and leaves this transfer out', () => {
    const paidIn = fact('M', 'A', T0 - HOUR, 800_000);
    const now = fact('A', 'B', T0, 400_000);
    const laterIn = fact('M', 'A', T0 + 1, 99_000_000); // after t: never used
    const f = featuresOf([paidIn, now, laterIn], now);
    expect(f.in_out_ratio).toBeCloseTo(800_000 / 400_001, 12);
  });

  it('TC-ML2-21 a transfer to the sender itself is not counted as money that arrived before it', () => {
    const loop = fact('A', 'A', T0, 400_000);
    expect(featuresOf([loop], loop).in_out_ratio).toBe(0);
  });

  it('TC-ML2-22 time of day follows Vietnam time', () => {
    const night = fact('A', 'B', Date.parse('2026-03-10T17:30:00.000Z'), 100_000); // 00:30
    const evening = fact('A', 'B', Date.parse('2026-03-10T15:00:00.000Z'), 100_000); // 22:00
    expect(featuresOf([night], night).time_of_day_risk).toBe(2);
    expect(featuresOf([evening], evening).time_of_day_risk).toBe(1);
  });
});

describe('OfflineMlFeatures: the input', () => {
  it('TC-ML2-23 repeats of the same fact count once; conflicting repeats and bad facts are refused', () => {
    const a = fact('A', 'B', T0, 100_000);
    const index = new OfflineMlFeatures([a, a]);
    expect(index.size).toBe(1);
    expect(index.extract(eventOf(a)).velocity_count_1m).toBe(1);
    expect(() => new OfflineMlFeatures([a, { ...a, amount: '200000' }])).toThrow(/Conflicting/);
    expect(() => new OfflineMlFeatures([{ ...a, amount: '0' }])).toThrow(/Invalid completed/);
    expect(() => new OfflineMlFeatures([{ ...a, amount: '1.5' }])).toThrow(/Invalid completed/);
    expect(() => new OfflineMlFeatures([{ ...a, id: '' }])).toThrow(/Invalid completed/);
    expect(() => new OfflineMlFeatures([{ ...a, createdAt: 'yesterday' }])).toThrow(/timestamp/);
  });

  it('TC-ML2-24 an event that is not one of the supplied facts is refused', () => {
    const a = fact('A', 'B', T0, 100_000);
    const index = new OfflineMlFeatures([a]);
    expect(() => index.extract(eventOf(fact('A', 'B', T0, 100_000)))).toThrow(/does not match/);
    expect(() => index.extract({ ...eventOf(a), amount: '100001' })).toThrow(/does not match/);
    expect(() => index.extract({ ...eventOf(a), toAccountId: 'C' })).toThrow(/does not match/);
    expect(() =>
      index.extract({ ...eventOf(a), occurredAt: new Date(T0 + 1).toISOString() }),
    ).toThrow(/does not match/);
  });

  it('TC-ML2-25 vector(slot) holds the same fifteen numbers as extract', () => {
    const a = fact('A', 'B', T0 - MINUTE, 100_000);
    const b = fact('A', 'C', T0, 300_000);
    const index = new OfflineMlFeatures([a, b]);
    const expected = index.extract(eventOf(b));
    expect(Array.from(index.vector(1))).toEqual(ML_FEATURE_NAMES.map(name => expected[name]));
  });
});

/** A reproducible pseudo-random generator (mulberry32). */
function prng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 700 transfers among 9 accounts. Most times sit exactly on a window edge of an earlier transfer
 * (0, ±1 ms around 1 minute, 1 hour and 24 hours), so equality at every boundary, and several
 * transfers per millisecond, are the common case rather than the exception.
 */
function edgeHeavyHistory(seed: number): OfflineTransferFact[] {
  const next = prng(seed);
  const pick = (n: number): number => Math.floor(next() * n);
  const accounts = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I'];
  const edges = [
    0,
    1,
    -1,
    MINUTE,
    MINUTE - 1,
    MINUTE + 1,
    HOUR,
    HOUR - 1,
    HOUR + 1,
    DAY,
    DAY - 1,
    DAY + 1,
    5 * MINUTE,
    30 * MINUTE,
  ];
  const facts: OfflineTransferFact[] = [];
  const times: number[] = [];
  for (let i = 0; i < 700; i++) {
    let at: number;
    if (times.length === 0 || next() < 0.15) at = T0 + pick(3 * DAY);
    else at = times[pick(times.length)] + edges[pick(edges.length)];
    times.push(at);
    const from = accounts[pick(accounts.length)];
    let to = accounts[pick(accounts.length)];
    if (next() < 0.9 && to === from) to = accounts[(accounts.indexOf(to) + 1) % accounts.length];
    // Ids are not in time order, so ties between equal milliseconds are decided by the id itself.
    facts.push(
      fact(
        from,
        to,
        at,
        1_000 * (1 + pick(5_000)),
        `id-${String(pick(1e9)).padStart(9, '0')}-${i}`,
      ),
    );
  }
  return facts;
}

describe('OfflineMlFeatures against the plain definitions', () => {
  it('TC-ML2-30 equals the brute-force definition for every one of 700 edge-heavy transfers (three seeds)', () => {
    let sameMillisecond = 0;
    let withPrevious = 0;
    let withInflow = 0;
    for (const seed of [11, 2026, 90210]) {
      const facts = edgeHeavyHistory(seed);
      const index = new OfflineMlFeatures(facts);
      const perMs = new Map<string, number>();
      for (const f of facts) {
        const key = `${f.fromAccountId}@${ms(f)}`;
        perMs.set(key, (perMs.get(key) ?? 0) + 1);
      }
      for (const f of facts) {
        const got = index.extract(eventOf(f));
        const want = oracle(facts, f);
        expect([f.id, got]).toEqual([f.id, want]);
        if ((perMs.get(`${f.fromAccountId}@${ms(f)}`) ?? 0) > 1) sameMillisecond++;
        if (got.time_delta_seconds >= 0) withPrevious++;
        if (got.in_out_ratio > 0) withInflow++;
      }
    }
    // The comparison is not vacuous: boundaries, ties, previous transfers and inflow all occur.
    expect(sameMillisecond).toBeGreaterThan(100);
    expect(withPrevious).toBeGreaterThan(1500);
    expect(withInflow).toBeGreaterThan(300);
  }, 120_000);

  it('TC-ML2-31 no future leak: with only the transfers up to t, the features of 200 transfers are the same', () => {
    const facts = edgeHeavyHistory(7);
    const full = new OfflineMlFeatures(facts);
    const next = prng(99);
    for (let n = 0; n < 200; n++) {
      const target = facts[Math.floor(next() * facts.length)];
      const upToNow = facts.filter(f => ms(f) <= ms(target));
      const cut = new OfflineMlFeatures(upToNow).extract(eventOf(target));
      expect([target.id, cut]).toEqual([target.id, full.extract(eventOf(target))]);
    }
  }, 120_000);

  it('TC-ML2-32 the order of the input does not change any feature', () => {
    const facts = edgeHeavyHistory(5);
    const shuffled = [...facts].reverse();
    const a = new OfflineMlFeatures(facts);
    const b = new OfflineMlFeatures(shuffled);
    for (const f of facts.slice(0, 150)) {
      expect(b.extract(eventOf(f))).toEqual(a.extract(eventOf(f)));
    }
  });
});
