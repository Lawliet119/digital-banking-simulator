import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createPiiCipher } from '../../src/common/pii';
import { sampleSignUp } from '../../src/common/id-card/id-card-sample';
import { DEVELOPMENT_PII_ENCRYPTION_KEY } from '../../src/config/validation.schema';
import { startOnboardingApp } from '../support/onboarding-app';
import {
  createTempDatabase,
  migrate,
  migrateThrough,
  type TempDatabase,
} from '../support/temp-database';

const BEFORE = 'AddApprovalRequests1795000042000';
const ENCRYPT = 'EncryptCustomerPii1795000043000';
const CLEAR = {
  dateOfBirth: '1991-07-23',
  permanentAddress: 'Số 9 Phố Thử, Đà Nẵng',
  phoneNumber: '+84987654321',
};

describe('P4 (ADR-23) personal data is stored encrypted', () => {
  let db: TempDatabase;
  let stack: Awaited<ReturnType<typeof startOnboardingApp>>;
  const q = (sql: string, args: unknown[] = []) => db.runner.query(sql, args);

  beforeAll(async () => {
    db = await createTempDatabase();
    await migrate(db.url);
    stack = await startOnboardingApp(db.url);
  });
  afterAll(async () => {
    try {
      await stack?.close();
    } finally {
      await db?.drop();
    }
  });

  const signUp = async () => {
    const token = await stack.issuer.token('customer', { sub: randomUUID() });
    const res = await request(stack.url)
      .post('/v1/customers/me')
      .auth(token, { type: 'bearer' })
      .send({
        ...sampleSignUp('Lê Văn Kín', {
          dateOfBirth: CLEAR.dateOfBirth,
          permanentAddress: CLEAR.permanentAddress,
        }),
        phoneNumber: '0987654321',
      })
      .expect(200);
    return { token, id: res.body.id as string, body: res.body };
  };
  const me = (token: string) =>
    request(stack.url).get('/v1/customers/me').auth(token, { type: 'bearer' });

  it('keeps no clear value in the row and still answers the owner with the clear values', async () => {
    const user = await signUp();
    expect(user.body).toMatchObject(CLEAR);
    const [{ dek, data, userId }] = await q(
      'SELECT pii_dek AS dek, pii_data AS data, user_id AS "userId" FROM customers WHERE id=$1',
      [user.id],
    );
    // The whole ID number is sealed with the other fields (ADR-23): in the block, never in the row.
    const opened = await createPiiCipher({
      encryptionKey: DEVELOPMENT_PII_ENCRYPTION_KEY,
    }).open<{ idNumber: string }>(userId, { dek, data });
    expect(opened.idNumber).toMatch(/^\d{12}$/);
    expect((data as Buffer).includes(Buffer.from(opened.idNumber, 'utf8'))).toBe(false);
    expect(JSON.stringify(user.body)).not.toContain(opened.idNumber);
    const [row] = await q(
      'SELECT row_to_json(c)::text AS json, pii_dek, pii_data FROM customers c WHERE id=$1',
      [user.id],
    );
    for (const value of [CLEAR.dateOfBirth, 'Phố Thử', '987654321']) {
      expect(row.json).not.toContain(value);
      expect((row.pii_data as Buffer).includes(Buffer.from(value, 'utf8'))).toBe(false);
    }
    expect((row.pii_dek as Buffer).length).toBeGreaterThan(32);
    expect((await me(user.token).expect(200)).body).toMatchObject(CLEAR);
  });

  it('refuses a value copied from another customer or tampered with, showing no data', async () => {
    const victim = await signUp();
    const thief = await signUp();
    await q(
      `UPDATE customers AS t SET pii_dek = v.pii_dek, pii_data = v.pii_data
       FROM customers AS v WHERE t.id = $1 AND v.id = $2`,
      [thief.id, victim.id],
    );
    const swapped = await me(thief.token).expect(500);
    expect(JSON.stringify(swapped.body)).not.toMatch(/1991|Phố Thử|987654321/);

    await q(
      'UPDATE customers SET pii_data = set_byte(pii_data, 30, get_byte(pii_data, 30) # 1) WHERE id = $1',
      [victim.id],
    );
    const tampered = await me(victim.token).expect(500);
    expect(JSON.stringify(tampered.body)).not.toMatch(/1991|Phố Thử|987654321/);
  });

  it('gives dbs_readonly no access to the sealed columns and dbs_api no way to rewrite them', async () => {
    for (const [role, sql] of [
      ['dbs_readonly', 'SELECT pii_data FROM customers'],
      ['dbs_readonly', 'SELECT pii_dek FROM customers'],
      ['dbs_worker', 'SELECT pii_data FROM customers'],
      ['dbs_api', 'UPDATE customers SET pii_data = pii_data'],
    ]) {
      await q(`SET ROLE ${role}`);
      try {
        await expect(q(sql)).rejects.toThrow(/permission denied/);
      } finally {
        await q('RESET ROLE');
      }
    }
  });
});

