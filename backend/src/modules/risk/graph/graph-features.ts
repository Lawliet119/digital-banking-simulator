/**
 * The five graph features of one transfer, computed in memory from the edges of `v_graph_edges`
 * (graph layer, step G0). This is the reference the graph side must match: it follows the definitions
 * of the plan (section 5) to the letter and is written for clarity, not speed. It is NOT the
 * implementation that runs on Neo4j and it is not meant to run on millions of edges; its job is to
 * produce `expected.csv` for the sample set and to check the Neo4j result on it.
 *
 * Time. Every edge has `atMs` (epoch milliseconds, cut) and a `transferId`. Edge `e2` is AFTER edge
 * `e1` when `e2.atMs > e1.atMs`, or the milliseconds are equal and `e2.transferId > e1.transferId`
 * (compared as strings). Only edges with `atMs <= asOf` are visible: `asOf >= t` is required, and
 * nothing later than `asOf` may influence a feature (it would make a model look better than it is).
 */

export interface GraphEdge {
  readonly transferId: string;
  readonly from: string;
  readonly to: string;
  /** Whole dong, as a bigint: sums and ratios are exact. */
  readonly amount: bigint;
  readonly atMs: number;
}

/** What a transfer outside the graph, and a feature with nothing to say, hold. */
export interface GraphFeatures {
  readonly inGraph: boolean;
  /** Edges of the shortest closed route through this transfer, 2 to 6; 0 when there is none. */
  readonly cycleLength: number;
  /** The most parallel intermediaries that forwarded to one destination, when at least 2; else 0. */
  readonly parallelMuleCount: number;
  /** Whole minutes from this transfer to the first edge out of its receiver; -1 when there is none. */
  readonly dwellTimeMin: number;
  /** 1 when some edge out of the receiver carries the same amount within 1%; else 0. */
  readonly forwardedAmountMatch: 0 | 1;
  /** Distinct accounts the receiver reaches by 1 to 3 edges in time order; 0 when none. */
  readonly receiverOnwardReach7d: number;
}

export const NOT_IN_GRAPH: GraphFeatures = {
  inGraph: false,
  cycleLength: 0,
  parallelMuleCount: 0,
  dwellTimeMin: -1,
  forwardedAmountMatch: 0,
  receiverOnwardReach7d: 0,
};

/** 7 days: the window `W` after a transfer. */
export const WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** 24 hours: shared window for parallel-mule detection and 24h delayed scoring. */
export const DAY_MS = 24 * 60 * 60 * 1000;
/** Longest route that closes a cycle: 5 edges from the receiver back to the sender (6 with the transfer). */
const MAX_CYCLE_TAIL = 5;
/** Longest onward route counted for column 20. */
const MAX_ONWARD = 3;

/** `a` is after `b` in the total order of the plan (section 2). */
export function isAfter(a: GraphEdge, b: GraphEdge): boolean {
  return a.atMs > b.atMs || (a.atMs === b.atMs && a.transferId > b.transferId);
}

