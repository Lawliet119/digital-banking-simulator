import { resolve } from 'node:path';
import '../config/env.bootstrap';
import { Neo4jGraphClient } from '../modules/risk/graph/neo4j/neo4j-client';
import {
  DEFAULT_QUERY_BATCH_SIZE,
  runNeo4jBatchFiles,
} from '../modules/risk/graph/neo4j/neo4j-features';

const USAGE =
  'Usage: graph-features --queries <queries.csv> --output <features.csv> [--batch-size <n>]';

export interface GraphFeaturesCliOptions {
  readonly queriesPath: string;
  readonly outputPath: string;
  readonly batchSize: number;
}

export function parseGraphFeaturesArgs(args: readonly string[]): GraphFeaturesCliOptions {
  let queries: string | undefined;
  let output: string | undefined;
  let batchSize = DEFAULT_QUERY_BATCH_SIZE;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--queries') {
      queries = args[++i];
      if (!queries) throw new Error(`Missing value for --queries. ${USAGE}`);
    } else if (arg === '--output') {
      output = args[++i];
      if (!output) throw new Error(`Missing value for --output. ${USAGE}`);
    } else if (arg === '--batch-size') {
      const raw = args[++i];
      if (!raw || !/^[1-9]\d*$/.test(raw)) {
        throw new Error('Invalid --batch-size: must be a positive integer');
      }
      batchSize = Number(raw);
    } else {
      throw new Error(`Unknown option '${arg}'. ${USAGE}`);
    }
  }

  if (!queries) throw new Error(`Missing required option: --queries <path>. ${USAGE}`);
  if (!output) throw new Error(`Missing required option: --output <path>. ${USAGE}`);

  return {
    queriesPath: resolve(process.cwd(), queries),
    outputPath: resolve(process.cwd(), output),
    batchSize,
  };
}

export async function runGraphFeaturesCli(
  args: readonly string[],
): Promise<{ rows: number; batches: number; throughput: number }> {
  const opts = parseGraphFeaturesArgs(args);
  const uri = process.env.NEO4J_URI;
  const user = process.env.NEO4J_USER || 'neo4j';
  const password = process.env.NEO4J_PASSWORD;
  const database = process.env.NEO4J_DATABASE || 'neo4j';

  if (!uri || !password) {
    throw new Error('NEO4J_URI and NEO4J_PASSWORD must be set');
  }

  const start = performance.now();
  const client = await Neo4jGraphClient.connect({ uri, user, password, database });
  try {
    const result = await runNeo4jBatchFiles(
      client,
      opts.queriesPath,
      opts.outputPath,
      opts.batchSize,
    );
    const seconds = (performance.now() - start) / 1000;
    const throughput = seconds > 0 ? result.rows / seconds : 0;
    console.log(
      `[graph-features] Computed ${result.rows} rows in ${result.batches} batch(es) ` +
        `(${seconds.toFixed(2)}s, ${throughput.toFixed(1)} tx/s) -> ${opts.outputPath}`,
    );
    return { ...result, throughput };
  } finally {
    await client.close();
  }
}

if (require.main === module) {
  void runGraphFeaturesCli(process.argv.slice(2)).catch(error => {
    console.error(`[graph-features] Error: ${(error as Error).message}`);
    process.exitCode = 1;
  });
}
