import { resolve } from 'node:path';
import { DataSource } from 'typeorm';
import '../config/env.bootstrap';
import { buildSslOptions } from '../database/pg-ssl';
import { Neo4jGraphClient } from '../modules/risk/graph/neo4j/neo4j-client';
import {
  DEFAULT_BATCH_SIZE,
  loadEdgesCsv,
  reloadFromPostgres,
  type GraphLoadReport,
} from '../modules/risk/graph/neo4j/neo4j-loader';
import { ensureGraphSchema } from '../modules/risk/graph/neo4j/neo4j-schema';

const USAGE =
  'Usage: graph-load (--csv <edges.csv> | --reload) [--batch-size <n>] [--clear | --no-clear]';

export interface GraphLoadCliOptions {
  readonly mode: 'csv' | 'reload';
  readonly csvPath?: string;
  readonly batchSize: number;
  readonly clear: boolean;
}

export function parseGraphLoadArgs(args: readonly string[]): GraphLoadCliOptions {
  let mode: 'csv' | 'reload' | undefined;
  let csvPath: string | undefined;
  let batchSize = DEFAULT_BATCH_SIZE;
  let clear: boolean | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--csv') {
      if (mode) throw new Error(`Choose either --csv or --reload, not both. ${USAGE}`);
      mode = 'csv';
      csvPath = args[++i];
      if (!csvPath) throw new Error(`Missing value for --csv. ${USAGE}`);
    } else if (arg === '--reload') {
      if (mode) throw new Error(`Choose either --csv or --reload, not both. ${USAGE}`);
      mode = 'reload';
    } else if (arg === '--batch-size') {
      const raw = args[++i];
      if (!raw || !/^[1-9]\d*$/.test(raw)) {
        throw new Error('Invalid --batch-size: must be a positive integer');
      }
      batchSize = Number(raw);
    } else if (arg === '--clear') {
      clear = true;
    } else if (arg === '--no-clear') {
      clear = false;
    } else {
      throw new Error(`Unknown option '${arg}'. ${USAGE}`);
    }
  }

  if (!mode) throw new Error(`Missing required mode: --csv <path> or --reload. ${USAGE}`);
  return {
    mode,
    csvPath: csvPath ? resolve(process.cwd(), csvPath) : undefined,
    batchSize,
    clear: clear ?? mode === 'reload',
  };
}

export async function runGraphLoad(args: readonly string[]): Promise<GraphLoadReport> {
  const opts = parseGraphLoadArgs(args);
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
    await ensureGraphSchema(client);
    let report: GraphLoadReport;
    if (opts.mode === 'csv') {
      report = await loadEdgesCsv(client, opts.csvPath!, {
        batchSize: opts.batchSize,
        clear: opts.clear,
      });
    } else {
      const dbUrl = process.env.DATABASE_URL;
      if (!dbUrl) throw new Error('DATABASE_URL must be set for --reload');
      const pg = await new DataSource({
        type: 'postgres',
        url: dbUrl,
        ssl: buildSslOptions({
          enabled: process.env.DATABASE_SSL === 'true',
          caPath: process.env.DATABASE_SSL_CA_PATH,
        }),
      }).initialize();
      try {
        report = await reloadFromPostgres(client, (sql, params) => pg.query(sql, params), {
          batchSize: opts.batchSize,
          clear: opts.clear,
        });
      } finally {
        await pg.destroy();
      }
    }
    const elapsed = ((performance.now() - start) / 1000).toFixed(2);
    console.log(
      `[graph-load] Loaded ${report.loaded} edges in ${report.batches} batch(es) (${elapsed}s): ` +
        `${report.nodes} nodes, ${report.edges} edges in Neo4j`,
    );
    return report;
  } finally {
    await client.close();
  }
}

if (require.main === module) {
  void runGraphLoad(process.argv.slice(2)).catch(error => {
    console.error(`[graph-load] Error: ${(error as Error).message}`);
    process.exitCode = 1;
  });
}
