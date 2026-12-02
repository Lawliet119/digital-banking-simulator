import type { TransferEvent } from './feature-provider';
import { OnlineFeatureProvider } from './online-feature-provider';
import { TransferFacts, mlFactQueries, type MlSender, type Queryable } from './transfer-facts';

const OCC = Date.parse('2026-03-10T05:00:00.123Z'); // 12:00 in Vietnam: time-of-day risk 0
const event = {
  transferId: 'current',
  fromAccountId: 'from',
  toAccountId: 'to',
  amount: '400000',
  occurredAt: new Date(OCC).toISOString(),
} as TransferEvent;

const SENDER: MlSender = {
  count1m: 0,
  count1h: 0,
  sum1h: 0n,
  recipients1h: 0,
  recipients24h: 0,
  sum24h: 0n,
  toIn1h: false,
  toIn24h: false,
  currentVisible: false,
  previous: null,
  firstTime: true,
};

describe('OnlineFeatureProvider.extractMl: this transfer is added when the database does not show it yet', () => {
  const setup = (
    over: {
      sender?: Partial<MlSender>;
      inflow?: bigint;
      senders?: { senders: number; senderIn: boolean };
      deferred?: boolean;
    } = {},
  ) => {
    const facts = {
      snapshot: jest.fn(),
      mlSender: jest.fn().mockResolvedValue({ ...SENDER, ...over.sender }),
      mlInflow: jest.fn().mockResolvedValue(over.inflow ?? 0n),
      isDeferredCredit: jest.fn().mockResolvedValue(over.deferred ?? false),
      mlSenders: jest.fn().mockResolvedValue(over.senders ?? { senders: 0, senderIn: false }),
    };
    facts.snapshot.mockImplementation((read: (inner: unknown) => Promise<unknown>) => read(facts));
    const provider = new OnlineFeatureProvider({
      facts: facts as unknown as TransferFacts,
      perTxLimit: 500_000n,
    });
    return { facts, provider };
  };

  it('TC-ML2-40 with nothing else around, every window holds exactly this transfer', async () => {
    const { provider } = setup();
    expect(await provider.extractMl(event)).toMatchObject({
      amount_received: 400_000,
      velocity_count_1m: 1,
      velocity_count_1h: 1,
      velocity_sum_amount_1h: 400_000,
      velocity_spike_ratio: 1,
      unique_recipients_1h: 1,
      unique_recipients_24h: 1,
      unique_senders_to_account_24h: 1,
      is_first_time_interaction: 1,
      time_delta_seconds: -1,
      in_out_ratio: 0,
    });
  });

  it('TC-ML2-41 adds this transfer to counts, totals and outflow when its row is not visible yet', async () => {
    const { provider } = setup({
      sender: { count1m: 1, count1h: 3, sum1h: 600_000n, sum24h: 900_000n },
      inflow: 1_300_001n,
    });
    const f = await provider.extractMl(event);
    expect(f.velocity_count_1m).toBe(2);
    expect(f.velocity_count_1h).toBe(4);
    expect(f.velocity_sum_amount_1h).toBe(1_000_000);
    expect(f.velocity_spike_ratio).toBeCloseTo(0.4, 15);
    expect(f.in_out_ratio).toBe(1_300_001 / (1_300_000 + 1)); // outflow 900k + 400k
  });

  it('TC-ML2-41b adds nothing when the database already shows this transfer: it is in the numbers', async () => {
    const { provider } = setup({
      sender: {
        currentVisible: true,
        count1m: 2,
        count1h: 4,
        sum1h: 1_000_000n,
        sum24h: 1_300_000n,
        recipients1h: 3,
        recipients24h: 4,
        toIn1h: true,
        toIn24h: true,
      },
      inflow: 1_300_001n,
      senders: { senders: 5, senderIn: true },
    });
    const f = await provider.extractMl(event);
    expect(f.velocity_count_1m).toBe(2);
    expect(f.velocity_count_1h).toBe(4);
    expect(f.velocity_sum_amount_1h).toBe(1_000_000);
    expect([f.unique_recipients_1h, f.unique_recipients_24h]).toEqual([3, 4]);
    expect(f.unique_senders_to_account_24h).toBe(5);
    expect(f.in_out_ratio).toBe(1_300_001 / (1_300_000 + 1));
  });

  it('TC-ML2-41c a visible transfer to oneself is taken out of the money that arrived', async () => {
    const loop = { ...event, toAccountId: 'from' } as TransferEvent;
    const { provider } = setup({
      sender: { currentVisible: true, count1m: 1, count1h: 1, sum1h: 400_000n, sum24h: 400_000n },
      inflow: 1_000_000n, // includes this transfer's own 400000
    });
    const f = await provider.extractMl(loop);
    expect(f.in_out_ratio).toBe(600_000 / 400_001);
    // Not visible yet: it is not in the money received, so nothing is taken out.
    const notYet = setup({ inflow: 600_000n }).provider;
    expect((await notYet.extractMl(loop)).in_out_ratio).toBe(600_000 / 400_001);
  });

  it('TC-ML2-42 adds this recipient to the sets only when it is not already in them', async () => {
    const fresh = await setup({
      sender: { recipients1h: 2, recipients24h: 3, toIn1h: false, toIn24h: false },
    }).provider.extractMl(event);
    expect([fresh.unique_recipients_1h, fresh.unique_recipients_24h]).toEqual([3, 4]);
    const known = await setup({
      sender: { recipients1h: 2, recipients24h: 3, toIn1h: true, toIn24h: true },
    }).provider.extractMl(event);
    expect([known.unique_recipients_1h, known.unique_recipients_24h]).toEqual([2, 3]);
    const onlyDay = await setup({
      sender: { recipients1h: 1, recipients24h: 3, toIn1h: false, toIn24h: true },
    }).provider.extractMl(event);
    expect([onlyDay.unique_recipients_1h, onlyDay.unique_recipients_24h]).toEqual([2, 3]);
  });

  it('TC-ML2-43 adds this sender to the senders of the recipient only when it is not already among them', async () => {
    const newSender = await setup({ senders: { senders: 4, senderIn: false } }).provider.extractMl(
      event,
    );
    expect(newSender.unique_senders_to_account_24h).toBe(5);
    const knownSender = await setup({ senders: { senders: 4, senderIn: true } }).provider.extractMl(
      event,
    );
    expect(knownSender.unique_senders_to_account_24h).toBe(4);
  });

  it('TC-ML2-44 a recipient that takes donations through review is not queried: its sender count is 1', async () => {
    const { facts, provider } = setup({
      deferred: true,
      senders: { senders: 9999, senderIn: true },
    });
    const f = await provider.extractMl(event);
    expect(f.unique_senders_to_account_24h).toBe(1);
    expect(facts.isDeferredCredit).toHaveBeenCalledWith('to');
    expect(facts.mlSenders).not.toHaveBeenCalled();
  });

  it('TC-ML2-45 the previous transfer gives the delta, difference and ratio; it comes from the SQL', async () => {
    const { provider } = setup({
      sender: {
        previous: { atMs: OCC - 125_999, amount: 500_000n },
        count1h: 1,
        sum1h: 500_000n,
        sum24h: 500_000n,
      },
    });
    const f = await provider.extractMl(event);
    expect(f.time_delta_seconds).toBe(125);
    expect(f.amount_diff).toBe(-100_000);
    expect(f.amount_diff_ratio).toBe(-0.2);
  });

  it('TC-ML2-46 reads everything through the one snapshot it opens, with the event ids and time', async () => {
    const { facts, provider } = setup();
    await provider.extractMl(event);
    expect(facts.snapshot).toHaveBeenCalledTimes(1);
    expect(facts.mlSender).toHaveBeenCalledWith('from', 'to', 'current', OCC);
    expect(facts.mlInflow).toHaveBeenCalledWith('from', OCC);
    expect(facts.mlSenders).toHaveBeenCalledWith('from', 'to', OCC);
  });

  it('TC-ML2-47 a failed read rejects: no partial features', async () => {
    const { facts, provider } = setup();
    facts.mlInflow.mockRejectedValue(new Error('connection lost'));
    await expect(provider.extractMl(event)).rejects.toThrow('connection lost');
  });
});

