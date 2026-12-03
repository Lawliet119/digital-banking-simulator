import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import type { TransactionService } from '@database/transaction.service';
import type { AuditService } from '@modules/audit';
import {
  GraphAlertsHttpService,
  parseGraphAlertId,
  parseGraphAlertsQuery,
} from './graph-alerts-http.service';

describe('graph layer G4: GraphAlertsHttpService (unit)', () => {
  it('validates query filters and alertId strictly', () => {
    expect(parseGraphAlertsQuery({})).toEqual({ status: undefined, pattern: undefined, limit: 20 });
    expect(
      parseGraphAlertsQuery({ status: 'OPEN', pattern: 'LAYERING_CYCLE', limit: '50' }),
    ).toEqual({ status: 'OPEN', pattern: 'LAYERING_CYCLE', limit: 50 });
    expect(() => parseGraphAlertsQuery({ status: 'INVALID' })).toThrow(BadRequestException);
    expect(() => parseGraphAlertsQuery({ pattern: 'HN_FAMILY_LOOP' })).toThrow(BadRequestException);
    expect(() => parseGraphAlertsQuery({ limit: '101' })).toThrow(BadRequestException);

    expect(parseGraphAlertId('42')).toBe('42');
    expect(() => parseGraphAlertId('0')).toThrow(BadRequestException);
    expect(() => parseGraphAlertId('abc')).toThrow(BadRequestException);
  });

  it('review throws 404 when alert is missing, 409 when already reviewed, and audits on success', async () => {
    const query = jest.fn();
    const tx = {
      run: <T>(fn: (m: EntityManager) => Promise<T>) => fn({ query } as unknown as EntityManager),
    } as unknown as TransactionService;
    const audit = { record: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;
    const svc = new GraphAlertsHttpService(tx, audit);

    query.mockResolvedValueOnce([]);
    await expect(svc.review('99', { status: 'REVIEWED' }, 'u1', 'c1')).rejects.toThrow(
      NotFoundException,
    );

    query.mockResolvedValueOnce([{ id: '1' }]).mockResolvedValueOnce([]);
    await expect(svc.review('1', { status: 'DISMISSED' }, 'u1', 'c1')).rejects.toThrow(
      ConflictException,
    );

    const reviewedAt = new Date('2026-12-03T07:05:00.000Z');
    query.mockResolvedValueOnce([{ id: '1' }]).mockResolvedValueOnce([{ reviewed_at: reviewedAt }]);
    const res = await svc.review('1', { status: 'REVIEWED', note: 'OK' }, 'u1', 'c1');
    expect(res).toEqual({
      alertId: '1',
      status: 'REVIEWED',
      reviewedAt: '2026-12-03T07:05:00.000Z',
    });
    expect(audit.record).toHaveBeenCalledTimes(1);
  });
});
