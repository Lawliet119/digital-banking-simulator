import type { StartField } from './graph.types';
import { validateStartInput } from './input-validator';

const LIMITS = { depositApprovalThreshold: '100000000' };
const checkerId = '11111111-1111-4111-8111-111111111111';
const starterId = '22222222-2222-4222-8222-222222222222';

const FIELDS: StartField[] = [
  { key: 'accountNumber', label: 'Số tài khoản', type: 'account_number', required: true },
  { key: 'amount', label: 'Số tiền', type: 'money', required: true },
  {
    key: 'approver',
    label: 'Người duyệt',
    type: 'staff',
    required: false,
    requiredIf: { field: 'amount', op: '>', value: '{{limits.depositApprovalThreshold}}' },
    staffFilter: { role: 'operator', kind: 'checker' },
  },
  { key: 'note', label: 'Ghi chú', type: 'text', required: false },
];
const staffLookup = (allowed: string[]) => (id: string) => Promise.resolve(allowed.includes(id));
const run = (raw: unknown, allowed = [checkerId], fields = FIELDS) =>
  validateStartInput(fields, raw, { staffLookup: staffLookup(allowed), starterId, limits: LIMITS });
const base = { accountNumber: '0123 4567 8901', amount: '250000000', approver: checkerId };

describe('validateStartInput: cash count', () => {
  const cash: StartField[] = [
    { key: 'amount', label: 'Số tiền', type: 'money', required: true },
    { key: 'cashCount', label: 'Bảng kê', type: 'cash_count', required: true, matches: 'amount' },
  ];
  const count = (amount: string, cashCount: string) => run({ amount, cashCount }, [], cash);

  it('keeps the canonical string when the notes add up to the amount', async () => {
    expect(await count('5200000', '100000:2,500000:10')).toEqual({
      ok: true,
      input: { amount: '5200000', cashCount: '500000:10,100000:2' },
    });
  });

  it.each([
    ['5201000', '500000:10,100000:2', 'CASH_COUNT_MISMATCH'],
    ['5199000', '500000:10,100000:2', 'CASH_COUNT_MISMATCH'],
    ['1500', '1000:1', 'CASH_COUNT_MISMATCH'],
    ['5200000', '500000:10,100000:0', 'INVALID_CASH_COUNT'],
    ['5200000', 'nonsense', 'INVALID_CASH_COUNT'],
  ])('refuses amount %s counted as %s', async (amount, cashCount, code) => {
    expect(await count(amount, cashCount)).toEqual({
      ok: false,
      issues: [{ field: 'cashCount', code }],
    });
  });

  it('asks for the count, and says nothing about the total of an amount that is wrong', async () => {
    expect(await run({ amount: '5000' }, [], cash)).toEqual({
      ok: false,
      issues: [{ field: 'cashCount', code: 'REQUIRED' }],
    });
    expect(await count('0', '1000:1')).toEqual({
      ok: false,
      issues: [{ field: 'amount', code: 'INVALID_MONEY' }],
    });
  });

  it('compares after every field is read, whatever the order of the form', async () => {
    const reversed = [cash[1], cash[0]];
    expect(await run({ amount: '1000', cashCount: '2000:1' }, [], reversed)).toMatchObject({
      issues: [{ field: 'cashCount', code: 'CASH_COUNT_MISMATCH' }],
    });
  });
});

