import {
  CYCLE_MAX_SPAN_MS,
  PASS_THROUGH_MAX_MS,
  SMURF_WINDOW_MS,
  deriveGraphAlertSignals,
  detectGraphAlertsFromEdges,
} from './graph-alerts';
import type { GraphEdge } from './graph-features';
import { T0, account, allSampleEdges } from './graph-sample';

const H = 60 * 60 * 1000;
const tx = (n: number): string => `30000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('graph layer G3: conservative graph alert rules (reference)', () => {
  it('TC-G3-U01 on the 176-edge sample graph: exactly 1 LAYERING_CYCLE (case 1), 1 SMURF_GATHER (case 3), 1 PASS_THROUGH (case 4), and 0 on HN_FAMILY_LOOP and noise (AC #3)', () => {
    const alerts = detectGraphAlertsFromEdges(allSampleEdges());
    expect(alerts.map(a => ({ pattern: a.pattern, score: a.score }))).toEqual([
      { pattern: 'LAYERING_CYCLE', score: 80 },
      { pattern: 'SMURF_GATHER', score: 70 },
      { pattern: 'PASS_THROUGH', score: 40 },
    ]);

    const [cycle, smurf, passThrough] = alerts;
    expect(new Set(cycle.accounts)).toEqual(new Set([account('A'), account('B'), account('C')]));
    expect(cycle.transferIds).toHaveLength(3);

    expect(new Set(smurf.accounts)).toEqual(
      new Set([
        account('S'),
        account('M1'),
        account('M2'),
        account('M3'),
        account('M4'),
        account('M5'),
        account('D'),
      ]),
    );
    expect(smurf.transferIds).toHaveLength(10);

    expect(passThrough.accounts).toEqual([account('U'), account('V'), account('W')]);
    expect(passThrough.transferIds).toHaveLength(2);

    // HN_FAMILY_LOOP (case 2: accounts P, Q) must NEVER appear in any alert.
    for (const alert of alerts) {
      expect(alert.accounts).not.toContain(account('P'));
      expect(alert.accounts).not.toContain(account('Q'));
    }
  });

  it('TC-G3-U02 LAYERING_CYCLE boundaries: 48h exact vs 48h+1ms, and 95% retention vs 94.99%', () => {
    const [a, b, c] = [account('C1'), account('C2'), account('C3')];
    const ok: GraphEdge[] = [
      { transferId: tx(1), from: a, to: b, amount: 1_000_000n, atMs: T0 },
      { transferId: tx(2), from: b, to: c, amount: 950_000n, atMs: T0 + 10 * H },
      { transferId: tx(3), from: c, to: a, amount: 902_500n, atMs: T0 + CYCLE_MAX_SPAN_MS },
    ];
    expect(detectGraphAlertsFromEdges(ok)).toHaveLength(1);
    expect(detectGraphAlertsFromEdges(ok)[0].pattern).toBe('LAYERING_CYCLE');

    // 1 ms past 48h -> no LAYERING_CYCLE
    const tooSlow: GraphEdge[] = [ok[0], ok[1], { ...ok[2], atMs: T0 + CYCLE_MAX_SPAN_MS + 1 }];
    expect(detectGraphAlertsFromEdges(tooSlow).filter(x => x.pattern === 'LAYERING_CYCLE')).toEqual(
      [],
    );

    // 94.99% retention -> no LAYERING_CYCLE
    const tooMuchLoss: GraphEdge[] = [ok[0], { ...ok[1], amount: 949_999n }, ok[2]];
    expect(
      detectGraphAlertsFromEdges(tooMuchLoss).filter(x => x.pattern === 'LAYERING_CYCLE'),
    ).toEqual([]);
  });

  it('TC-G3-U03 SMURF_GATHER boundaries: 4 mules emits 0, 5 mules emits 1', () => {
    const makeGather = (mules: number): GraphEdge[] => {
      const s = account('GS');
      const d = account('GD');
      const edges: GraphEdge[] = [];
      for (let i = 1; i <= mules; i++) {
        const m = account(`GM${i}`);
        edges.push(
          { transferId: tx(100 + i), from: s, to: m, amount: 1_000_000n, atMs: T0 + i * H },
          {
            transferId: tx(200 + i),
            from: m,
            to: d,
            amount: 950_000n,
            atMs: T0 + i * H + SMURF_WINDOW_MS,
          },
        );
      }
      return edges;
    };

    expect(detectGraphAlertsFromEdges(makeGather(4))).toEqual([]);
    const five = detectGraphAlertsFromEdges(makeGather(5));
    expect(five).toHaveLength(1);
    expect(five[0].pattern).toBe('SMURF_GATHER');
    expect(five[0].score).toBe(70);
  });

  it('TC-G3-U04 PASS_THROUGH boundaries: 6h exact vs 6h+1ms, 1% exact vs 1%+1 dong', () => {
    const [u, v, w] = [account('PU'), account('PV'), account('PW')];
    const ok: GraphEdge[] = [
      { transferId: tx(301), from: u, to: v, amount: 1_000_000n, atMs: T0 },
      { transferId: tx(302), from: v, to: w, amount: 990_000n, atMs: T0 + PASS_THROUGH_MAX_MS },
    ];
    expect(detectGraphAlertsFromEdges(ok)).toHaveLength(1);
    expect(detectGraphAlertsFromEdges(ok)[0].pattern).toBe('PASS_THROUGH');

    const tooSlow: GraphEdge[] = [ok[0], { ...ok[1], atMs: T0 + PASS_THROUGH_MAX_MS + 1 }];
    expect(detectGraphAlertsFromEdges(tooSlow)).toEqual([]);

    const tooFar: GraphEdge[] = [ok[0], { ...ok[1], amount: 989_999n }];
    expect(detectGraphAlertsFromEdges(tooFar)).toEqual([]);
  });

  it('deriveGraphAlertSignals shares thresholds with graph alerts and suppresses PASS_THROUGH under higher patterns', () => {
    expect(
      deriveGraphAlertSignals({
        inGraph: true,
        cycleLength: 3,
        parallelMuleCount: 0,
        dwellTimeMin: 10,
        forwardedAmountMatch: 1,
        receiverOnwardReach7d: 2,
      }).map(s => s.pattern),
    ).toEqual(['LAYERING_CYCLE']);

    expect(
      deriveGraphAlertSignals({
        inGraph: true,
        cycleLength: 0,
        parallelMuleCount: 5,
        dwellTimeMin: 30,
        forwardedAmountMatch: 1,
        receiverOnwardReach7d: 1,
      }).map(s => s.pattern),
    ).toEqual(['SMURF_GATHER']);

    expect(
      deriveGraphAlertSignals({
        inGraph: true,
        cycleLength: 0,
        parallelMuleCount: 4,
        dwellTimeMin: 120,
        forwardedAmountMatch: 1,
        receiverOnwardReach7d: 1,
      }).map(s => s.pattern),
    ).toEqual(['PASS_THROUGH']);

    expect(
      deriveGraphAlertSignals({
        inGraph: true,
        cycleLength: 2,
        parallelMuleCount: 0,
        dwellTimeMin: 15,
        forwardedAmountMatch: 0,
        receiverOnwardReach7d: 1,
      }),
    ).toEqual([]);
  });
});
