import type { GraphEdge } from './graph-features';

/**
 * The sample set of the graph layer (plan section 8): nine cases of accounts of their own, plus about
 * 150 edges of background noise between another group, so a system that reports everything is caught.
 * Every case is built from the definitions of the plan by hand and its answer is in
 * `GRAPH_SAMPLE_CASES`; `graph-sample.spec.ts` compares them with `GraphIndex`, which is an
 * independent implementation, and the file `expected.csv` is written from that comparison.
 *
 * Time is counted from `T0`. Amounts are whole dong. Transfer ids are fixed text that sorts the way the
 * plan needs (case 6 relies on the order of two ids at the same millisecond).
 */
export const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);
const MIN = 60_000;
const H = 60 * MIN;
const D = 24 * H;

const id = (name: string): string => {
  // A UUID-shaped, readable id: 8-4-4-4-12 hex, the last group is the sequence of the name.
  const sum = [...name].reduce((n, c) => (n * 131 + c.charCodeAt(0)) % 0xffffffff, 7); // < 2^53 at every step
  return `00000000-0000-4000-8000-${sum.toString(16).padStart(12, '0')}`;
};
/** An account id from a short name, stable and distinct per name. */
export const account = (name: string): string => `a${id(`acct:${name}`).slice(1)}`;

const edge = (
  name: string,
  from: string,
  to: string,
  amount: number,
  atMs: number,
  transferId: string = id(name),
): GraphEdge => ({
  transferId,
  from: account(from),
  to: account(to),
  amount: BigInt(amount),
  atMs,
});

export interface SampleCase {
  readonly name: string;
  readonly transfer: string;
  readonly asOfMs: number;
  /** The plan's answer: [16, 17, 18, 19, 20] and whether the transfer is in the graph. */
  readonly expected: readonly [number, number, number, number, number];
  readonly inGraph: boolean;
  readonly note: string;
}

export const sampleEdges: GraphEdge[] = [
  // 1. cycle of 3
  edge('t01', 'A', 'B', 1_000_000, T0),
  edge('t02', 'B', 'C', 990_000, T0 + 2 * H),
  edge('t03', 'C', 'A', 985_000, T0 + 5 * H),
  // 2. family loop
  edge('f1', 'P', 'Q', 500_000, T0),
  edge('f2', 'Q', 'P', 480_000, T0 + 3 * D),
  // 3. gather: five intermediaries
  ...[1, 2, 3, 4, 5].flatMap(i => [
    edge(`s${i}`, 'S', `M${i}`, 2_000_000, T0 + (i - 1) * H),
    edge(`d${i}`, `M${i}`, 'D', 1_990_000, T0 + (6 + i) * H),
  ]),
  // 4. forwarding at exactly 1%, and at 1.33%
  edge('u1', 'U', 'V', 3_000_000, T0),
  edge('u2', 'V', 'W', 2_970_000, T0 + 30 * MIN),
  edge('w1', 'U2', 'V2', 3_000_000, T0),
  edge('w2', 'V2', 'W2', 2_960_000, T0 + 45 * MIN),
  // 5. wrong order: the way back happened BEFORE the way out
  edge('g1', 'G', 'H', 100_000, T0 + 10 * D),
  edge('g2', 'H', 'I', 100_000, T0 + 2 * D),
  edge('g3', 'I', 'G', 100_000, T0 + 5 * D),
  // 6. same millisecond: the order is the order of the ids
  edge('k1', 'K', 'L', 100, T0, '00000000-0000-4000-8000-0000000000a1'),
  edge('k2', 'L', 'K', 100, T0, '00000000-0000-4000-8000-0000000000a2'),
  // 7. outside 7 days
  edge('m1', 'M', 'N', 100, T0),
  edge('m2', 'N', 'M', 100, T0 + 8 * D),
];