describe('validateStartInput', () => {
  it('TC-WF-30 normalises a valid input', async () => {
    const result = await run({ ...base, note: '  Hồ sơ HS-2291 ' });
    expect(result).toEqual({
      ok: true,
      input: {
        accountNumber: '012345678901',
        amount: '250000000',
        approver: checkerId,
        note: 'Hồ sơ HS-2291',
      },
    });
  });

  it.each(['0100000000', '1.000', '1e8', '-5', '0', '', ' ', '1 000', '1234567890123456789'])(
    'TC-WF-31 refuses the amount %j',
    async amount => {
      const result = await run({ ...base, amount });
      expect(result).toMatchObject({ ok: false });
      if (!result.ok)
        expect(result.issues).toContainEqual({ field: 'amount', code: 'INVALID_MONEY' });
    },
  );

  it('TC-WF-32 refuses a field nobody declared, however it is spelled', async () => {
    for (const extra of [
      { extra: '1' },
      JSON.parse('{"__proto__":{"x":1}}'),
      { constructor: 'x' },
    ]) {
      const result = await run({ ...base, ...extra });
      expect(result).toMatchObject({ ok: false });
      if (!result.ok) expect(result.issues.map(i => i.code)).toContain('UNKNOWN_FIELD');
    }
  });

  it('TC-WF-33 refuses an input that is not a plain object', async () => {
    for (const raw of [null, 'x', 5, [], [base]]) {
      expect(await run(raw)).toMatchObject({ ok: false });
    }
  });

  it('TC-WF-34 refuses text that is too long or has control characters', async () => {
    expect(await run({ ...base, note: 'x'.repeat(201) })).toMatchObject({ ok: false });
    expect(await run({ ...base, note: 'a\u0000b' })).toMatchObject({ ok: false });
    expect(await run({ ...base, note: 'x'.repeat(200) })).toMatchObject({ ok: true });
  });

  it('TC-WF-35 lowercases and trims an email, and refuses one without an at sign', async () => {
    const fields: StartField[] = [{ key: 'email', label: 'Email', type: 'email', required: true }];
    expect(await run({ email: '  Quang.LE@DBS.local ' }, [], fields)).toEqual({
      ok: true,
      input: { email: 'quang.le@dbs.local' },
    });
    expect(await run({ email: 'quang.le' }, [], fields)).toMatchObject({ ok: false });
    expect(await run({ email: `${'a'.repeat(250)}@b.vn` }, [], fields)).toMatchObject({
      ok: false,
    });
  });

  it('TC-WF-36 makes the approver required only above the threshold', async () => {
    const at = await run({ accountNumber: base.accountNumber, amount: '100000000' });
    expect(at).toMatchObject({ ok: true });
    const above = await run({ accountNumber: base.accountNumber, amount: '100000001' });
    expect(above).toMatchObject({ ok: false });
    if (!above.ok) expect(above.issues).toContainEqual({ field: 'approver', code: 'REQUIRED' });
  });

  it('TC-WF-37 refuses an approver the directory does not allow, and the starter', async () => {
    const notAllowed = await run(base, []);
    if (!notAllowed.ok)
      expect(notAllowed.issues).toContainEqual({ field: 'approver', code: 'STAFF_NOT_ALLOWED' });
    else throw new Error('should refuse');
    const self = await run({ ...base, approver: starterId }, [starterId]);
    if (!self.ok) expect(self.issues).toContainEqual({ field: 'approver', code: 'SELF_ASSIGN' });
    else throw new Error('should refuse');
    expect(await run({ ...base, approver: 'not-a-uuid' })).toMatchObject({ ok: false });
  });

  it('TC-WF-38 refuses an account number that is not 12 digits', async () => {
    for (const accountNumber of ['12345', '0123 4567 890A', '0123456789012']) {
      expect(await run({ ...base, accountNumber })).toMatchObject({ ok: false });
    }
  });

  it('TC-WF-39 refuses a select value outside its options and shows kind only for operators', async () => {
    const fields: StartField[] = [
      {
        key: 'role',
        label: 'Vai trò',
        type: 'select',
        required: true,
        options: ['operator', 'auditor', 'admin'],
      },
      {
        key: 'kind',
        label: 'Loại',
        type: 'select',
        required: false,
        options: ['maker', 'checker'],
        requiredIf: { field: 'role', op: '==', value: 'operator' },
      },
    ];
    expect(await run({ role: 'customer' }, [], fields)).toMatchObject({ ok: false });
    expect(await run({ role: 'operator' }, [], fields)).toMatchObject({ ok: false });
    expect(await run({ role: 'operator', kind: 'maker' }, [], fields)).toEqual({
      ok: true,
      input: { role: 'operator', kind: 'maker' },
    });
    expect(await run({ role: 'admin' }, [], fields)).toEqual({
      ok: true,
      input: { role: 'admin' },
    });
  });
});
