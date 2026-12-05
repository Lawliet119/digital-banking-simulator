import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import type { TransactionService } from '@database/transaction.service';
import type { AccountHolderReader } from '@modules/accounts';
import type { AuditService } from '@modules/audit';
import {
  GraphAlertsHttpService,
  classifyGraphNodes,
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

  it('classifies graph node roles cleanly for cycle, smurf gather, and pass-through', () => {
    const cycle = classifyGraphNodes(
      'LAYERING_CYCLE',
      ['a', 'b', 'c'],
      [
        { fromAccountId: 'a', toAccountId: 'b' },
        { fromAccountId: 'b', toAccountId: 'c' },
        { fromAccountId: 'c', toAccountId: 'a' },
      ],
    );
    expect(cycle.map(n => [n.accountId, n.role])).toEqual([
      ['a', 'CYCLE_MEMBER'],
      ['b', 'CYCLE_MEMBER'],
      ['c', 'CYCLE_MEMBER'],
    ]);

    const smurf = classifyGraphNodes(
      'SMURF_GATHER',
      ['m1', 'd', 's', 'm2'],
      [
        { fromAccountId: 's', toAccountId: 'm1' },
        { fromAccountId: 's', toAccountId: 'm2' },
        { fromAccountId: 'm1', toAccountId: 'd' },
        { fromAccountId: 'm2', toAccountId: 'd' },
      ],
    );
    expect(smurf.map(n => [n.accountId, n.role])).toEqual([
      ['s', 'SOURCE'],
      ['m1', 'INTERMEDIARY'],
      ['m2', 'INTERMEDIARY'],
      ['d', 'DESTINATION'],
    ]);

    const pt = classifyGraphNodes(
      'PASS_THROUGH',
      ['s', 'm', 'd'],
      [
        { fromAccountId: 's', toAccountId: 'm' },
        { fromAccountId: 'm', toAccountId: 'd' },
      ],
    );
    expect(pt.map(n => [n.accountId, n.role])).toEqual([
      ['s', 'SOURCE'],
      ['m', 'INTERMEDIARY'],
      ['d', 'DESTINATION'],
    ]);
  });

  it('review throws 404 when alert is missing, 409 when already reviewed, and audits on success', async () => {
    const query = jest.fn();
    const tx = {
      run: <T>(fn: (m: EntityManager) => Promise<T>) => fn({ query } as unknown as EntityManager),
    } as unknown as TransactionService;
    const audit = { record: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;
    const holders = {
      holdersOf: jest.fn().mockResolvedValue(new Map()),
    } as unknown as AccountHolderReader;
    const svc = new GraphAlertsHttpService(tx, audit, holders);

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

  it('detail returns visualizable subgraph nodes, edges, linked flags, and records audit', async () => {
    const query = jest.fn();
    const tx = {
      run: <T>(fn: (m: EntityManager) => Promise<T>) => fn({ query } as unknown as EntityManager),
    } as unknown as TransactionService;
    const audit = { record: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;
    const holders = {
      holdersOf: jest.fn().mockResolvedValue(
        new Map([
          ['acc-a', { accountNumber: '100000000002', ownerName: 'Nguyễn Văn An' }],
          ['acc-b', { accountNumber: '100000000003', ownerName: 'Trần Thị Bình' }],
          ['acc-c', { accountNumber: '100000000004', ownerName: 'Lê Hoàng Cường' }],
        ]),
      ),
    } as unknown as AccountHolderReader;
    (holders as unknown as { lockStateOf: jest.Mock }).lockStateOf = jest.fn().mockResolvedValue(
      new Map([
        ['acc-a', { status: 'ACTIVE', customerId: 'c-1' }],
        ['acc-b', { status: 'LOCKED', customerId: 'c-2' }],
        ['acc-c', { status: 'ACTIVE', customerId: null }],
      ]),
    );
    const svc = new GraphAlertsHttpService(tx, audit, holders);

    query
      .mockResolvedValueOnce([
        {
          id: '1',
          pattern: 'LAYERING_CYCLE',
          accounts: ['acc-a', 'acc-b', 'acc-c'],
          transfer_ids: ['tx-1', 'tx-2', 'tx-3'],
          detected_at: '2026-12-03T07:00:00.000Z',
          effective_status: 'OPEN',
          reviewed_by: null,
          review_note: null,
          reviewed_at: null,
        },
      ])
      .mockResolvedValueOnce([
        {
          transfer_id: 'tx-1',
          from_account_id: 'acc-a',
          to_account_id: 'acc-b',
          amount: '16000000',
          occurred_at: '2026-12-03T06:50:00.000Z',
          fraud_score: 75,
          risk_level: 'HIGH',
        },
        {
          transfer_id: 'tx-2',
          from_account_id: 'acc-b',
          to_account_id: 'acc-c',
          amount: '15800000',
          occurred_at: '2026-12-03T06:55:00.000Z',
          fraud_score: null,
          risk_level: null,
        },
        {
          transfer_id: 'tx-3',
          from_account_id: 'acc-c',
          to_account_id: 'acc-a',
          amount: '15600000',
          occurred_at: '2026-12-03T06:59:00.000Z',
          fraud_score: null,
          risk_level: null,
        },
      ])
      .mockResolvedValueOnce([
        {
          transfer_id: 'tx-1',
          from_account_id: 'acc-a',
          to_account_id: 'acc-b',
          amount: '16000000',
          score: 75,
          risk_level: 'HIGH',
          review_status: 'OPEN',
          source: 'DELAYED_ML_V2',
          created_at: '2026-12-03T06:50:05.000Z',
        },
      ])
      .mockResolvedValueOnce([
        {
          transfer_id: 'tx-1',
          mark_hours: 24,
          model_id: 'lgbm-v5-20261205-s20261206',
          probability: 0.97,
          threshold: 0.0031,
          score: 83,
          would_flag: true,
          flag_outcome: 'OPENED',
          top_features: [],
          scored_at: '2026-12-04T06:50:05.000Z',
        },
      ]);

    const detail = await svc.detail('1', 'u1', 'corr-1');
    // A graph alert carries no score of its own: the one score of the model is the only score (ADR-21).
    expect(detail.alert).not.toHaveProperty('score');
    expect(detail.delayedScores[0]).toMatchObject({ markHours: 24, score: 83 });
    expect(detail.nodes).toHaveLength(3);
    expect(detail.nodes[0]).toMatchObject({
      accountId: 'acc-a',
      accountNumber: '100000000002',
      ownerName: 'Nguyễn Văn An',
      role: 'CYCLE_MEMBER',
      hasOpenFlag: true,
    });
    // The status the ring lock needs; an account with no customer (SYSTEM) cannot be locked: null.
    expect(detail.nodes.map(n => [n.accountId, n.status])).toEqual([
      ['acc-a', 'ACTIVE'],
      ['acc-b', 'LOCKED'],
      ['acc-c', null],
    ]);
    expect(detail.edges.map(e => e.stepIndex)).toEqual([1, 2, 3]);
    expect(detail.edges[0].hasFraudFlag).toBe(true);
    expect(detail.linkedFlags).toHaveLength(1);
    // A linked flag carries what opened it (source, rule score, level), never the t = 0 model's score:
    // that model only advises, and its output is not on the same scale as the 24-hour model (ADR-19).
    expect(detail.linkedFlags[0]).toMatchObject({ source: 'DELAYED_ML_V2', score: 75 });
    expect(detail.linkedFlags[0]).not.toHaveProperty('mlProbability');
    expect(detail.linkedFlags[0]).not.toHaveProperty('mlThreshold');
    expect(query).toHaveBeenNthCalledWith(
      3,
      expect.not.stringContaining('risk_decisions'),
      expect.anything(),
    );
    expect(audit.record).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'graph_alert.view',
        target: { type: 'graph_alert', id: '1' },
      }),
    );
    expect(query).toHaveBeenNthCalledWith(2, expect.stringContaining('LIMIT 40'), [
      ['tx-1', 'tx-2', 'tx-3'],
      ['acc-a', 'acc-b', 'acc-c'],
      '2026-12-03T07:00:00.000Z',
    ]);
  });
});
