import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AUDIT_ACTION_LABEL, actionLabel, actorLabel, toFilters } from './audit';

const FORM = {
  correlation: '',
  account: '',
  actor: '',
  action: '',
  outcome: '',
  from: '',
  to: '',
} as const;

describe('audit labels and filters', () => {
  it('has a label for every action the backend writes, and no other', () => {
    const source = readFileSync(
      new URL('../../../backend/src/modules/audit/audit.registry.ts', import.meta.url),
      'utf8',
    );
    const list = /AUDIT_ACTIONS = \[([\s\S]*?)\] as const/.exec(source)?.[1] ?? '';
    const actions = [...list.matchAll(/^\s*'([a-z_.]+)',/gm)].map(match => match[1]);
    expect(actions.length).toBeGreaterThan(20);
    expect(Object.keys(AUDIT_ACTION_LABEL).sort()).toEqual(actions.sort());
  });

  it('names every action differently, so the list has no twins', () => {
    const labels = Object.values(AUDIT_ACTION_LABEL);
    expect(new Set(labels).size).toBe(labels.length);
  });

  it('keeps the code of an action it does not know', () => {
    expect(actionLabel('transfer')).toBe('Chuyển tiền');
    expect(actionLabel('old.action')).toBe('old.action');
  });

  it('names the actor by role and short code, and the system without one', () => {
    const id = '3c1f3a9e-2d4b-4a57-8e0f-6b7d9c1a2e44';
    expect(actorLabel('operator', id)).toBe('Nhân viên · 3c1f3a9e');
    expect(actorLabel('operator,auditor', id)).toBe('Nhân viên, Kiểm toán viên · 3c1f3a9e');
    expect(actorLabel('worker', null)).toBe('Hệ thống');
  });

  it('sends only what is filled in, with Vietnam time as UTC', () => {
    expect(toFilters(FORM)).toEqual({});
    expect(
      toFilters({
        ...FORM,
        correlation: ' 2722de31-246c-4814-88aa-e94cbda72de6 ',
        account: '1000 0000 0002',
        action: 'account.lock',
        outcome: 'DENIED',
        from: '2026-12-04T19:00',
      }),
    ).toEqual({
      correlationId: '2722de31-246c-4814-88aa-e94cbda72de6',
      accountNumber: '100000000002',
      action: 'account.lock',
      outcome: 'DENIED',
      from: '2026-12-04T12:00:00.000Z',
    });
  });
});
