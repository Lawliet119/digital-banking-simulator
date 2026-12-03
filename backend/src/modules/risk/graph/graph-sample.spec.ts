import {
  GraphAsOfError,
  GraphIndex,
  NOT_IN_GRAPH,
  isAfter,
  type GraphEdge,
} from './graph-features';
import { GRAPH_SAMPLE_CASES, T0, allSampleEdges, noiseEdges, sampleEdges } from './graph-sample';

const index = new GraphIndex(allSampleEdges());
const asRow = (f: ReturnType<GraphIndex['features']>) => [
  f.cycleLength,
  f.parallelMuleCount,
  f.dwellTimeMin,
  f.forwardedAmountMatch,
  f.receiverOnwardReach7d,
];

describe('graph layer G0: the sample set and the reference implementation', () => {
  it.each(GRAPH_SAMPLE_CASES)(
    'TC-G0-01 case $name: the answer of the plan ($note)',
    ({ transfer, asOfMs, expected, inGraph }) => {
      const features = index.features(transfer, asOfMs);
      expect(features.inGraph).toBe(inGraph);
      expect(asRow(features)).toEqual(expected);
    },
  );

  it('TC-G0-02 the 15 cases cover the boundaries the plan lists: as_of exactly at an edge, 1 ms before, exactly 1%, same millisecond, 7 days', () => {
    const names = GRAPH_SAMPLE_CASES.map(c => c.name);
    for (const n of ['1c', '1d', '4', '4b', '6', '6b', '7']) expect(names).toContain(n);
  });

  it('TC-G0-03 a transfer that is not in the graph has the missing values and in_graph false, never an error', () => {
    expect(index.features('00000000-0000-4000-8000-ffffffffffff', T0)).toEqual(NOT_IN_GRAPH);
    expect(NOT_IN_GRAPH).toEqual({
      inGraph: false,
      cycleLength: 0,
      parallelMuleCount: 0,
      dwellTimeMin: -1,
      forwardedAmountMatch: 0,
      receiverOnwardReach7d: 0,
    });
  });

  it('TC-G0-04 as_of earlier than the transfer stops with an error: it is not guessed', () => {
    const t01 = GRAPH_SAMPLE_CASES[0].transfer;
    expect(() => index.features(t01, T0 - 1)).toThrow(GraphAsOfError);
    expect(() => index.features(t01, Number.NaN)).toThrow(GraphAsOfError);
    expect(() => index.features(t01, T0 + 0.5)).toThrow(GraphAsOfError);
  });

  it('TC-G0-05 the background noise has no cycle, no forwarding and no onward route, at any as_of', () => {
    for (const edge of noiseEdges()) {
      const f = index.features(edge.transferId, edge.atMs + 30 * 24 * 60 * 60 * 1000);
      expect([edge.transferId, asRow(f)]).toEqual([edge.transferId, [0, 0, -1, 0, 0]]);
    }
    expect(noiseEdges()).toHaveLength(150);
  });

  it('TC-G0-06 nothing after as_of can change a feature: the answer with all edges equals the answer with only the edges up to as_of', () => {
    const all = allSampleEdges();
    for (const { transfer, asOfMs } of GRAPH_SAMPLE_CASES) {
      const visible = all.filter(e => e.atMs <= asOfMs);
      const onlyPast = new GraphIndex(visible);
      expect([transfer, asRow(onlyPast.features(transfer, asOfMs))]).toEqual([
        transfer,
        asRow(index.features(transfer, asOfMs)),
      ]);
    }
  });

  it('TC-G0-07 the order of edges is by time then transfer id, as text', () => {
    const e = (transferId: string, atMs: number): GraphEdge => ({
      transferId,
      from: 'a',
      to: 'b',
      amount: 1n,
      atMs,
    });
    expect(isAfter(e('b', 5), e('a', 5))).toBe(true);
    expect(isAfter(e('a', 5), e('b', 5))).toBe(false);
    expect(isAfter(e('a', 5), e('a', 5))).toBe(false);
    expect(isAfter(e('a', 6), e('z', 5))).toBe(true);
  });

  it('TC-G0-08 the amount test is exact: 1% counts, one dong more does not, and large amounts do not lose digits', () => {
    const big = 9_007_199_254_740_993n; // 2^53 + 1
    const pair = (a: bigint, b: bigint) =>
      new GraphIndex([
        {
          transferId: '00000000-0000-4000-8000-000000000001',
          from: 'x',
          to: 'y',
          amount: a,
          atMs: 0,
        },
        {
          transferId: '00000000-0000-4000-8000-000000000002',
          from: 'y',
          to: 'z',
          amount: b,
          atMs: 1,
        },
      ]).features('00000000-0000-4000-8000-000000000001', 1).forwardedAmountMatch;
    expect(pair(1_000_000n, 990_000n)).toBe(1);
    expect(pair(1_000_000n, 989_999n)).toBe(0);
    expect(pair(1_000_000n, 1_010_000n)).toBe(1);
    expect(pair(1_000_000n, 1_010_001n)).toBe(0);
    expect(pair(big, big)).toBe(1);
    expect(pair(big * 100n, big * 99n)).toBe(1);
    expect(pair(big * 100n, big * 99n - 1n)).toBe(0);
  });

  it('TC-G0-09 the window is 7 days: an edge exactly at 7 days is inside, one millisecond later is outside', () => {
    const day = 24 * 60 * 60 * 1000;
    const make = (lateAt: number) =>
      new GraphIndex([
        {
          transferId: '00000000-0000-4000-8000-000000000001',
          from: 'x',
          to: 'y',
          amount: 100n,
          atMs: 0,
        },
        {
          transferId: '00000000-0000-4000-8000-000000000002',
          from: 'y',
          to: 'x',
          amount: 100n,
          atMs: lateAt,
        },
      ]);
    expect(
      make(7 * day).features('00000000-0000-4000-8000-000000000001', 8 * day).cycleLength,
    ).toBe(2);
    expect(
      make(7 * day + 1).features('00000000-0000-4000-8000-000000000001', 8 * day).cycleLength,
    ).toBe(0);
  });

  it('TC-G0-10 a cycle closes in at most 6 edges counting the transfer; a seventh does not count', () => {
    const ring = (size: number) => {
      const edges: GraphEdge[] = [];
      for (let i = 0; i < size; i++) {
        edges.push({
          transferId: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
          from: `n${i}`,
          to: `n${(i + 1) % size}`,
          amount: 1000n,
          atMs: i * 1000,
        });
      }
      return new GraphIndex(edges);
    };
    const first = '00000000-0000-4000-8000-000000000001';
    expect(ring(6).features(first, 100_000).cycleLength).toBe(6);
    expect(ring(7).features(first, 100_000).cycleLength).toBe(0);
  });

  it('TC-G0-11 the shortest cycle is reported when a longer one exists too', () => {
    const e = (n: number, from: string, to: string, atMs: number): GraphEdge => ({
      transferId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
      from,
      to,
      amount: 1000n,
      atMs,
    });
    const idx = new GraphIndex([
      e(1, 'a', 'b', 0),
      e(2, 'b', 'c', 1000),
      e(3, 'c', 'd', 2000),
      e(4, 'd', 'a', 3000), // closes in 4
      e(5, 'c', 'a', 2500), // closes in 3
    ]);
    expect(idx.features('00000000-0000-4000-8000-000000000001', 10_000).cycleLength).toBe(3);
  });

  it('TC-G0-12 parallel intermediaries: at least 2 are needed, and only forwards within 24 h of the edge to the intermediary count', () => {
    const h = 60 * 60 * 1000;
    const e = (n: number, from: string, to: string, atMs: number): GraphEdge => ({
      transferId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
      from,
      to,
      amount: 1000n,
      atMs,
    });
    const make = (secondForwardAt: number) =>
      new GraphIndex([
        e(1, 's', 'm1', 0),
        e(2, 's', 'm2', h),
        e(3, 'm1', 'd', 2 * h),
        e(4, 'm2', 'd', secondForwardAt),
      ]);
    const x = '00000000-0000-4000-8000-000000000002';
    expect(make(h + 24 * h).features(x, 100 * h).parallelMuleCount).toBe(2); // exactly 24 h after
    expect(make(h + 24 * h + 1).features(x, 100 * h).parallelMuleCount).toBe(0); // 1 ms too late: one intermediary is left, and one is below the minimum of 2
    // as_of cuts it too: the forward is real but not yet visible.
    expect(make(10 * h).features(x, 5 * h).parallelMuleCount).toBe(0);
  });

  it('TC-G0-13 the sample is built only from edges between different accounts and has no duplicate transfer', () => {
    const ids = new Set(sampleEdges.map(e => e.transferId));
    expect(ids.size).toBe(sampleEdges.length);
    for (const edge of sampleEdges) expect(edge.from).not.toBe(edge.to);
  });
});
