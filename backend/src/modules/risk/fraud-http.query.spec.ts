import { BadRequestException } from '@nestjs/common';
import {
  buildListSql,
  cursorFor,
  FraudQueryPipe,
  vietnamDayEndIso,
  vietnamDayStartIso,
  type FraudQuery,
} from './fraud-http.query';

const ID = '2e859a80-d4d0-471d-8cee-e9d0de9d4bc7';
const TIME = '2026-12-01T03:15:42.123456Z';
const pipe = new FraudQueryPipe();
const parse = (raw: Record<string, unknown>): FraudQuery => pipe.transform(raw);
const rejects = (raw: unknown) => expect(() => pipe.transform(raw)).toThrow(BadRequestException);
const row = { riskLevel: 'HIGH', createdAt: TIME, transferId: ID };

describe('TC-FLAGFILTER-01 fraud queue query pipe (no database)', () => {
  it('defaults to no filter and keeps the old keys working', () => {
    expect(parse({})).toEqual({
      status: 'OPEN',
      level: null,
      limit: 20,
      filters: {
        from: null,
        to: null,
        source: null,
        minAmount: null,
        maxAmount: null,
        q: null,
        graphAlert: null,
      },
      after: null,
    });
    expect(parse({ review_status: 'FALSE_POSITIVE', level: 'HIGH', limit: '5' })).toMatchObject({
      status: 'FALSE_POSITIVE',
      level: 'HIGH',
      limit: 5,
    });
  });

  it('reads every new filter', () => {
    expect(
      parse({
        from: '2026-12-01',
        to: '2026-12-05',
        source: 'DELAYED_ML_V3',
        min_amount: '1000000',
        max_amount: '50000000',
        q: '  Nguyễn  ',
        graph_alert: '2',
      }).filters,
    ).toEqual({
      from: '2026-12-01',
      to: '2026-12-05',
      source: 'DELAYED_ML_V3',
      minAmount: '1000000',
      maxAmount: '50000000',
      q: 'Nguyễn',
      graphAlert: '2',
    });
  });

  it('TC-M10-GA-01 reads the MODEL source and a graph alert id, refuses a bad id', () => {
    expect(parse({ source: 'MODEL' }).filters.source).toBe('MODEL');
    expect(parse({ graph_alert: '123456789012345678' }).filters.graphAlert).toBe(
      '123456789012345678',
    );
    for (const bad of ['0', '02', '-1', '#2', '1.5', '', 'abc', '1234567890123456789'])
      rejects({ graph_alert: bad });
    rejects({ graph_alert: ['1', '2'] });
  });

  it('accepts the same day for from and to and equal amounts', () => {
    expect(() => parse({ from: '2026-12-01', to: '2026-12-01' })).not.toThrow();
    expect(() => parse({ min_amount: '5', max_amount: '5' })).not.toThrow();
    expect(() => parse({ min_amount: '0' })).not.toThrow();
  });

  it('refuses a bad date, an inverted range and a date that rolls over', () => {
    rejects({ from: '2026-13-01' });
    rejects({ from: '2026-02-30' });
    rejects({ to: '2026-12-1' });
    rejects({ from: '2026-12-01T00:00:00Z' });
    rejects({ from: '1999-12-31' });
    rejects({ from: '2026-12-05', to: '2026-12-04' });
    rejects({ from: ['2026-12-01', '2026-12-02'] });
    rejects({ from: '' });
  });

  it('refuses an amount that is not whole non-negative VND, or min above max', () => {
    for (const bad of ['-1', '1.5', '1,5', '01', '1e3', ' 5', 'abc', '', '9223372036854775808']) {
      rejects({ min_amount: bad });
      rejects({ max_amount: bad });
    }
    rejects({ min_amount: '10', max_amount: '9' });
    rejects({ min_amount: '9999999999999999999', max_amount: '10' });
  });

  it('refuses an unknown source', () => {
    rejects({ source: 'AI' });
    rejects({ source: 'rules' });
    rejects({ source: '' });
    rejects({ source: ['RULES', 'DELAYED_ML_V2'] });
  });

  it('keeps q to 1 to 100 characters without control characters, NFC, one plain string', () => {
    expect(parse({ q: 'a'.repeat(100) }).filters.q).toHaveLength(100);
    expect(parse({ q: 'Nguyễn'.normalize('NFD') }).filters.q).toBe('Nguyễn'.normalize('NFC'));
    rejects({ q: 'a'.repeat(101) });
    rejects({ q: '' });
    rejects({ q: '   ' });
    rejects({ q: 'a\u0000b' });
    rejects({ q: 'a\nb' });
    rejects({ q: ['a', 'b'] });
    rejects({ q: { $ne: 'x' } });
  });

  it('removes the spaces of a number typed in groups', () => {
    expect(parse({ q: '1000 0000 0006' }).filters.q).toBe('100000000006');
    expect(parse({ q: 'Lê Hoàng' }).filters.q).toBe('Lê Hoàng');
  });

  it('still refuses an unknown key', () => {
    rejects({ search: 'x' });
    rejects({ min: '1' });
    rejects(null);
    rejects([]);
  });
});

