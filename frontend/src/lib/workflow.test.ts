import { describe, expect, it } from 'vitest';
import type { Schemas } from '../api/client';
import {
  fieldDisplay,
  fileError,
  idNumberError,
  noteMissing,
  buildStartInput,
  instanceStatus,
  missingRequired,
  outcomeLabel,
  stripMoney,
  taskStatus,
  visibleFields,
} from './workflow';

type Field = Schemas['StartFieldDto'];

const DEPOSIT: Field[] = [
  { key: 'accountNumber', label: 'Số tài khoản', type: 'account_number', required: true },
  { key: 'amount', label: 'Số tiền (₫)', type: 'money', required: true },
  {
    key: 'approver',
    label: 'Người duyệt',
    type: 'staff',
    required: false,
    requiredIf: { field: 'amount', op: '>', value: '100000000' },
    staffFilter: { role: 'operator', kind: 'checker' },
  },
  { key: 'note', label: 'Ghi chú', type: 'text', required: false },
];

const STAFF: Field[] = [
  { key: 'email', label: 'Email', type: 'email', required: true },
  {
    key: 'role',
    label: 'Vai trò',
    type: 'select',
    required: true,
    options: ['operator', 'auditor', 'admin'],
  },
  {
    key: 'kind',
    label: 'Loại operator',
    type: 'select',
    required: false,
    requiredIf: { field: 'role', op: '==', value: 'operator' },
    options: ['maker', 'checker'],
  },
];

const keys = (fields: Field[]) => fields.map(field => field.key);

describe('stripMoney', () => {
  it('TC-WF-U01 drops dots and spaces so the server gets whole đồng', () => {
    expect(stripMoney('250.000.000')).toBe('250000000');
    expect(stripMoney(' 1 000 ')).toBe('1000');
    expect(stripMoney('abc')).toBe('abc');
  });
});

describe('visibleFields', () => {
  it('TC-WF-U02 hides the kind of an auditor and shows it for an operator', () => {
    expect(keys(visibleFields(STAFF, { role: 'auditor' }))).toEqual(['email', 'role']);
    expect(keys(visibleFields(STAFF, { role: 'operator' }))).toEqual(['email', 'role', 'kind']);
    expect(keys(visibleFields(STAFF, {}))).toEqual(['email', 'role']);
  });

  it('TC-WF-U03 shows the approver only above the threshold, compared as BigInt', () => {
    const at = (amount: string) => keys(visibleFields(DEPOSIT, { amount }));
    expect(at('100000000')).toEqual(['accountNumber', 'amount', 'note']);
    expect(at('100000001')).toEqual(['accountNumber', 'amount', 'approver', 'note']);
    expect(at('250.000.000')).toContain('approver');
    expect(at('9007199254740993000')).toContain('approver');
    expect(at('')).not.toContain('approver');
    expect(at('abc')).not.toContain('approver');
  });
});

describe('a rule per account', () => {
  const DAILY: Field[] = DEPOSIT.map(field =>
    field.key === 'approver'
      ? { ...field, requiredIf: { field: 'amount', op: '>', value: '100000000', perAccount: true } }
      : field,
  );
  const values = { accountNumber: '100000000044', amount: '84000000' };

  it('TC-WF-U20 compares with what the account has left today', () => {
    expect(keys(visibleFields(DAILY, values, '16000000'))).toContain('approver');
    expect(missingRequired(DAILY, values, '16000000')).toEqual(['approver']);
    expect(keys(visibleFields(DAILY, values, '84000000'))).not.toContain('approver');
  });

  it('TC-WF-U21 compares with the whole threshold until the account is known', () => {
    expect(keys(visibleFields(DAILY, values))).not.toContain('approver');
    expect(keys(visibleFields(DAILY, { amount: '100000001' }))).toContain('approver');
  });

  it('TC-WF-U22 leaves a rule that is not per account alone', () => {
    expect(keys(visibleFields(DEPOSIT, values, '0'))).not.toContain('approver');
  });

  it('TC-WF-U23 sends the approver the rule asked for', () => {
    const filled = { ...values, approver: 'c1' };
    expect(buildStartInput(DAILY, filled, '16000000').approver).toBe('c1');
    expect(buildStartInput(DAILY, filled, '90000000').approver).toBeUndefined();
  });
});

describe('buildStartInput', () => {
  it('TC-WF-U04 sends only visible, non-empty fields with money and account number cleaned', () => {
    const input = buildStartInput(DEPOSIT, {
      accountNumber: '1000 0000 0044',
      amount: '250.000.000',
      approver: 'checker-id',
      note: '  hồ sơ HS-2291 ',
    });
    expect(input).toEqual({
      accountNumber: '100000000044',
      amount: '250000000',
      approver: 'checker-id',
      note: 'hồ sơ HS-2291',
    });
  });

  it('TC-WF-U05 drops a hidden field even when it still holds an old value', () => {
    const input = buildStartInput(DEPOSIT, {
      accountNumber: '100000000044',
      amount: '5.000',
      approver: 'checker-id',
      note: '',
    });
    expect(input).toEqual({ accountNumber: '100000000044', amount: '5000' });
  });
});

