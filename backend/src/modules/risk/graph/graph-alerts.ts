import { DAY_MS, isAfter, type GraphEdge, type GraphFeatures } from './graph-features';

export type GraphAlertPattern = 'LAYERING_CYCLE' | 'SMURF_GATHER' | 'PASS_THROUGH';

/** Conservative scores from plan §7: cycle 80, smurf gather 70, pass-through 40. */
export const GRAPH_ALERT_SCORE: Readonly<Record<GraphAlertPattern, number>> = {
  LAYERING_CYCLE: 80,
  SMURF_GATHER: 70,
  PASS_THROUGH: 40,
};

export interface DetectedGraphAlert {
  readonly pattern: GraphAlertPattern;
  /** Distinct accounts participating in the pattern (at least 2). */
  readonly accounts: readonly string[];
  /** Participating transfer IDs in deterministic order (at least 1). */
  readonly transferIds: readonly string[];
  readonly score: number;
}

export const CYCLE_MAX_SPAN_MS = 2 * DAY_MS;
export const CYCLE_MIN_EDGES = 3;
export const CYCLE_MAX_EDGES = 5;
export const CYCLE_MIN_ACCOUNTS = 3;
export const SMURF_WINDOW_MS = DAY_MS;
export const SMURF_MIN_MULES = 5;
export const PASS_THROUGH_MAX_MIN = 6 * 60;
export const PASS_THROUGH_MAX_MS = PASS_THROUGH_MAX_MIN * 60 * 1000;

/**
 * Single source of truth for graph-alert thresholds shared between Cypher detectors,
 * reference in-memory detectors, and ML v2 / delayed-scoring feature signals.
 */
export const GRAPH_ALERT_THRESHOLDS = {
  cycleMinEdges: CYCLE_MIN_EDGES,
  cycleMaxEdges: CYCLE_MAX_EDGES,
  cycleMinAccounts: CYCLE_MIN_ACCOUNTS,
  cycleMaxSpanMs: CYCLE_MAX_SPAN_MS,
  smurfMinMules: SMURF_MIN_MULES,
  smurfWindowMs: SMURF_WINDOW_MS,
  passThroughMaxMin: PASS_THROUGH_MAX_MIN,
  passThroughMaxMs: PASS_THROUGH_MAX_MS,
} as const;

export interface GraphFeatureSignal {
  readonly pattern: GraphAlertPattern;
  readonly score: number;
  readonly reason: string;
}

/**
 * Derives conservative graph-alert signals directly from the five `GraphFeatures` computed by
 * `GraphFeatureService` / `GraphIndex`, so feature extraction and alert thresholds stay aligned
 * in one place. Lower-priority `PASS_THROUGH` is suppressed when a higher-priority signal fires.
 */
export function deriveGraphAlertSignals(features: GraphFeatures): GraphFeatureSignal[] {
  if (!features.inGraph) return [];
  const signals: GraphFeatureSignal[] = [];

  if (features.cycleLength >= CYCLE_MIN_EDGES && features.cycleLength <= CYCLE_MAX_EDGES) {
    signals.push({
      pattern: 'LAYERING_CYCLE',
      score: GRAPH_ALERT_SCORE.LAYERING_CYCLE,
      reason: `Chu trình dòng tiền ${features.cycleLength} bước quay lại nguồn`,
    });
  }

  if (features.parallelMuleCount >= SMURF_MIN_MULES) {
    signals.push({
      pattern: 'SMURF_GATHER',
      score: GRAPH_ALERT_SCORE.SMURF_GATHER,
      reason: `${features.parallelMuleCount} tài khoản trung gian song song cùng đổ về một đích trong 24 giờ`,
    });
  }

  if (
    signals.length === 0 &&
    features.forwardedAmountMatch === 1 &&
    features.dwellTimeMin >= 0 &&
    features.dwellTimeMin <= PASS_THROUGH_MAX_MIN
  ) {
    signals.push({
      pattern: 'PASS_THROUGH',
      score: GRAPH_ALERT_SCORE.PASS_THROUGH,
      reason: `Tiền lưu lại ${features.dwellTimeMin} phút rồi chuyển tiếp số tiền tương đương (±1%)`,
    });
  }

  return signals;
}

function retainsAtLeast95Pct(prev: bigint, next: bigint): boolean {
  return next >= prev || 100n * next >= 95n * prev;
}

function withinOnePercent(base: bigint, candidate: bigint): boolean {
  const diff = candidate > base ? candidate - base : base - candidate;
  return 100n * diff <= base;
}

