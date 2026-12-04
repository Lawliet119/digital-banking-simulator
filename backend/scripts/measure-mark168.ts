/**
 * ML M9: p95 of the Neo4j feature query at the 24-hour and 168-hour marks (no test framework).
 *
 *   NEO4J_URI=bolt://localhost:7688 NEO4J_PASSWORD=... npx ts-node -T scripts/measure-mark168.ts [edges] [accounts] [samples]
 *
 * Builds a synthetic graph in an EMPTY Neo4j (it clears the graph first, so never aim it at a database
 * you need): random transfers over 9 days, a few planted cycles and fan-outs. Every sampled transfer is
 * old enough for both marks, and is scored one query at a time, as the worker does.
 */
import { performance } from 'node:perf_hooks';
import { randomUUID } from 'node:crypto';
import type { GraphEdge } from '../src/modules/risk/graph/graph-features';
import { Neo4jGraphClient } from '../src/modules/risk/graph/neo4j/neo4j-client';
import { computeGraphFeaturesOne } from '../src/modules/risk/graph/neo4j/neo4j-features';
import { clearGraph, loadEdgesBatch } from '../src/modules/risk/graph/neo4j/neo4j-loader';
import { ensureGraphSchema } from '../src/modules/risk/graph/neo4j/neo4j-schema';

const HOUR = 3_600_000;
const edgesN = Number(process.argv[2] ?? 300_000);
const accountsN = Number(process.argv[3] ?? 50_000);
const samplesN = Number(process.argv[4] ?? 200);

let seed = 20261205;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
const acct = (i: number) => `acct-${i}`;
const pct = (xs: number[], p: number) => xs[Math.min(xs.length - 1, Math.ceil((p / 100) * xs.length) - 1)];

async function main(): Promise<void> {
  const client = await Neo4jGraphClient.connect({
    uri: process.env.NEO4J_URI ?? 'bolt://localhost:7688',
    user: process.env.NEO4J_USER ?? 'neo4j',
    password: process.env.NEO4J_PASSWORD ?? 'neo4j_measure_only',
  });
  await ensureGraphSchema(client);
  await clearGraph(client);

  const t0 = Date.UTC(2026, 11, 1);
  const edges: GraphEdge[] = [];
  for (let i = 0; i < edgesN; i += 1) {
    const from = Math.floor(rnd() * accountsN);
    let to = Math.floor(rnd() * accountsN);
    if (to === from) to = (to + 1) % accountsN;
    edges.push({
      transferId: randomUUID(),
      from: acct(from),
      to: acct(to),
      amount: BigInt(100_000 + Math.floor(rnd() * 5_000_000)),
      atMs: t0 + Math.floor(rnd() * 9 * 24 * HOUR),
    });
  }
  // Planted: 3-account cycles and fan-outs, so some queries have real work to do.
  for (let k = 0; k < 50; k += 1) {
    const a = accountsN + k * 3;
    const at = t0 + Math.floor(rnd() * 24 * HOUR);
    for (const [i, [f, t]] of [[0, 1], [1, 2], [2, 0]].entries()) {
      edges.push({
        transferId: randomUUID(),
        from: acct(a + f),
        to: acct(a + t),
        amount: 1_000_000n,
        atMs: at + i * 600_000,
      });
    }
  }
  const started = performance.now();
  await loadEdgesBatch(client, edges, 5_000);
  console.log(`loaded ${edges.length} edges in ${Math.round(performance.now() - started)} ms`);

  // Transfers old enough for both marks: created in the first 2 days, as_of = at + mark <= t0 + 9 days.
  const pool = edges.filter(e => e.atMs < t0 + 2 * 24 * HOUR);
  const sample = Array.from({ length: Math.min(samplesN, pool.length) }, () => pool[Math.floor(rnd() * pool.length)]);

  for (const [label, mark] of [['24h', 24], ['168h', 168]] as const) {
    const ms: number[] = [];
    let cycles = 0;
    let reach = 0;
    for (const e of sample) {
      const s = performance.now();
      const f = await computeGraphFeaturesOne(client, e.transferId, e.atMs + mark * HOUR);
      ms.push(performance.now() - s);
      if (process.env.VERBOSE) console.log(`  ${label} ${(performance.now() - s).toFixed(0)} ms`);
      if (f.cycleLength > 0) cycles += 1;
      reach = Math.max(reach, f.receiverOnwardReach7d);
    }
    ms.sort((a, b) => a - b);
    console.log(
      `mark ${label}: n=${ms.length} p50=${pct(ms, 50).toFixed(0)} ms p95=${pct(ms, 95).toFixed(0)} ms p99=${pct(ms, 99).toFixed(0)} ms max=${ms[ms.length - 1].toFixed(0)} ms | cycles=${cycles} maxReach=${reach}`,
    );
  }
  await client.close();
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
