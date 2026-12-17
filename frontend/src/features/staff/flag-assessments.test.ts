import { describe, expect, it } from 'vitest';
import type { Schemas } from '../../api/client';
import { assessmentsOf } from './FraudFlagDetailPage';

type Detail = Schemas['FraudDetailDto'];
type Mark = Detail['marks'][number];

const done = (hours: 0 | 24 | 168, score: number): Mark => ({
  hours,
  state: 'DONE',
  score,
  level: score >= 80 ? 'HIGH' : score >= 50 ? 'MEDIUM' : 'LOW',
  scoredAt: '2026-12-04T10:00:00.000000Z',
});
const waiting = (hours: 24 | 168, state: Mark['state'] = 'PENDING'): Mark => ({
  hours,
  state,
  score: null,
  level: null,
  scoredAt: null,
});

/** A flag of the one score (rule set 7): 78 at t=0, 83 at one day, the 7-day mark still to come. */
const oneScore: Detail = {
  transferId: '7f0c1b9e-0000-4000-8000-000000000001',
  fromAccountId: 'a',
  toAccountId: 'b',
  fromAccountNumber: '100000000010',
  fromOwnerName: 'Hồ Bích Ngọc',
  toAccountNumber: '100000000011',
  toOwnerName: 'Ngô Trung Kiên',
  fromIdNumberLast4: '2345',
  toIdNumberLast4: null,
  amount: '9000000',
  score: 78,
  riskLevel: 'MEDIUM',
  reviewStatus: 'OPEN',
  closedByAction: null,
  ruleSetVersion: 7,
  source: 'MODEL',
  createdAt: '2026-12-04T10:00:00.000000Z',
  decidedAt: '2026-12-04T10:00:00.000000Z',
  fromAccountStatus: 'ACTIVE',
  toAccountStatus: 'ACTIVE',
  sameOwner: false,
  topFeatures: [],
  marks: [done(0, 78), done(24, 83), waiting(168)],
  caseState: 'OPEN',
  relatedGraphAlerts: [],
  recentTransactions: [],
};

describe('assessmentsOf with the one score (rule set 7)', () => {
  it('lists t=0, 1 day and 7 days with the score and level of each mark', () => {
    expect(
      assessmentsOf(oneScore).map(({ stage, score, result }) => ({ stage, score, result })),
    ).toEqual([
      { stage: 't=0', score: '78 điểm', result: 'Trung bình' },
      { stage: '1 ngày', score: '83 điểm', result: 'Cao' },
      { stage: '7 ngày', score: '–', result: 'Chưa đến mốc' },
    ]);
  });

  it('says a closed dossier closed, and keeps what was scored before it closed', () => {
    const closed: Detail = {
      ...oneScore,
      reviewStatus: 'FALSE_POSITIVE',
      caseState: 'CLOSED_REVIEWED',
      marks: [done(0, 78), done(24, 83), waiting(168, 'CLOSED')],
    };
    const items = assessmentsOf(closed);
    expect(items.at(-1)).toMatchObject({ stage: '7 ngày', result: 'Hồ sơ đã đóng' });
    expect(items.find(item => item.stage === '1 ngày')).toMatchObject({ score: '83 điểm' });
  });

  it('says a mark that should have a score but has none is missing, not that the dossier closed', () => {
    const missing: Detail = {
      ...oneScore,
      marks: [{ ...waiting(24, 'MISSING'), hours: 0 }, ...oneScore.marks.slice(1)],
    };
    expect(assessmentsOf(missing)[0]).toMatchObject({ stage: 't=0', result: 'Chưa có điểm' });
  });

  it('shows a mark that has no time yet as a dash, never as an invalid date', () => {
    for (const item of assessmentsOf(oneScore))
      expect(item.at === '' || item.at.length > 8).toBe(true);
  });

  it('never writes a score as a percentage', () => {
    for (const item of assessmentsOf(oneScore)) expect(item.score).not.toContain('%');
  });
});

describe('assessmentsOf with a flag of an older rule set', () => {
  it('has no marks: the one row is the score the flag was opened with', () => {
    const old: Detail = {
      ...oneScore,
      ruleSetVersion: 2,
      source: 'RULES',
      score: 65,
      riskLevel: 'MEDIUM',
      marks: [],
    };
    expect(assessmentsOf(old)).toMatchObject([
      { key: 'mark-0', stage: 't=0', score: '65 điểm', result: 'Trung bình' },
    ]);
  });
});