describe('migration 1795000043000: existing rows are sealed and can be brought back', () => {
  let db: TempDatabase;
  const q = (sql: string, args: unknown[] = []) => db.runner.query(sql, args);
  const userId = '7b0d2a52-9f1c-4a64-8c3e-2f6d5b8a1e90';
  const legacyId = '0a9d6c11-3b7e-4f52-9a1d-6e8c4b2f7d35';

  beforeAll(async () => {
    db = await createTempDatabase();
    await migrateThrough(db.url, BEFORE);
    for (const [id, sub] of [
      [userId, 'sub-pii'],
      [legacyId, 'sub-legacy'],
    ]) {
      await q('INSERT INTO users (id, cognito_sub) VALUES ($1, $2)', [id, sub]);
    }
    await q(
      `INSERT INTO customers (user_id, full_name, date_of_birth, gender, permanent_address,
         id_issued_on, id_number_hmac, id_number_last4, phone_number, verified_at)
       VALUES ($1, 'Đã Xác Minh', $2, 'MALE', $3, '2021-01-01', decode(repeat('ab', 32), 'hex'),
         '1234', $4, now())`,
      [userId, CLEAR.dateOfBirth, CLEAR.permanentAddress, CLEAR.phoneNumber],
    );
    // A profile from before sign-up by ID card: a name only, nothing to seal.
    await q('INSERT INTO customers (user_id, full_name) VALUES ($1, $2)', [legacyId, 'Cũ']);
  });
  afterAll(async () => {
    await db?.drop();
  });

  const columns = async (): Promise<string[]> => {
    const rows: { name: string }[] = await q(
      `SELECT column_name AS name FROM information_schema.columns WHERE table_name = 'customers'`,
    );
    return rows.map(r => r.name);
  };

  it('refuses on a deployed environment with no key, changing nothing', async () => {
    const before = { env: process.env.NODE_ENV, key: process.env.PII_ENCRYPTION_KEY };
    process.env.NODE_ENV = 'production';
    delete process.env.PII_ENCRYPTION_KEY;
    try {
      await expect(migrateThrough(db.url, ENCRYPT)).rejects.toThrow(/PII_ENCRYPTION_KEY/);
    } finally {
      process.env.NODE_ENV = before.env;
      if (before.key !== undefined) process.env.PII_ENCRYPTION_KEY = before.key;
    }
    expect(await columns()).toEqual(expect.arrayContaining(['date_of_birth', 'phone_number']));
    expect(await columns()).not.toContain('pii_data');
  });

  it('seals the rows on the way up and restores the clear values on the way down', async () => {
    await migrateThrough(db.url, ENCRYPT);
    expect(await columns()).not.toEqual(expect.arrayContaining(['date_of_birth']));
    const [row] = await q(
      'SELECT pii_dek AS dek, pii_data AS data FROM customers WHERE user_id=$1',
      [userId],
    );
    const cipher = createPiiCipher({
      encryptionKey: process.env.PII_ENCRYPTION_KEY || DEVELOPMENT_PII_ENCRYPTION_KEY,
    });
    await expect(cipher.open(userId, row)).resolves.toEqual(CLEAR);
    expect(await q('SELECT pii_dek, pii_data FROM customers WHERE user_id=$1', [legacyId])).toEqual(
      [{ pii_dek: null, pii_data: null }],
    );

    await migrate(db.url, 'undoLast');
    expect(
      await q(
        `SELECT to_char(date_of_birth, 'YYYY-MM-DD') AS "dateOfBirth",
           permanent_address AS "permanentAddress", phone_number AS "phoneNumber"
         FROM customers WHERE user_id=$1`,
        [userId],
      ),
    ).toEqual([CLEAR]);
    expect(await columns()).not.toContain('pii_data');
  });
});
