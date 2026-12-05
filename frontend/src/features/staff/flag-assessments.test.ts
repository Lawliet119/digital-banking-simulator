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
  fromAccountStatus: 'ACTIVE',
  toAccountStatus: 'ACTIVE',
  sameOwner: false,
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
  marks: [],
  caseState: null,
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

type Mark = Detail['marks'][number];

const done = (hours: 0 | 24 | 168, over: Partial<Mark>): Mark => ({
  hours,
  role: hours === 0 ? 'ADVISORY' : 'FLAG',
  state: 'DONE',
  modelId: 'lgbm-v3-20261204',
  probability: 0.01,
  threshold: hours === 0 ? 0.0016464291365832246 : 0.014607583145735136,
  wouldFlag: false,
  flagOutcome: hours === 0 ? 'SHADOW' : 'NONE',
  topFeatures: [],
  scoredAt: '2026-12-04T10:00:00.000000Z',
  ...over,
});
const waiting = (hours: 24 | 168): Mark => ({
  hours,
  role: 'FLAG',
  state: 'PENDING',
  modelId: null,
  probability: null,
  threshold: null,
  wouldFlag: null,
  flagOutcome: null,
  topFeatures: [],
  scoredAt: null,
});

/** Rule set 6: the rules gave 0 at t=0, the model was above its advisory threshold, and flagged at 1 day. */
const threeMarks: Detail = {
  ...delayedFlag,
  ruleSetVersion: 6,
  source: 'DELAYED_ML_V3',
  ml: null,
  delayedMl: null,
  caseState: 'OPEN',
  marks: [
    done(0, { probability: 0.0021, wouldFlag: true }),
    done(24, { probability: 0.31, wouldFlag: true, flagOutcome: 'OPENED' }),
    waiting(168),
  ],
};

describe('assessmentsOf with the three-mark model (rule set 6)', () => {
  it('lists t=0 (advisory), 1 day and 7 days, each with its own threshold', () => {
    expect(
      assessmentsOf(threeMarks).map(({ stage, name, deciding, score, result }) => ({
        stage,
        name,
        deciding,
        score,
        result,
      })),
    ).toEqual([
      {
        stage: 't=0',
        name: 'Sáu luật · bộ luật v6',
        deciding: true,
        score: '0 điểm',
        result: 'Không mở cờ',
      },
      {
        stage: 't=0',
        name: 'Model lgbm-v3-20261204',
        deciding: false,
        score: '0,0021 / 0,0016',
        result: 'Vượt ngưỡng',
      },
      {
        stage: '1 ngày',
        name: 'Model lgbm-v3-20261204',
        deciding: true,
        score: '0,310 / 0,015',
        result: 'Mở cờ mới',
      },
      {
        stage: '7 ngày',
        name: 'Model theo mốc',
        deciding: true,
        score: '–',
        result: 'Chưa đến mốc',
      },
    ]);
  });

  it('says a closed dossier closed, and keeps what was scored before it closed', () => {
    const closed: Detail = {
      ...threeMarks,
      reviewStatus: 'FALSE_POSITIVE',
      marks: [
        done(0, {}),
        done(24, { flagOutcome: 'OPENED', wouldFlag: true, probability: 0.3 }),
        { ...waiting(168), state: 'CLOSED' },
      ],
    };
    const items = assessmentsOf(closed);
    expect(items.at(-1)).toMatchObject({ stage: '7 ngày', result: 'Hồ sơ đã đóng' });
    expect(items.find(item => item.stage === '1 ngày')).toMatchObject({ result: 'Mở cờ mới' });
  });

  it('says a missing t=0 score is missing, not that the dossier closed', () => {
    const missing: Detail = {
      ...threeMarks,
      marks: [
        { ...done(0, {}), state: 'MISSING', probability: null, threshold: null },
        ...threeMarks.marks.slice(1),
      ],
    };
    expect(assessmentsOf(missing)[1]).toMatchObject({ stage: 't=0', result: 'Chưa có điểm' });
  });

  it('shows a mark that has no time yet as a dash, never as an invalid date', () => {
    for (const item of assessmentsOf(threeMarks))
      expect(item.at === '' || item.at.length > 8).toBe(true);
  });

  it('never writes a score as a percentage', () => {
    for (const item of assessmentsOf(threeMarks)) expect(item.score).not.toContain('%');
  });
});