/** The cases of the plan. Cases 8 and 9 are about the VIEW, not these edges (see the db spec). */
export const GRAPH_SAMPLE_CASES: SampleCase[] = [
  {
    name: '1',
    transfer: id('t01'),
    asOfMs: T0 + 24 * H,
    expected: [3, 0, 120, 1, 2],
    inGraph: true,
    note: 'cycle of 3; 990.000 is exactly 1% off',
  },
  {
    name: '1b',
    transfer: id('t01'),
    asOfMs: T0,
    expected: [0, 0, -1, 0, 0],
    inGraph: true,
    note: 'moment 0: nothing after the transfer is visible',
  },
  {
    name: '1c',
    transfer: id('t01'),
    asOfMs: T0 + 5 * H,
    expected: [3, 0, 120, 1, 2],
    inGraph: true,
    note: 'an edge exactly at as_of counts',
  },
  {
    name: '1d',
    transfer: id('t01'),
    asOfMs: T0 + 5 * H - 1,
    expected: [0, 0, 120, 1, 1],
    inGraph: true,
    note: 't03 not yet: the cycle is open, B reaches only C',
  },
  {
    name: '2',
    transfer: id('f1'),
    asOfMs: T0 + 4 * D,
    expected: [2, 0, 4320, 0, 1],
    inGraph: true,
    note: 'family loop: 4% off, so no forwarded match',
  },
  {
    name: '2b',
    transfer: id('f1'),
    asOfMs: T0 + 24 * H,
    expected: [0, 0, -1, 0, 0],
    inGraph: true,
    note: 'f2 is 3 days later',
  },
  {
    name: '3',
    transfer: id('s5'),
    asOfMs: T0 + 28 * H,
    expected: [0, 5, 420, 1, 1],
    inGraph: true,
    note: 'five intermediaries forwarded to one D',
  },
  {
    name: '3b',
    transfer: id('s5'),
    asOfMs: T0 + 4 * H,
    expected: [0, 0, -1, 0, 0],
    inGraph: true,
    note: 'moment 0',
  },
  {
    name: '3c',
    transfer: id('s1'),
    asOfMs: T0 + 24 * H,
    expected: [0, 0, 420, 1, 1],
    inGraph: true,
    note: 'only one intermediary in the 24 h before: below 2',
  },
  {
    name: '4',
    transfer: id('u1'),
    asOfMs: T0 + 24 * H,
    expected: [0, 0, 30, 1, 1],
    inGraph: true,
    note: 'exactly 1% off counts',
  },
  {
    name: '4b',
    transfer: id('w1'),
    asOfMs: T0 + 24 * H,
    expected: [0, 0, 45, 0, 1],
    inGraph: true,
    note: '1.33% off does not',
  },
  {
    name: '5',
    transfer: id('g1'),
    asOfMs: T0 + 11 * D,
    expected: [0, 0, -1, 0, 0],
    inGraph: true,
    note: 'H has no edge out AFTER g1',
  },
  {
    name: '6',
    transfer: '00000000-0000-4000-8000-0000000000a1',
    asOfMs: T0 + 24 * H,
    expected: [2, 0, 0, 1, 1],
    inGraph: true,
    note: 'same millisecond: k2 is after k1',
  },
  {
    name: '6b',
    transfer: '00000000-0000-4000-8000-0000000000a2',
    asOfMs: T0 + 24 * H,
    expected: [0, 0, -1, 0, 0],
    inGraph: true,
    note: 'k1 is not after k2',
  },
  {
    name: '7',
    transfer: id('m1'),
    asOfMs: T0 + 9 * D,
    expected: [0, 0, -1, 0, 0],
    inGraph: true,
    note: 'm2 is outside the 7-day window',
  },
];

/** About 150 edges between a group of their own: no cycle, no onward route, nothing to report. */
export function noiseEdges(count = 150): GraphEdge[] {
  const out: GraphEdge[] = [];
  // 30 senders each pay one of 30 distinct receivers, once. A receiver never pays anyone: no route
  // longer than one edge exists, so there is no cycle and no forwarding.
  for (let i = 0; i < count; i++) {
    const sender = `noise-s${i % 30}`;
    const receiver = `noise-r${(i * 7) % 30}`;
    out.push(edge(`noise${i}`, sender, receiver, 10_000 + i * 1_000, T0 + 30 * D + i * 11 * MIN));
  }
  return out;
}

export const allSampleEdges = (): GraphEdge[] => [...sampleEdges, ...noiseEdges()];
