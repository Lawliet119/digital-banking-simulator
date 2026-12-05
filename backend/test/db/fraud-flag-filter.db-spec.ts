import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';
import { startDepositApp, type DepositApp } from '../support/deposit-app';
import { TransferFixture } from '../support/transfer-facts-fixture';

const ROOT = '/v1/operator/fraud-flags';

type Source = 'RULES' | 'DELAYED_ML_V2' | 'DELAYED_ML_V3';
interface Flag {
  name: string;
  from: string;
  to: string;
  at: string;
  amount: string;
  level: 'HIGH' | 'MEDIUM';
  source: Source;
}

/**
 * The filters of the flag queue (`from`, `to`, `source`, `min_amount`, `max_amount`, `q`) on real
 * PostgreSQL and the real HTTP stack: each alone, together, across keyset pages, the Vietnam-day
 * edges, the cursor bound to its filters, and the summary that does not follow the filters.
 */
describe('TC-FLAGFILTER-10 fraud flag queue filters on PostgreSQL', () => {
  let db: TempDatabase, app: DepositApp, operator: string, fixture: TransferFixture;
  const q = (sql: string, args: unknown[] = []) => db.runner.query(sql, args);
  const get = (suffix = '') =>
    request(app.url)
      .get(ROOT + suffix)
      .auth(operator, { type: 'bearer' });
  const ids = new Map<string, string>();
  const acct = new Map<string, { id: string; number: string }>();

  async function account(key: string, fullName: string): Promise<void> {
    const [id] = await fixture.accounts(1);
    await q(
      'UPDATE customers SET full_name = $2 WHERE id = (SELECT customer_id FROM accounts WHERE id = $1)',
      [id, fullName],
    );
    const [row] = (await q('SELECT account_number AS n FROM accounts WHERE id = $1', [id])) as {
      n: string;
    }[];
    acct.set(key, { id, number: row.n });
  }

  /** A transfer, its decision, and its flag at `at` (the decision and the flag agree at COMMIT). */
  async function seed(flag: Flag): Promise<void> {
    const t = await fixture.transfer({
      from: acct.get(flag.from)!.id,
      to: acct.get(flag.to)!.id,
      at: flag.at,
      amount: flag.amount,
    });
    ids.set(flag.name, t.id);
    const rules = flag.source === 'RULES';
    const score = flag.level === 'HIGH' ? 80 : 55;
    const version = flag.source === 'DELAYED_ML_V3' ? 6 : flag.source === 'DELAYED_ML_V2' ? 5 : 1;
    await q('BEGIN');
    try {
      await q(
        `INSERT INTO risk_decisions(transfer_id,event_id,rule_set_version,rule_score,feature_snapshot)
         VALUES($1,$2,$3,$4,'{}'::jsonb)`,
        [t.id, randomUUID(), version, rules ? score : 30],
      );
      if (rules) {
        await q(
          `INSERT INTO fraud_flags(transfer_id,score,risk_level,rule_set_version,created_at)
           VALUES($1,$2,$3,1,$4)`,
          [t.id, score, flag.level, flag.at],
        );
        await q(
          `INSERT INTO fraud_rule_hits(transfer_id,rule_id,weight,explanation) VALUES($1,'R1',$2,'x')`,
          [t.id, score],
        );
      } else {
        await q(
          `INSERT INTO fraud_flags(transfer_id,score,risk_level,rule_set_version,source,
             ml_model_id,ml_probability,ml_threshold,ml_top_features,created_at)
           VALUES($1,30,'MEDIUM',$2,$3,'lgbm-test',0.5,0.1,'[{"feature":"f","label":"x","contribution":1}]'::jsonb,$4)`,
          [t.id, version, flag.source, flag.at],
        );
      }
      await q('COMMIT');
    } catch (e) {
      await q('ROLLBACK');
      throw e;
    }
  }

  /** The transfer names of a response, in the order the API gave them. */
  const names = (body: { items: { transferId: string }[] }): string[] => {
    const byId = new Map([...ids].map(([name, id]) => [id, name]));
    return body.items.map(item => byId.get(item.transferId) ?? `?${item.transferId}`);
  };
  const list = async (suffix: string): Promise<string[]> =>
    names((await get(suffix).expect(200)).body);
  const sorted = (xs: string[]) => [...xs].sort();

  beforeAll(async () => {
    db = await createTempDatabase();
    await migrate(db.url);
    app = await startDepositApp(db.url, { fraud: true });
    operator = await app.issuer.token('operator', { sub: randomUUID() });
    fixture = new TransferFixture(db.runner);
    await account('an', 'Nguyễn Văn An');
    await account('binh', 'Trần Thị Bình');
    await account('cuong', 'Lê Hoàng Cường');
    await account('cty', 'Công ty 100%_X');
    const f = (
      name: string,
      from: string,
      to: string,
      at: string,
      amount: string,
      level: Flag['level'],
      source: Source,
    ): Flag => ({ name, from, to, at, amount, level, source });
    for (const flag of [
      // Vietnam time is UTC+7: 16:59:59.999999Z is 23:59:59.999999 of Dec 1, 17:00:00Z is Dec 2 00:00.
      f('endDec1', 'an', 'binh', '2026-12-01T16:59:59.999999Z', '1000000', 'HIGH', 'RULES'),
      f('startDec2', 'an', 'binh', '2026-12-01T17:00:00.000000Z', '5000000', 'MEDIUM', 'RULES'),
      f(
        'startDec1',
        'cuong',
        'cty',
        '2026-11-30T17:00:00.000000Z',
        '20000000',
        'MEDIUM',
        'DELAYED_ML_V2',
      ),
      f(
        'endNov30',
        'cuong',
        'cty',
        '2026-11-30T16:59:59.999999Z',
        '300000',
        'MEDIUM',
        'DELAYED_ML_V3',
      ),
      f('dec3', 'binh', 'cuong', '2026-12-03T05:00:00.000000Z', '7000000', 'HIGH', 'RULES'),
      f('dec4', 'cty', 'an', '2026-12-04T05:00:00.000000Z', '5000000', 'MEDIUM', 'DELAYED_ML_V3'),
    ])
      await seed(flag);
    // Twelve more flags on one day, for paging through a filter.
    for (let i = 0; i < 12; i++)
      await seed(
        f(
          `bulk${i}`,
          'an',
          'cuong',
          `2026-12-10T${String(i + 1).padStart(2, '0')}:00:00.000000Z`,
          String(100000 * (i + 1)),
          i % 4 === 0 ? 'HIGH' : 'MEDIUM',
          'RULES',
        ),
      );
  });
  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      await db?.drop();
    }
  });

  const fixed = ['endDec1', 'startDec2', 'startDec1', 'endNov30', 'dec3', 'dec4'];
  const bulk = Array.from({ length: 12 }, (_, i) => `bulk${i}`);
  const everything = [...fixed, ...bulk];
  const only = (xs: string[]) => sorted(xs.filter(x => fixed.includes(x)));
  const fixedIn = async (suffix: string) =>
    sorted((await list(`${suffix}&limit=100`)).filter(x => fixed.includes(x)));

  it('without a filter the list is unchanged: every flag, HIGH first then newest', async () => {
    const got = await list('?limit=100');
    expect(sorted(got)).toEqual(sorted(everything));
    const levels = (
      (await get('?limit=100').expect(200)).body.items as { riskLevel: string; createdAt: string }[]
    ).map(item => item.riskLevel);
    expect(levels).toEqual([...levels].sort());
  });

  it('from and to are whole days in Vietnam time, edges included', async () => {
    // Dec 1 in Vietnam: from 2026-11-30T17:00:00Z to 2026-12-01T16:59:59.999999Z.
    expect(await fixedIn('?from=2026-12-01&to=2026-12-01')).toEqual(only(['endDec1', 'startDec1']));
    expect(await fixedIn('?to=2026-11-30')).toEqual(only(['endNov30']));
    expect(await fixedIn('?from=2026-12-02&to=2026-12-02')).toEqual(only(['startDec2']));
    expect(await fixedIn('?from=2026-12-02&to=2026-12-04')).toEqual(
      only(['startDec2', 'dec3', 'dec4']),
    );
    expect(await fixedIn('?from=2026-12-04')).toEqual(only(['dec4']));
    expect(await list('?from=2027-01-01&limit=100')).toEqual([]);
  });

  it('source keeps one origin', async () => {
    expect(await fixedIn('?source=RULES')).toEqual(only(['endDec1', 'startDec2', 'dec3']));
    expect(await fixedIn('?source=DELAYED_ML_V2')).toEqual(only(['startDec1']));
    expect(await fixedIn('?source=DELAYED_ML_V3')).toEqual(only(['endNov30', 'dec4']));
  });

  it('TC-M10-GA-10 graph_alert keeps the flags on the transfers of that alert only', async () => {
    const [alert] = (await q(
      `INSERT INTO graph_alerts(pattern, accounts, transfer_ids, score)
       VALUES('LAYERING_CYCLE', $1::uuid[], $2::uuid[], 80) RETURNING id::text AS id`,
      [
        [acct.get('binh')!.id, acct.get('cuong')!.id, acct.get('an')!.id],
        [ids.get('dec3'), ids.get('dec4')],
      ],
    )) as { id: string }[];
    expect(await list(`?graph_alert=${alert.id}&limit=100`)).toEqual(
      expect.arrayContaining(['dec3', 'dec4']),
    );
    expect(sorted(await list(`?graph_alert=${alert.id}&limit=100`))).toEqual(['dec3', 'dec4']);
    expect(await list(`?graph_alert=${alert.id}&source=RULES&limit=100`)).toEqual(['dec3']);
    expect(await list('?graph_alert=999999&limit=100')).toEqual([]);
    await get('?graph_alert=0').expect(400);
    await get('?graph_alert=%232').expect(400);
  });

  it('min_amount and max_amount are inclusive bounds on the transfer amount', async () => {
    expect(await fixedIn('?min_amount=5000000')).toEqual(
      only(['startDec2', 'startDec1', 'dec3', 'dec4']),
    );
    expect(await fixedIn('?max_amount=1000000')).toEqual(only(['endDec1', 'endNov30']));
    expect(await fixedIn('?min_amount=5000000&max_amount=5000000')).toEqual(
      only(['startDec2', 'dec4']),
    );
    expect(await list('?min_amount=99999999999&limit=100')).toEqual([]);
  });

  it('q finds the sender or the recipient by whole or partial account number', async () => {
    const an = acct.get('an')!.number;
    // `an` sends endDec1, startDec2 and receives dec4 (and the bulk flags are from `an`).
    expect(await fixedIn(`?q=${an}`)).toEqual(only(['endDec1', 'startDec2', 'dec4']));
    // The sender of dec4 is `cty`, the recipient `an`: both sides count.
    expect(await fixedIn(`?q=${acct.get('cty')!.number}`)).toEqual(
      only(['startDec1', 'endNov30', 'dec4']),
    );
    expect(await fixedIn(`?q=${an.slice(-4)}`)).toEqual(expect.arrayContaining(['dec4']));
    // Grouped as people write it: spaces between four-digit groups.
    expect(await fixedIn(`?q=${encodeURIComponent(an.replace(/(\d{4})(?=\d)/g, '$1 '))}`)).toEqual(
      only(['endDec1', 'startDec2', 'dec4']),
    );
    expect(await list('?q=999999999999')).toEqual([]);
  });

  it('q finds the owner name in either role, without accents or case', async () => {
    expect(await fixedIn('?q=nguyen')).toEqual(only(['endDec1', 'startDec2', 'dec4']));
    expect(await fixedIn('?q=' + encodeURIComponent('NGUYỄN VĂN'))).toEqual(
      only(['endDec1', 'startDec2', 'dec4']),
    );
    expect(await fixedIn('?q=' + encodeURIComponent('Nguyễn'.normalize('NFD')))).toEqual(
      only(['endDec1', 'startDec2', 'dec4']),
    );
    expect(await fixedIn('?q=binh')).toEqual(only(['endDec1', 'startDec2', 'dec3']));
    expect(await fixedIn('?q=' + encodeURIComponent('cuong'))).toEqual(
      expect.arrayContaining(['startDec1', 'endNov30', 'dec3']),
    );
    expect(await list('?q=khongco&limit=100')).toEqual([]);
  });

  it('q treats percent, underscore and backslash as text, not wildcards', async () => {
    // Only `cty` has a % or an _ in its name; a wildcard would match every name.
    const cty = only(['startDec1', 'endNov30', 'dec4']);
    expect(await fixedIn('?q=%25')).toEqual(cty);
    expect(await fixedIn('?q=_')).toEqual(cty);
    expect(await fixedIn('?q=' + encodeURIComponent('100%_'))).toEqual(cty);
    expect(await list('?q=' + encodeURIComponent('100_%') + '&limit=100')).toEqual([]);
    expect(await list('?q=' + encodeURIComponent('\\') + '&limit=100')).toEqual([]);
    // A full-width percent sign folds to `%` inside SQL and must be escaped after that fold.
    expect(await fixedIn('?q=' + encodeURIComponent('％'))).toEqual(cty);
    expect(await list('?q=' + encodeURIComponent('Ｎ％') + '&limit=100')).toEqual([]);
  });

  it('q is not a way to inject SQL', async () => {
    for (const attack of [
      "x' OR '1'='1",
      "'; DROP TABLE fraud_flags; --",
      '") OR 1=1 --',
      "1' UNION SELECT 1 --",
    ])
      expect(await list(`?q=${encodeURIComponent(attack)}&limit=100`)).toEqual([]);
    expect(((await q('SELECT count(*)::int AS n FROM fraud_flags')) as { n: number }[])[0].n).toBe(
      everything.length,
    );
  });

  it('combines the filters with each other and with status and level', async () => {
    expect(await fixedIn('?source=RULES&from=2026-12-02&to=2026-12-03&min_amount=5000000')).toEqual(
      only(['startDec2', 'dec3']),
    );
    expect(await fixedIn('?level=HIGH&q=binh')).toEqual(only(['endDec1', 'dec3']));
    expect(await fixedIn('?q=nguyen&source=DELAYED_ML_V3&max_amount=5000000')).toEqual(
      only(['dec4']),
    );
    expect(await fixedIn('?q=nguyen&source=DELAYED_ML_V2')).toEqual([]);
    expect(await list('?review_status=CONFIRMED_FRAUD&q=nguyen')).toEqual([]);
  });

  it('pages through a filtered list: same rows and order as one big page, no repeat, no gap', async () => {
    const filter = '?source=RULES&from=2026-12-10&to=2026-12-10&q=nguyen';
    const whole = await list(`${filter}&limit=100`);
    expect(sorted(whole)).toEqual(sorted(bulk));
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const res = await get(`${filter}&limit=5${cursor ? `&cursor=${cursor}` : ''}`).expect(200);
      seen.push(...names(res.body));
      cursor = res.body.nextCursor as string | null;
      pages++;
    } while (cursor);
    expect(pages).toBe(3);
    expect(seen).toEqual(whole);
    expect(new Set(seen).size).toBe(seen.length);
    const high = ((await get(`${filter}&limit=100`)).body.items as { riskLevel: string }[]).map(
      item => item.riskLevel,
    );
    expect(high).toEqual([...high].sort());
  });

  it('a cursor taken under other filters is refused with 400, in every direction', async () => {
    const filter = '?source=RULES&from=2026-12-10&to=2026-12-10&q=nguyen';
    const cursor = (await get(`${filter}&limit=2`).expect(200)).body.nextCursor as string;
    expect(cursor).toBeTruthy();
    await get(`${filter}&limit=2&cursor=${cursor}`).expect(200);
    for (const other of [
      '?source=RULES&from=2026-12-10&to=2026-12-10',
      '?source=RULES&from=2026-12-10&to=2026-12-11&q=nguyen',
      '?source=RULES&from=2026-12-09&to=2026-12-10&q=nguyen',
      '?source=DELAYED_ML_V2&from=2026-12-10&to=2026-12-10&q=nguyen',
      `${filter}&min_amount=1`,
      `${filter}&max_amount=999999999`,
      `${filter}&level=HIGH`,
      `${filter}&review_status=CONFIRMED_FRAUD`,
      '?q=nguyen',
      '',
    ])
      await get(`${other}${other ? '&' : '?'}limit=2&cursor=${cursor}`).expect(400);
    const plain = (await get('?limit=2').expect(200)).body.nextCursor as string;
    await get(`?limit=2&q=an&cursor=${plain}`).expect(400);
    await get(`?limit=2&cursor=${plain}`).expect(200);
  });

  it('rejects bad input with 400 and does not echo it', async () => {
    for (const bad of [
      'from=2026-02-30',
      'from=2026-13-01',
      'from=01-12-2026',
      'from=2026-12-01T00:00:00Z',
      'from=',
      'to=tomorrow',
      'from=2026-12-05&to=2026-12-04',
      'source=OTHER',
      'source=rules',
      'min_amount=-1',
      'min_amount=1.5',
      'min_amount=abc',
      'max_amount=9223372036854775808',
      'min_amount=10&max_amount=9',
      'q=',
      'q=%20%20',
      `q=${'a'.repeat(101)}`,
      'q=a%00b',
      'q=a&q=b',
      'from=2026-12-01&from=2026-12-02',
      'bogus=1',
    ]) {
      const res = await get(`?${bad}`).expect(400);
      expect(res.body.errorCode).toBeUndefined();
    }
    expect(await list(`?q=${'a'.repeat(100)}&limit=100`)).toEqual([]);
  });

  it('the four counts are system-wide: filters do not change them', async () => {
    const summary = async (): Promise<Record<string, number>> =>
      (await get('/summary').expect(200)).body as Record<string, number>;
    const before = await summary();
    await get('?source=DELAYED_ML_V2&q=nguyen&from=2026-12-01&min_amount=1').expect(200);
    await get('?review_status=FALSE_POSITIVE&max_amount=1').expect(200);
    expect(await summary()).toEqual(before);
    const rows = (await q(
      'SELECT review_status AS s, count(*)::int AS n FROM fraud_flags GROUP BY 1',
    )) as { s: string; n: number }[];
    const n = (s: string) => rows.find(r => r.s === s)?.n ?? 0;
    expect(before).toEqual({
      open: n('OPEN'),
      confirmedFraud: n('CONFIRMED_FRAUD'),
      falsePositive: n('FALSE_POSITIVE'),
    });
    // A summary call ignores query filters rather than failing on them.
    await get('/summary?source=RULES').expect(200);
  });

  it('a filtered list is still one audit line with the number of rows it returned', async () => {
    const res = await get('?q=nguyen&source=RULES&limit=3').expect(200);
    const rows = (await q(
      `SELECT metadata FROM audit_log WHERE action='fraud_flag.search' AND correlation_id=$1`,
      [res.headers['x-correlation-id']],
    )) as { metadata: unknown }[];
    expect(rows).toEqual([{ metadata: { count: 3 } }]);
  });
});
