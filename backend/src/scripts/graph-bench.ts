import { createReadStream } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import '../config/env.bootstrap';
import { EDGES_HEADER, type GraphQuery } from '../modules/risk/graph/graph-batch';
import { detectNeo4jAlerts } from '../modules/risk/graph/neo4j/neo4j-alerts';
import { Neo4jGraphClient } from '../modules/risk/graph/neo4j/neo4j-client';
import {
  DEFAULT_QUERY_BATCH_SIZE,
  computeGraphFeaturesBatch,
} from '../modules/risk/graph/neo4j/neo4j-features';

const DAY_MS = 24 * 60 * 60 * 1000;
const TARGET_TX_PER_SEC = 100;
const USAGE =
  'Usage: graph-bench --edges <edges.csv> [--samples <n>] [--batch-size <n>] [--alerts]';

export interface GraphBenchOptions {
  readonly edgesPath: string;
  readonly samples: number;
  readonly batchSize: number;
  readonly runAlerts: boolean;
}

export interface GraphBenchReport {
  readonly sampledQueries: number;
  readonly batchSize: number;
  readonly elapsedMs: number;
  readonly throughputTxPerSec: number;
  readonly meetsTarget100TxPerSec: boolean;
  readonly alertCounts?: Record<string, number>;
}

export function parseGraphBenchArgs(args: readonly string[]): GraphBenchOptions {
  let edges: string | undefined;
  let samples = 1_000;
  let batchSize = DEFAULT_QUERY_BATCH_SIZE;
  let runAlerts = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--edges') {
      edges = args[++i];
      if (!edges) throw new Error(`Missing value for --edges. ${USAGE}`);
    } else if (arg === '--samples') {
      const raw = args[++i];
      if (!raw || !/^[1-9]\d*$/.test(raw)) {
        throw new Error('Invalid --samples: must be a positive integer');
      }
      samples = Number(raw);
    } else if (arg === '--batch-size') {
      const raw = args[++i];
      if (!raw || !/^[1-9]\d*$/.test(raw)) {
        throw new Error('Invalid --batch-size: must be a positive integer');
      }
      batchSize = Number(raw);
    } else if (arg === '--alerts') {
      runAlerts = true;
    } else {
      throw new Error(`Unknown option '${arg}'. ${USAGE}`);
    }
  }

  if (!edges) throw new Error(`Missing required option: --edges <path>. ${USAGE}`);
  return {
    edgesPath: resolve(process.cwd(), edges),
    samples,
    batchSize,
    runAlerts,
  };
}

/** Reads up to `samples` edges from `edges.csv` (at `as_of = at_ms + 24h`). */
export async function sampleQueriesFromEdgesCsv(
  edgesPath: string,
  samples: number,
): Promise<GraphQuery[]> {
  const rl = createInterface({
    input: createReadStream(edgesPath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });
  const queries: GraphQuery[] = [];
  let lineNo = 0;
  for await (const line of rl) {
    lineNo += 1;
    if (lineNo === 1) {
      if (line !== EDGES_HEADER) throw new Error(`Invalid header in ${edgesPath}`);
      continue;
    }
    if (line === '') continue;
    const cells = line.split(',');
    queries.push({ transferId: cells[0], asOfMs: Number(cells[4]) + DAY_MS });
    if (queries.length >= samples) break;
  }
  rl.close();
  return queries;
}

export async function runGraphBench(args: readonly string[]): Promise<GraphBenchReport> {
  const opts = parseGraphBenchArgs(args);
  const uri = process.env.NEO4J_URI;
  const user = process.env.NEO4J_USER || 'neo4j';
  const password = process.env.NEO4J_PASSWORD;
  const database = process.env.NEO4J_DATABASE || 'neo4j';

  if (!uri || !password) throw new Error('NEO4J_URI and NEO4J_PASSWORD must be set');

  const queries = await sampleQueriesFromEdgesCsv(opts.edgesPath, opts.samples);
  const client = await Neo4jGraphClient.connect({ uri, user, password, database });
  try {
    const start = performance.now();
    await computeGraphFeaturesBatch(client, queries, opts.batchSize);
    const elapsedMs = performance.now() - start;
    const throughputTxPerSec = elapsedMs > 0 ? (queries.length * 1000) / elapsedMs : 0;

    let alertCounts: Record<string, number> | undefined;
    if (opts.runAlerts) {
      const alerts = await detectNeo4jAlerts(client);
      alertCounts = { LAYERING_CYCLE: 0, SMURF_GATHER: 0, PASS_THROUGH: 0 };
      for (const a of alerts) alertCounts[a.pattern] = (alertCounts[a.pattern] ?? 0) + 1;
    }

    const report: GraphBenchReport = {
      sampledQueries: queries.length,
      batchSize: opts.batchSize,
      elapsedMs: Number(elapsedMs.toFixed(1)),
      throughputTxPerSec: Number(throughputTxPerSec.toFixed(1)),
      meetsTarget100TxPerSec: throughputTxPerSec >= TARGET_TX_PER_SEC,
      ...(alertCounts ? { alertCounts } : {}),
    };
    console.log(JSON.stringify(report, null, 2));
    return report;
  } finally {
    await client.close();
  }
}

if (require.main === module) {
  void runGraphBench(process.argv.slice(2)).catch(error => {
    console.error(`[graph-bench] Error: ${(error as Error).message}`);
    process.exitCode = 1;
  });
}
