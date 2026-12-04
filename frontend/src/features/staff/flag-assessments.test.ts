import { describe, expect, it } from 'vitest';
import type { Schemas } from '../../api/client';
import { assessmentsOf } from './FraudFlagDetailPage';

type Detail = Schemas['FraudDetailDto'];

/** The flag of the demo's first mule transfer: rules gave 0, the 24-hour model opened the flag. */
const delayedFlag: Detail = {
  transferId: '7f0c1b9e-0000-4000-8000-000000000001',
  fromAccountId: 'a',
  toAccountId: 'b',
  fromAccountNumber: '100000000010',
  fromOwnerName: 'Hồ Bích Ngọc',
  toAccountNumber: '100000000011',
  toOwnerName: 'Ngô Trung Kiên',
  amount: '9000000',
  score: 0,
  riskLevel: 'MEDIUM',
  reviewStatus: 'OPEN',
  ruleSetVersion: 5,
  source: 'DELAYED_ML_V2',
  createdAt: '2026-12-04T10:03:00.000000Z',
  decidedAt: '2026-12-04T10:00:00.000000Z',
  hits: [],
  ml: {
    modelId: 'lgbm-v1-20261202',
    probability: 0.2533,
    threshold: 0.005394810875904343,
    topFeatures: [],
  },
  delayedMl: {
    modelId: 'lgbm-v2-20261203',
    probability: 0.2057,
    threshold: 0.10508542398757115,
    wouldFlag: true,
    flagOutcome: 'OPENED',
    topFeatures: [],
    scoredAt: '2026-12-04T10:03:00.000000Z',
  },
  relatedGraphAlerts: [],
  recentTransactions: [],
};

describe('assessmentsOf', () => {
  it('lists each assessment with its own model, threshold and role, oldest first', () => {
    expect(
      assessmentsOf(delayedFlag).map(({ stage, name, deciding, score, result }) => ({
        stage,
        name,
        deciding,
        score,
        result,
      })),
    ).toEqual([
      {
        stage: 't=0',
        name: 'Sáu luật · bộ luật v5',
        deciding: true,
        score: '0 điểm',
        result: 'Không mở cờ',
      },
      {
        stage: 't=0',
        name: 'Model lgbm-v1-20261202',
        deciding: false,
        score: '0,253 / 0,0054',
        result: 'Vượt ngưỡng',
      },
      {
        stage: 't+24h',
        name: 'Model lgbm-v2-20261203',
        deciding: true,
        score: '0,206 / 0,105',
        result: 'Mở cờ mới',
      },
    ]);
  });

  it('never writes a score as a percentage', () => {
    for (const item of assessmentsOf(delayedFlag)) expect(item.score).not.toContain('%');
  });

  it('marks a rules flag as opened by the rules, and a shadow 24-hour run as advisory', () => {
    const rulesFlag: Detail = {
      ...delayedFlag,
      score: 110,
      riskLevel: 'HIGH',
      source: 'RULES',
      ml: null,
      delayedMl: delayedFlag.delayedMl && { ...delayedFlag.delayedMl, flagOutcome: 'SHADOW' },
    };
    const items = assessmentsOf(rulesFlag);
    expect(items.map(item => item.key)).toEqual(['rules', 'delayed']);
    expect(items[0]).toMatchObject({ score: '110 điểm', result: 'Mở cờ', deciding: true });
    expect(items[1]).toMatchObject({ deciding: false, result: 'Chỉ ghi nhận' });
  });
});
