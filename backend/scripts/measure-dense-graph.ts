/**
 * BL-458 / 7.4: what the graph queries cost on the graph the load test of 2026-12-04 built, and on the one the
 * v2 scenarios build (no test framework).
 *
 *   NEO4J_URI=bolt://localhost:7688 NEO4J_PASSWORD=... npx ts-node -T scripts/measure-dense-graph.ts <shape> <edges> [samples] [timeoutMs]
 *
 * shape `ring3`: 3 accounts, A -> B -> C -> A in turn, one transfer every 42 ms (24 transfers/s), as the old harness.
 * shape `population`: 8,000 accounts, each sends to 4 fixed payees, spread over the same time (load-scenarios-v2 §1.3).
 * shape `pair` (KB-04b): one source sends to one destination, 24 transfers/s, nothing comes back.
 * shape `hotmerchant` (KB-04): 8,000 customers pay ONE merchant account; the merchant sweeps to one settlement
 * account every 50th transfer, so the receiver of the sampled edges has outgoing edges to follow.
 *
 * Clears the graph first: aim it at a throwaway Neo4j only. Prints, per query kind, p50/p95/max and how many
 * queries Neo4j stopped on the read timeout.
 */
import { performance } from 'node:perf_hooks';
import { randomUUID } from 'node:crypto';
import type { GraphEdge } from '../src/modules/risk/graph/graph-features';
import { Neo4jGraphClient, isNeo4jTimeout } from '../src/modules/risk/graph/neo4j/neo4j-client';
import { computeGraphFeaturesOne } from '../src/modules/risk/graph/neo4j/neo4j-features';
import { detectNeo4jAlertsForTransfer } from '../src/modules/risk/graph/neo4j/neo4j-alerts';
import { clearGraph, loadEdgesBatch } from '../src/modules/risk/graph/neo4j/neo4j-loader';
import { ensureGraphSchema } from '../src/modules/risk/graph/neo4j/neo4j-schema';

const shape = process.argv[2] ?? 'ring3';
const edgesN = Number(process.argv[3] ?? 5_000);
const samplesN = Number(process.argv[4] ?? 20);
const timeoutMs = Number(process.argv[5] ?? 10_000);
const STEP_MS = 42; // 24 transfers/s
const MARK_24 = 24 * 3_600_000;

let seed = 20261205;
const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
const pct = (xs: number[], p: number) =>
  xs.length === 0 ? NaN : xs[Math.min(xs.length - 1, Math.ceil((p / 100) * xs.length) - 1)];

function buildEdges(t0: number): GraphEdge[] {
  const edges: GraphEdge[] = [];
  if (shape === 'ring3') {
    for (let i = 0; i < edgesN; i += 1) {
      edges.push({
        transferId: randomUUID(),
        from: `acct-${i % 3}`,
        to: `acct-${(i + 1) % 3}`,
        amount: 1_000n,
        atMs: t0 + i * STEP_MS,
      });
    }
    return edges;
  }
  if (shape === 'pair') {
    for (let i = 0; i < edgesN; i += 1) {
      edges.push({
        transferId: randomUUID(),
        from: 'acct-src',
        to: 'acct-dst',
        amount: 1_000_000n,
        atMs: t0 + i * STEP_MS,
      });
    }
    return edges;
  }
  if (shape === 'hotmerchant') {
    for (let i = 0; i < edgesN; i += 1) {
      const sweep = i % 50 === 49;
      edges.push({
        transferId: randomUUID(),
        from: sweep ? 'acct-merchant' : `acct-${i % 8_000}`,
        to: sweep ? 'acct-settlement' : 'acct-merchant',
        amount: sweep ? 49_000_000n : BigInt(10_000 + Math.floor(rnd() * 900_000)),
        atMs: t0 + i * STEP_MS,
      });
    }
    return edges;
  }
  const P = 8_000;
  const payees = Array.from({ length: P }, () =>
    Array.from({ length: 4 }, () => Math.floor(rnd() * P)),
  );
  for (let i = 0; i < edgesN; i += 1) {
    const from = i % P;
    let to = payees[from][Math.floor(rnd() * 4)];
    if (to === from) to = (to + 1) % P;
    edges.push({
      transferId: randomUUID(),
      from: `acct-${from}`,
      to: `acct-${to}`,
      amount: BigInt(10_000 + Math.floor(rnd() * 900_000)),
      atMs: t0 + i * STEP_MS,
    });
  }
  return edges;
}

async function timed<T>(fn: () => Promise<T>): Promise<{ ms: number; timedOut: boolean }> {
  const s = performance.now();
  try {
    await fn();
    return { ms: performance.now() - s, timedOut: false };
  } catch (error) {
    if (!isNeo4jTimeout(error)) throw error;
    return { ms: performance.now() - s, timedOut: true };
  }
}

function report(label: string, rows: { ms: number; timedOut: boolean }[]): void {
  const ms = rows.map(r => r.ms).sort((a, b) => a - b);
  console.log(
    `${shape} edges=${edgesN} ${label}: n=${rows.length} p50=${pct(ms, 50).toFixed(0)} ms p95=${pct(ms, 95).toFixed(0)} ms max=${ms[ms.length - 1].toFixed(0)} ms timedOut=${rows.filter(r => r.timedOut).length}`,
  );
}

async function main(): Promise<void> {
  const client = await Neo4jGraphClient.connect({
    uri: process.env.NEO4J_URI ?? 'bolt://localhost:7688',
    user: process.env.NEO4J_USER ?? 'neo4j',
    password: process.env.NEO4J_PASSWORD ?? 'neo4j_measure_only',
    readTimeoutMs: timeoutMs,
  });
  await ensureGraphSchema(client);
  await clearGraph(client);

  const t0 = Date.UTC(2026, 11, 4, 14);
  const edges = buildEdges(t0);
  const load = performance.now();
  await loadEdgesBatch(client, edges, 5_000);
  console.log(`${shape} edges=${edgesN} load: ${Math.round(performance.now() - load)} ms`);

  // Sample the LAST transfers: the ones the delayed loop and graph-sync meet when the graph is at its densest.
  const sample = edges.slice(-samplesN);
  const features: { ms: number; timedOut: boolean }[] = [];
  const alerts: { ms: number; timedOut: boolean }[] = [];
  for (const e of sample) {
    features.push(
      await timed(() => computeGraphFeaturesOne(client, e.transferId, e.atMs + MARK_24)),
    );
    alerts.push(await timed(() => detectNeo4jAlertsForTransfer(client, e.transferId)));
  }
  report(`features@24h (timeout ${timeoutMs} ms)`, features);
  report(`alert rules (timeout ${timeoutMs} ms)`, alerts);
  await client.close();
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
