import { BadRequestException } from '@nestjs/common';
import {
  OperatorDeferredCreditBodyDto,
  parseDeferredCreditBody,
} from './operator-deferred-credit.service';

describe('parseDeferredCreditBody (ADR-17, end of the donation drive)', () => {
  it('TC-FUND-10 enable: absent keeps, null clears, an ISO time with a zone sets', () => {
    expect(parseDeferredCreditBody({ reason: 'x' }, true)).toEqual({
      reason: 'x',
      opensAt: undefined,
      availableAt: undefined,
    });
    expect(
      parseDeferredCreditBody({ reason: 'x', opensAt: null, availableAt: null }, true),
    ).toEqual({
      reason: 'x',
      opensAt: null,
      availableAt: null,
    });
    expect(
      parseDeferredCreditBody({ reason: 'x', availableAt: '2026-12-31T23:59:00+07:00' }, true)
        .availableAt,
    ).toEqual(new Date('2026-12-31T16:59:00.000Z'));
  });

  it('TC-FUND-13 a DTO instance from the validation pipe, without availableAt, keeps the end', () => {
    const body = Object.assign(new OperatorDeferredCreditBodyDto(), { reason: 'x' });
    expect(parseDeferredCreditBody(body, true)).toEqual({ reason: 'x', availableAt: undefined });
    expect(parseDeferredCreditBody(body, false)).toEqual({ reason: 'x', availableAt: undefined });
  });

  it('TC-FUND-11 refuses a time without a zone, a non-date and a number', () => {
    for (const availableAt of ['2026-12-31T23:59:00', '2026-12-31', 'soon', 1_800_000_000_000]) {
      expect(() => parseDeferredCreditBody({ reason: 'x', availableAt }, true)).toThrow(
        BadRequestException,
      );
      expect(() => parseDeferredCreditBody({ reason: 'x', opensAt: availableAt }, true)).toThrow(
        BadRequestException,
      );
    }
  });

  it('TC-FUND-12 disable takes no drive times, and the reason rules are unchanged', () => {
    expect(() =>
      parseDeferredCreditBody({ reason: 'x', availableAt: '2026-12-31T23:59:00Z' }, false),
    ).toThrow(BadRequestException);
    expect(() => parseDeferredCreditBody({ reason: 'x', opensAt: null }, false)).toThrow(
      BadRequestException,
    );
    expect(() => parseDeferredCreditBody({ availableAt: null }, true)).toThrow(BadRequestException);
    expect(() => parseDeferredCreditBody({ reason: 'x', other: 1 }, true)).toThrow(
      BadRequestException,
    );
  });
});