describe('missingRequired', () => {
  it('TC-WF-U06 names the empty required fields, including the ones requiredIf makes required', () => {
    expect(missingRequired(DEPOSIT, { accountNumber: '', amount: '' })).toEqual([
      'accountNumber',
      'amount',
    ]);
    expect(
      missingRequired(DEPOSIT, { accountNumber: '100000000044', amount: '200.000.000' }),
    ).toEqual(['approver']);
    expect(missingRequired(DEPOSIT, { accountNumber: '100000000044', amount: '1.000' })).toEqual(
      [],
    );
  });
});

describe('labels', () => {
  it('TC-WF-U07 shows the run status in Vietnamese', () => {
    expect(instanceStatus('WAITING')).toEqual({ label: 'Đang chờ duyệt', tone: 'warn' });
    expect(instanceStatus('COMPLETED')).toEqual({ label: 'Hoàn tất', tone: 'ok' });
    expect(instanceStatus('REJECTED')).toEqual({ label: 'Từ chối', tone: 'bad' });
    expect(instanceStatus('FAILED')).toEqual({ label: 'Lỗi', tone: 'bad' });
  });

  it('TC-WF-U08 shows a task as waiting, approved or rejected', () => {
    expect(taskStatus({ status: 'OPEN', decision: null })).toEqual({
      label: 'Chờ duyệt',
      tone: 'warn',
    });
    expect(taskStatus({ status: 'DONE', decision: 'approved' })).toEqual({
      label: 'Đã duyệt',
      tone: 'ok',
    });
    expect(taskStatus({ status: 'DONE', decision: 'rejected' })).toEqual({
      label: 'Từ chối',
      tone: 'bad',
    });
  });

  it('TC-WF-U09 labels the outcome of a step and keeps an unknown one as it is', () => {
    expect(outcomeLabel('true')).toBe('Đúng');
    expect(outcomeLabel('false')).toBe('Sai');
    expect(outcomeLabel('next')).toBe('');
    expect(outcomeLabel('waiting')).toBe('Chờ người duyệt');
    expect(outcomeLabel('something-new')).toBe('something-new');
  });
});

describe('business fields', () => {
  it('TC-WF-U30 a citizen id is twelve digits, spaces aside', () => {
    expect(idNumberError('0792 0300 4567')).toBeUndefined();
    expect(idNumberError('')).toBeUndefined();
    expect(idNumberError('07920300456')).toBe('CCCD gồm 12 chữ số');
    expect(idNumberError('07920300456a')).toBe('CCCD gồm 12 chữ số');
  });

  it('TC-WF-U31 a citizen id is sent without the spaces it was typed with', () => {
    const fields = [{ key: 'id', label: 'CCCD', type: 'id_number', required: true }] as Parameters<
      typeof buildStartInput
    >[0];
    expect(buildStartInput(fields, { id: '0792 0300 4567' })).toEqual({ id: '079203004567' });
  });

  it('TC-WF-U32 approving waits for a note when the step asks for one; rejecting does not', () => {
    const task = { requireNote: false, requireApproveNote: true };
    expect(noteMissing(task, 'approved', '  ')).toBe(true);
    expect(noteMissing(task, 'approved', 'Đã đối chiếu')).toBe(false);
    expect(noteMissing(task, 'rejected', '')).toBe(false);
    expect(noteMissing({ requireNote: true, requireApproveNote: false }, 'rejected', '')).toBe(
      true,
    );
  });

  it('TC-WF-U33 a value of a list shows in words, money as money, the rest as it is', () => {
    expect(fieldDisplay({ type: 'select', value: 'police_request' })).toBe('Công an yêu cầu');
    expect(fieldDisplay({ type: 'select', value: 'savings' })).toBe('Tiền tiết kiệm');
    expect(fieldDisplay({ type: 'text', value: 'other' })).toBe('other');
    expect(fieldDisplay({ type: 'text', value: '' })).toBe('–');
  });
});

describe('file fields', () => {
  it('TC-WF-U34 a picked file is refused before upload when it is empty or over 5 MB', () => {
    expect(fileError({ size: 0 })).toBe('Tệp rỗng');
    expect(fileError({ size: 5 * 1024 * 1024 + 1 })).toBe('Tệp tối đa 5 MB');
    expect(fileError({ size: 5 * 1024 * 1024 })).toBeUndefined();
  });
});

describe('taskStatus of a step that fills fields', () => {
  it('TC-SF-40 speaks of work to do, not of an approval', () => {
    const step = { fillsFields: true };
    expect(taskStatus({ ...step, status: 'OPEN', decision: null })).toEqual({
      label: 'Chờ xử lý',
      tone: 'warn',
    });
    expect(taskStatus({ ...step, status: 'DONE', decision: 'approved' })).toEqual({
      label: 'Hoàn tất',
      tone: 'ok',
    });
    expect(taskStatus({ ...step, status: 'DONE', decision: 'rejected' })).toEqual({
      label: 'Từ chối',
      tone: 'bad',
    });
  });
});