function uniqueOrdered(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

/**
 * Deduplicates alerts and suppresses lower-priority `PASS_THROUGH` alerts whose transfers are
 * already explained by a `LAYERING_CYCLE` or `SMURF_GATHER` alert. Output order is deterministic.
 */
export function consolidateGraphAlerts(
  alerts: readonly DetectedGraphAlert[],
): DetectedGraphAlert[] {
  const seen = new Set<string>();
  const deduped: DetectedGraphAlert[] = [];
  for (const alert of alerts) {
    const accounts = uniqueOrdered(alert.accounts);
    const transferIds = uniqueOrdered(alert.transferIds);
    if (accounts.length < 2 || transferIds.length < 1) continue;
    const key = `${alert.pattern}:${[...transferIds].sort().join(',')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push({
      pattern: alert.pattern,
      accounts,
      transferIds,
      score: GRAPH_ALERT_SCORE[alert.pattern],
    });
  }

  const highPriorityTransfers = new Set<string>();
  for (const alert of deduped) {
    if (alert.pattern === 'LAYERING_CYCLE' || alert.pattern === 'SMURF_GATHER') {
      for (const tid of alert.transferIds) highPriorityTransfers.add(tid);
    }
  }

  return deduped
    .filter(
      alert =>
        alert.pattern !== 'PASS_THROUGH' ||
        !alert.transferIds.every(tid => highPriorityTransfers.has(tid)),
    )
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.pattern !== b.pattern) return a.pattern.localeCompare(b.pattern);
      return (a.transferIds[0] ?? '').localeCompare(b.transferIds[0] ?? '');
    });
}

/**
 * Reference in-memory implementation of the three conservative alert rules (plan §7).
 * Used to verify parity with the Neo4j Cypher alert detector and to prove 0 alerts on
 * `HN_FAMILY_LOOP` and background noise.
 */
export function detectGraphAlertsFromEdges(edges: readonly GraphEdge[]): DetectedGraphAlert[] {
  const outgoing = new Map<string, GraphEdge[]>();
  for (const edge of edges) {
    const list = outgoing.get(edge.from) ?? [];
    list.push(edge);
    outgoing.set(edge.from, list);
  }
  for (const list of outgoing.values()) {
    list.sort((a, b) => (isAfter(a, b) ? 1 : isAfter(b, a) ? -1 : 0));
  }

  const raw: DetectedGraphAlert[] = [];

  // 1. LAYERING_CYCLE: 3..5 edges, >= 3 distinct accounts, <= 48h, each step retains >= 95%.
  for (const start of edges) {
    const stack: { path: GraphEdge[]; nodes: string[] }[] = [
      { path: [start], nodes: [start.from, start.to] },
    ];
    while (stack.length > 0) {
      const current = stack.pop()!;
      const last = current.path[current.path.length - 1];
      if (current.path.length >= CYCLE_MAX_EDGES) continue;

      for (const next of outgoing.get(last.to) ?? []) {
        if (!isAfter(next, last)) continue;
        if (next.atMs - start.atMs > CYCLE_MAX_SPAN_MS) break;
        if (!retainsAtLeast95Pct(last.amount, next.amount)) continue;

        const nextPath = [...current.path, next];
        if (next.to === start.from) {
          const distinctAccounts = uniqueOrdered(current.nodes);
          if (nextPath.length >= CYCLE_MIN_EDGES && distinctAccounts.length >= CYCLE_MIN_ACCOUNTS) {
            raw.push({
              pattern: 'LAYERING_CYCLE',
              accounts: distinctAccounts,
              transferIds: nextPath.map(e => e.transferId),
              score: GRAPH_ALERT_SCORE.LAYERING_CYCLE,
            });
          }
          continue;
        }
        if (nextPath.length < CYCLE_MAX_EDGES) {
          stack.push({ path: nextPath, nodes: [...current.nodes, next.to] });
        }
      }
    }
  }

  // 2. SMURF_GATHER: from one S in 24h, >= 5 distinct M each forward to same D within 24h.
  for (const [source, outFromS] of outgoing.entries()) {
    for (const anchor of outFromS) {
      const windowEdges = outFromS.filter(
        e =>
          e.atMs >= anchor.atMs - SMURF_WINDOW_MS && e.atMs <= anchor.atMs && !isAfter(e, anchor),
      );
      const byDest = new Map<string, { mules: Set<string>; transfers: GraphEdge[] }>();
      for (const sToM of windowEdges) {
        const m = sToM.to;
        if (m === source) continue;
        for (const mToD of outgoing.get(m) ?? []) {
          if (!isAfter(mToD, sToM)) continue;
          if (mToD.atMs > sToM.atMs + SMURF_WINDOW_MS) break;
          const d = mToD.to;
          if (d === source || d === m) continue;
          const entry = byDest.get(d) ?? { mules: new Set<string>(), transfers: [] };
          entry.mules.add(m);
          entry.transfers.push(sToM, mToD);
          byDest.set(d, entry);
        }
      }
      for (const [dest, entry] of byDest.entries()) {
        if (entry.mules.size >= SMURF_MIN_MULES) {
          const orderedTransfers = [...entry.transfers].sort((a, b) =>
            isAfter(a, b) ? 1 : isAfter(b, a) ? -1 : 0,
          );
          raw.push({
            pattern: 'SMURF_GATHER',
            accounts: [source, ...[...entry.mules].sort(), dest],
            transferIds: orderedTransfers.map(e => e.transferId),
            score: GRAPH_ALERT_SCORE.SMURF_GATHER,
          });
        }
      }
    }
  }

  // 3. PASS_THROUGH: S -> R -> W (W != S, W != R), within <= 6h, amount within +-1%.
  for (const e1 of edges) {
    for (const e2 of outgoing.get(e1.to) ?? []) {
      if (!isAfter(e2, e1)) continue;
      if (e2.atMs - e1.atMs > PASS_THROUGH_MAX_MS) break;
      if (e2.to === e1.from || e2.to === e1.to) continue;
      if (!withinOnePercent(e1.amount, e2.amount)) continue;
      raw.push({
        pattern: 'PASS_THROUGH',
        accounts: [e1.from, e1.to, e2.to],
        transferIds: [e1.transferId, e2.transferId],
        score: GRAPH_ALERT_SCORE.PASS_THROUGH,
      });
    }
  }

  return consolidateGraphAlerts(raw);
}