/** First index `i` in sorted `list` where `isAfter(list[i], after)` holds. */
function firstIndexAfter(list: readonly GraphEdge[], after: GraphEdge): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (isAfter(list[mid], after)) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** First index `i` in sorted `list` where `list[i].atMs >= minMs`. */
function firstIndexAtOrAfter(list: readonly GraphEdge[], minMs: number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (list[mid].atMs >= minMs) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

export class GraphAsOfError extends Error {
  constructor() {
    super('as_of is earlier than the transfer: refusing to guess');
    this.name = 'GraphAsOfError';
  }
}

/** All edges, indexed by their source account and ordered by time (ties by transfer id). */
export class GraphIndex {
  private readonly byId = new Map<string, GraphEdge>();
  private readonly outgoing = new Map<string, GraphEdge[]>();

  constructor(edges: readonly GraphEdge[]) {
    for (const edge of edges) {
      if (this.byId.has(edge.transferId)) throw new Error(`Duplicate edge ${edge.transferId}`);
      if (!Number.isSafeInteger(edge.atMs) || edge.atMs < 0)
        throw new Error('Edge time is not a time');
      if (edge.amount <= 0n) throw new Error('Edge amount must be positive');
      if (edge.from === edge.to) throw new Error('Edge from an account to itself');
      this.byId.set(edge.transferId, edge);
      const list = this.outgoing.get(edge.from) ?? [];
      list.push(edge);
      this.outgoing.set(edge.from, list);
    }
    for (const list of this.outgoing.values()) {
      list.sort((a, b) => (isAfter(a, b) ? 1 : isAfter(b, a) ? -1 : 0));
    }
  }

  get size(): number {
    return this.byId.size;
  }

  edge(transferId: string): GraphEdge | undefined {
    return this.byId.get(transferId);
  }

  features(transferId: string, asOfMs: number): GraphFeatures {
    const x = this.byId.get(transferId);
    if (!x) return NOT_IN_GRAPH;
    if (!Number.isSafeInteger(asOfMs) || asOfMs < x.atMs) throw new GraphAsOfError();
    const windowEnd = Math.min(asOfMs, x.atMs + WINDOW_MS);

    return {
      inGraph: true,
      cycleLength: this.cycleLength(x, windowEnd),
      parallelMuleCount: this.parallelMules(x, asOfMs),
      dwellTimeMin: this.dwell(x, windowEnd),
      forwardedAmountMatch: this.forwarded(x, windowEnd),
      receiverOnwardReach7d: this.onwardReach(x, windowEnd),
    };
  }

  /**
   * Column 16: breadth-first over routes `R -> ... -> S` of 1 to 5 edges, each edge after the one
   * before. Prunes states dominated by an earlier arrival at the same account (monotone in time:
   * every continuation valid after a later arrival is already valid after an earlier arrival).
   */
  private cycleLength(x: GraphEdge, windowEnd: number): number {
    const bestArrival = new Map<string, GraphEdge>([[x.to, x]]);
    let frontier = new Map<string, GraphEdge>([[x.to, x]]);
    for (let length = 1; length <= MAX_CYCLE_TAIL; length++) {
      if (frontier.size === 0) break;
      const next = new Map<string, GraphEdge>();
      for (const [account, last] of frontier) {
        const list = this.outgoing.get(account);
        if (!list) continue;
        for (let i = firstIndexAfter(list, last); i < list.length; i++) {
          const edge = list[i];
          if (edge.atMs > windowEnd) break;
          if (edge.to === x.from) return length + 1;
          if (length === MAX_CYCLE_TAIL) continue;
          const prevBest = bestArrival.get(edge.to);
          if (prevBest && !isAfter(prevBest, edge)) continue;
          const prevNext = next.get(edge.to);
          if (prevNext && !isAfter(prevNext, edge)) continue;
          next.set(edge.to, edge);
        }
      }
      for (const [acc, edge] of next) {
        const prevBest = bestArrival.get(acc);
        if (!prevBest || isAfter(prevBest, edge)) bestArrival.set(acc, edge);
      }
      frontier = next;
    }
    return 0;
  }

  /**
   * Column 17. The edges `S -> M` with `t - 24h <= at <= t` (the transfer included, M != S). For every
   * destination `D` (D != S, D != M), count the distinct `M` that have an edge `M -> D` after their own
   * `S -> M` edge and within 24 h of it, and not later than `asOf`. The answer is the largest count
   * over `D`, kept only if it is at least 2.
   */
  private parallelMules(x: GraphEdge, asOfMs: number): number {
    const fromList = this.outgoing.get(x.from);
    if (!fromList) return 0;
    const minAtMs = x.atMs - DAY_MS;
    const byDestination = new Map<string, Set<string>>();
    for (let i = firstIndexAtOrAfter(fromList, minAtMs); i < fromList.length; i++) {
      const toM = fromList[i];
      if (isAfter(toM, x)) break;
      const m = toM.to;
      if (m === x.from) continue;
      const mList = this.outgoing.get(m);
      if (!mList) continue;
      const maxOutMs = Math.min(toM.atMs + DAY_MS, asOfMs);
      for (let j = firstIndexAfter(mList, toM); j < mList.length; j++) {
        const out = mList[j];
        if (out.atMs > maxOutMs) break;
        const d = out.to;
        if (d === x.from || d === m) continue;
        let set = byDestination.get(d);
        if (!set) {
          set = new Set<string>();
          byDestination.set(d, set);
        }
        set.add(m);
      }
    }
    let best = 0;
    for (const set of byDestination.values()) best = Math.max(best, set.size);
    return best >= 2 ? best : 0;
  }

  /** Column 18: whole minutes to the first edge out of `R` inside the window. */
  private dwell(x: GraphEdge, windowEnd: number): number {
    const list = this.outgoing.get(x.to);
    if (!list) return -1;
    const idx = firstIndexAfter(list, x);
    const first = list[idx];
    return first && first.atMs <= windowEnd ? Math.floor((first.atMs - x.atMs) / 60_000) : -1;
  }

  /** Column 19: some edge out of `R` in the window with `100 * |amount - a| <= a` (exactly 1% counts). */
  private forwarded(x: GraphEdge, windowEnd: number): 0 | 1 {
    const list = this.outgoing.get(x.to);
    if (!list) return 0;
    for (let i = firstIndexAfter(list, x); i < list.length; i++) {
      const edge = list[i];
      if (edge.atMs > windowEnd) break;
      const diff = edge.amount > x.amount ? edge.amount - x.amount : x.amount - edge.amount;
      if (100n * diff <= x.amount) return 1;
    }
    return 0;
  }

  /** Column 20: distinct accounts other than `R` reached from `R` by 1 to 3 edges in time order. */
  private onwardReach(x: GraphEdge, windowEnd: number): number {
    const reached = new Set<string>();
    const bestArrival = new Map<string, GraphEdge>([[x.to, x]]);
    let frontier = new Map<string, GraphEdge>([[x.to, x]]);
    for (let length = 1; length <= MAX_ONWARD; length++) {
      if (frontier.size === 0) break;
      const next = new Map<string, GraphEdge>();
      for (const [account, last] of frontier) {
        const list = this.outgoing.get(account);
        if (!list) continue;
        for (let i = firstIndexAfter(list, last); i < list.length; i++) {
          const edge = list[i];
          if (edge.atMs > windowEnd) break;
          if (edge.to !== x.to) reached.add(edge.to);
          if (length === MAX_ONWARD) continue;
          const prevBest = bestArrival.get(edge.to);
          if (prevBest && !isAfter(prevBest, edge)) continue;
          const prevNext = next.get(edge.to);
          if (prevNext && !isAfter(prevNext, edge)) continue;
          next.set(edge.to, edge);
        }
      }
      for (const [acc, edge] of next) {
        const prevBest = bestArrival.get(acc);
        if (!prevBest || isAfter(prevBest, edge)) bestArrival.set(acc, edge);
      }
      frontier = next;
    }
    return reached.size;
  }
}