describe('TransferFacts ML statements', () => {
  const recorder = (rows: unknown[]) => {
    const calls: { sql: string; params: unknown[] }[] = [];
    const db: Queryable = {
      query: jest.fn((sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        return Promise.resolve(rows);
      }),
    };
    return { calls, facts: new TransferFacts(db) };
  };

  it('TC-ML2-50 mlSender maps the row and passes the windows in milliseconds', async () => {
    const { calls, facts } = recorder([
      {
        c1m: 1,
        c1h: 2,
        sum1h: '300000',
        r1h: 2,
        r24h: 3,
        sum24h: '900000',
        to_in_1h: true,
        to_in_24h: false,
        prev_amount: '250000',
        prev_ms: '1773118799000',
        first_time: false,
        current_visible: true,
      },
    ]);
    const sender = await facts.mlSender('from', 'to', 'current', OCC);
    expect(sender).toEqual({
      count1m: 1,
      count1h: 2,
      sum1h: 300_000n,
      recipients1h: 2,
      recipients24h: 3,
      sum24h: 900_000n,
      toIn1h: true,
      toIn24h: false,
      currentVisible: true,
      previous: { atMs: 1_773_118_799_000, amount: 250_000n },
      firstTime: false,
    });
    const iso = (ms: number): string => new Date(ms).toISOString();
    expect(calls[0].params).toEqual([
      'from',
      iso(OCC - 86_400_000 + 1), // 24 h window starts 1 ms after the edge
      iso(OCC + 1), // and ends inside this millisecond
      'current',
      iso(OCC - 60_000 + 1),
      iso(OCC - 3_600_000 + 1),
      'to',
      iso(OCC), // the start of this millisecond
    ]);
  });

  it('TC-ML2-51 mlSender returns no previous when the SQL finds none', async () => {
    const { facts } = recorder([
      {
        c1m: 0,
        c1h: 0,
        sum1h: '0',
        r1h: 0,
        r24h: 0,
        sum24h: '0',
        to_in_1h: false,
        to_in_24h: false,
        prev_amount: null,
        prev_ms: null,
        first_time: true,
        current_visible: false,
      },
    ]);
    const sender = await facts.mlSender('from', 'to', 'current', OCC);
    expect(sender.previous).toBeNull();
    expect(sender.firstTime).toBe(true);
    expect(sender.currentVisible).toBe(false);
  });

  it('TC-ML2-52 mlInflow, mlSenders and isDeferredCredit map their rows', async () => {
    expect(await recorder([{ inflow: '1250000' }]).facts.mlInflow('from', OCC)).toBe(1_250_000n);
    expect(
      await recorder([{ senders: 7, sender_in: true }]).facts.mlSenders('from', 'to', OCC),
    ).toEqual({ senders: 7, senderIn: true });
    expect(await recorder([{ deferred_credit: true }]).facts.isDeferredCredit('to')).toBe(true);
    expect(await recorder([{ deferred_credit: false }]).facts.isDeferredCredit('to')).toBe(false);
    expect(await recorder([]).facts.isDeferredCredit('missing')).toBe(false);
  });

  it('TC-ML2-53 every statement reads the view and the completed-transfer predicate, never the table', () => {
    const queries = mlFactQueries('from', 'to', 'current', OCC);
    for (const key of ['sender', 'inflow', 'senders'] as const) {
      expect(queries[key].sql).toContain('v_transfer_facts');
      expect(queries[key].sql).not.toMatch(/\bFROM\s+transfers\b/);
      expect(queries[key].sql).toContain(`status = 'COMPLETED' AND type = 'TRANSFER'`);
    }
    expect(queries.deferred.sql).toBe('SELECT deferred_credit FROM accounts WHERE id = $1');
  });

  it('TC-ML2-54 the windows read no id: a busy account costs no heap reads', () => {
    const queries = mlFactQueries('from', 'to', 'current', OCC);
    // The money-in and senders statements never mention the transfer id at all.
    expect(queries.inflow.sql).not.toMatch(/\bid\b/);
    expect(queries.senders.sql).not.toMatch(/\bid\b/);
    // The sender statement names it only in the same-millisecond lookup and the one-row probe.
    const withoutLookups = queries.sender.sql
      .replace(/id < \$4/g, '')
      .replace(/WHERE id = \$4/g, '')
      .replace(/ORDER BY id DESC/g, '');
    expect(withoutLookups).not.toMatch(/\bid\b/);
    expect(queries.sender.sql).not.toMatch(/id <> /);
  });
});