describe('TC-FLAGFILTER-02 cursor carries the filters (no database)', () => {
  const filtered = { from: '2026-12-01', source: 'RULES', min_amount: '10', q: 'an' };

  it('round-trips under the same filters', () => {
    const first = parse(filtered);
    const cursor = cursorFor(first, row);
    expect(parse({ ...filtered, cursor }).after).toEqual({ rank: 0, time: TIME, id: ID });
  });

  it('rejects the cursor when any filter changes, appears or disappears', () => {
    const cursor = cursorFor(parse(filtered), row);
    for (const other of [
      { ...filtered, from: '2026-12-02' },
      { ...filtered, to: '2026-12-09' },
      { ...filtered, source: 'DELAYED_ML_V2' },
      { ...filtered, min_amount: '11' },
      { ...filtered, max_amount: '99' },
      { ...filtered, q: 'ab' },
      { ...filtered, graph_alert: '2' },
      { from: '2026-12-01', source: 'RULES', min_amount: '10' },
      { review_status: 'CONFIRMED_FRAUD', ...filtered },
      { level: 'HIGH', ...filtered },
    ])
      rejects({ ...other, cursor });
  });

  it('rejects a cursor made without filters once a filter is added, and the old five-field shape', () => {
    const plain = cursorFor(parse({}), row);
    rejects({ q: 'an', cursor: plain });
    expect(parse({ cursor: plain }).after).not.toBeNull();
    const old = Buffer.from(JSON.stringify(['OPEN', null, 0, TIME, ID])).toString('base64url');
    rejects({ cursor: old });
  });

  it('rejects a cursor whose filter key is forged or malformed', () => {
    const forge = (key: unknown) =>
      Buffer.from(JSON.stringify(['OPEN', null, 0, TIME, ID, key])).toString('base64url');
    rejects({ cursor: forge(null) });
    rejects({ cursor: forge([null, null, null, null, null]) });
    rejects({ cursor: forge('x') });
    rejects({ q: 'an', cursor: forge([null, null, null, null, null, 'an', 'extra']) });
  });
});

describe('TC-FLAGFILTER-03 Vietnam day bounds (no database)', () => {
  it('maps a day to [00:00 UTC+7, next 00:00 UTC+7) in UTC', () => {
    expect(vietnamDayStartIso('2026-12-01')).toBe('2026-11-30T17:00:00.000Z');
    expect(vietnamDayEndIso('2026-12-01')).toBe('2026-12-01T17:00:00.000Z');
    expect(vietnamDayEndIso('2026-12-31')).toBe('2026-12-31T17:00:00.000Z');
    expect(vietnamDayStartIso('2027-01-01')).toBe('2026-12-31T17:00:00.000Z');
  });
});

describe('TC-FLAGFILTER-04 list SQL is parameterised (no database)', () => {
  const sql = (raw: Record<string, unknown>) => buildListSql(parse(raw), 'f.transfer_id');

  it('adds no clause for an absent filter', () => {
    const { sql: text, parameters } = sql({});
    expect(text).not.toContain('hit');
    expect(text).not.toContain('t.amount');
    expect(text).not.toContain('f.source');
    expect(text).not.toContain('f.created_at >=');
    expect(parameters).toEqual(['OPEN', 21]);
  });

  it('puts every value in a bind parameter, never in the text', () => {
    const attack = "x'; DROP TABLE accounts; --";
    const { sql: text, parameters } = sql({
      from: '2026-12-01',
      to: '2026-12-02',
      source: 'RULES',
      min_amount: '10',
      max_amount: '20',
      q: attack,
    });
    expect(text).not.toContain('DROP');
    expect(text).not.toContain('2026-12');
    expect(parameters).toContain(attack);
    expect(parameters).toContain('2026-11-30T17:00:00.000Z');
    expect(parameters).toContain('2026-12-02T17:00:00.000Z');
    expect(text.match(/\$\d+/g)?.length).toBeGreaterThanOrEqual(parameters.length);
    for (let i = 1; i <= parameters.length; i++) expect(text).toContain(`$${i}`);
  });

  it('looks a 12-digit q up by exact number, fewer digits as part of a number, text as a name', () => {
    expect(sql({ q: '100000000006' }).sql).toContain('a.account_number = $2::text');
    expect(sql({ q: '1000' }).sql).toContain("a.account_number LIKE '%' || $2::text || '%'");
    const name = sql({ q: '50%_' }).sql;
    expect(name).toContain('lower(public.f_unaccent(c.full_name)) LIKE');
    expect(name).toContain("ESCAPE '\\'");
    expect(name).toContain('JOIN customers c');
    expect(sql({ q: '1000' }).sql).not.toContain('JOIN customers');
  });

  it('TC-M10-GA-02 keeps only flags on a transfer of the graph alert, the id a bind parameter', () => {
    const { sql: text, parameters } = sql({ graph_alert: '42' });
    expect(text).toContain(
      'f.transfer_id IN (SELECT unnest(g.transfer_ids) FROM graph_alerts g WHERE g.id = $2::bigint)',
    );
    expect(parameters).toEqual(['OPEN', '42', 21]);
    expect(sql({}).sql).not.toContain('graph_alerts');
  });

  it('matches the sender or the recipient', () => {
    const { sql: text } = sql({ q: 'an' });
    expect(text).toContain('t.from_account_id IN (SELECT id FROM hit)');
    expect(text).toContain('t.to_account_id IN (SELECT id FROM hit)');
  });

  it('keeps the keyset condition and the order', () => {
    const first = parse({ q: 'an' });
    const next = parse({ q: 'an', cursor: cursorFor(first, row) });
    const { sql: text, parameters } = buildListSql(next, 'f.transfer_id');
    expect(text).toContain('(f.created_at, f.transfer_id) <');
    expect(text).toContain('ORDER BY f.risk_level, f.created_at DESC, f.transfer_id DESC');
    expect(parameters.slice(-4)).toEqual(['HIGH', TIME, ID, 21]);
  });
});
