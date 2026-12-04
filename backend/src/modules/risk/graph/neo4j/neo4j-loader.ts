import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import neo4j from 'neo4j-driver';
import { EDGES_HEADER, GraphCsvError } from '../graph-batch';
import type { GraphEdge } from '../graph-features';
import { toNeo4jSafeNumber, type GraphQueryRunner } from './neo4j-client';

export const DEFAULT_BATCH_SIZE = 2_000;
const CLEAR_BATCH_SIZE = 5_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const POSITIVE_INT = /^[1-9]\d*$/;
const NON_NEG_INT = /^(0|[1-9]\d*)$/;

/**
 * Idempotent batch upsert (plan §3 & §4.1).
 *
 * Only non-identifying columns enter Neo4j: `Account.id`, `SENT.transferId`, `SENT.amount` (integer
 * dong) and `SENT.at` (epoch ms). Running the same batch twice produces the exact same graph.
 */
export const MERGE_EDGES_CYPHER = `
UNWIND $rows AS row
MERGE (s:Account {id: row.from})
MERGE (r:Account {id: row.to})
MERGE (s)-[e:SENT {transferId: row.transferId}]->(r)
SET e.amount = row.amount, e.at = row.at
`.trim();

export const CLEAR_BATCH_CYPHER = `
MATCH (a:Account)
WITH a LIMIT $limit
DETACH DELETE a
RETURN count(a) AS deleted
`.trim();

export const COUNT_NODES_CYPHER = 'MATCH (a:Account) RETURN count(a) AS n';
export const COUNT_EDGES_CYPHER = 'MATCH ()-[r:SENT]->() RETURN count(r) AS n';

/** Keyset-paginated read from `v_graph_edges` (plan §4.1: never OFFSET). */
export const PG_RELOAD_PAGE_SQL = `
SELECT transfer_id, from_account, to_account, amount::text AS amount, at_ms::text AS at_ms
  FROM public.v_graph_edges
 WHERE ($1::bigint IS NULL OR (at_ms, transfer_id) > ($1::bigint, $2::uuid))
 ORDER BY at_ms ASC, transfer_id ASC
 LIMIT $3
`.trim();

export const PG_COUNT_EDGES_SQL = 'SELECT count(*)::text AS total FROM public.v_graph_edges';

export interface GraphCounts {
  readonly nodes: number;
  readonly edges: number;
}

export interface GraphLoadReport extends GraphCounts {
  readonly loaded: number;
  readonly batches: number;
}

export class GraphCountMismatchError extends Error {
  constructor(
    readonly expected: number,
    readonly actual: number,
  ) {
    super(`Graph edge count mismatch after load: expected ${expected}, got ${actual}`);
    this.name = 'GraphCountMismatchError';
  }
}

export type PostgresQueryFn = <T = Record<string, unknown>>(
  sql: string,
  params?: unknown[],
) => Promise<T[]>;

interface PgEdgeRow {
  transfer_id: string;
  from_account: string;
  to_account: string;
  amount: string;
  at_ms: string;
}

function assertBatchSize(batchSize: number): void {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 50_000) {
    throw new Error('batchSize must be an integer between 1 and 50000');
  }
}

/** Converts edges into parameter rows with lossless 64-bit Neo4j integers. */
export function toMergeRows(edges: readonly GraphEdge[]): {
  transferId: string;
  from: string;
  to: string;
  amount: ReturnType<typeof neo4j.int>;
  at: ReturnType<typeof neo4j.int>;
}[] {
  return edges.map(edge => ({
    transferId: edge.transferId,
    from: edge.from,
    to: edge.to,
    amount: neo4j.int(edge.amount),
    at: neo4j.int(edge.atMs),
  }));
}

/** Upserts a list of edges in bounded batches via `UNWIND` + `MERGE`. */
export async function loadEdgesBatch(
  client: GraphQueryRunner,
  edges: readonly GraphEdge[],
  batchSize = DEFAULT_BATCH_SIZE,
): Promise<{ loaded: number; batches: number }> {
  assertBatchSize(batchSize);
  let batches = 0;
  for (let i = 0; i < edges.length; i += batchSize) {
    const slice = edges.slice(i, i + batchSize);
    await client.runWrite(MERGE_EDGES_CYPHER, { rows: toMergeRows(slice) });
    batches += 1;
  }
  return { loaded: edges.length, batches };
}

/** Deletes all Account nodes and their SENT edges in bounded batches. */
export async function clearGraph(
  client: GraphQueryRunner,
  batchSize = CLEAR_BATCH_SIZE,
): Promise<number> {
  assertBatchSize(batchSize);
  let total = 0;
  for (;;) {
    const result = await client.runWrite(CLEAR_BATCH_CYPHER, { limit: neo4j.int(batchSize) });
    const deleted = toNeo4jSafeNumber(result.records[0]?.get('deleted') ?? 0);
    total += deleted;
    if (deleted < batchSize) break;
  }
  return total;
}

/** Counts `:Account` nodes and `:SENT` relationships in Neo4j. */
export async function countGraph(client: GraphQueryRunner): Promise<GraphCounts> {
  const [nodesRes, edgesRes] = await Promise.all([
    client.runRead(COUNT_NODES_CYPHER),
    client.runRead(COUNT_EDGES_CYPHER),
  ]);
  return {
    nodes: toNeo4jSafeNumber(nodesRes.records[0]?.get('n') ?? 0),
    edges: toNeo4jSafeNumber(edgesRes.records[0]?.get('n') ?? 0),
  };
}

function parseEdgeLine(line: string, lineNumber: number): GraphEdge {
  const cells = line.split(',');
  const [transferId, from, to, amount, atMs] = cells;
  if (
    cells.length !== 5 ||
    !UUID.test(transferId) ||
    !UUID.test(from) ||
    !UUID.test(to) ||
    from === to ||
    !POSITIVE_INT.test(amount) ||
    !NON_NEG_INT.test(atMs)
  ) {
    throw new GraphCsvError(`edges.csv: line ${lineNumber} is not an edge`);
  }
  const at = Number(atMs);
  if (!Number.isSafeInteger(at)) {
    throw new GraphCsvError(`edges.csv: line ${lineNumber} has an out-of-range timestamp`);
  }
  return { transferId, from, to, amount: BigInt(amount), atMs: at };
}

export interface LoadCsvOptions {
  readonly batchSize?: number;
  readonly clear?: boolean;
  /** Default true: verifies Neo4j edge count equals rows loaded from the CSV. */
  readonly verifyCount?: boolean;
}

/**
 * Streams `edges.csv` line-by-line into Neo4j in batches (plan §4.1). Handles multi-hundred-MB
 * files with constant memory and checks the resulting edge count against the CSV row count.
 */
export async function loadEdgesCsv(
  client: GraphQueryRunner,
  csvPath: string,
  options: LoadCsvOptions = {},
): Promise<GraphLoadReport> {
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  assertBatchSize(batchSize);
  if (options.clear) await clearGraph(client);

  const rl = createInterface({
    input: createReadStream(csvPath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });

  let lineNumber = 0;
  let loaded = 0;
  let batches = 0;
  let buffer: GraphEdge[] = [];

  for await (const rawLine of rl) {
    lineNumber += 1;
    if (lineNumber === 1) {
      if (rawLine !== EDGES_HEADER) {
        throw new GraphCsvError(`edges.csv: the first line must be "${EDGES_HEADER}"`);
      }
      continue;
    }
    if (rawLine === '') continue;
    buffer.push(parseEdgeLine(rawLine, lineNumber));
    if (buffer.length >= batchSize) {
      await client.runWrite(MERGE_EDGES_CYPHER, { rows: toMergeRows(buffer) });
      loaded += buffer.length;
      batches += 1;
      buffer = [];
    }
  }
  if (lineNumber === 0) {
    throw new GraphCsvError(`edges.csv: the first line must be "${EDGES_HEADER}"`);
  }
  if (buffer.length > 0) {
    await client.runWrite(MERGE_EDGES_CYPHER, { rows: toMergeRows(buffer) });
    loaded += buffer.length;
    batches += 1;
  }

  const counts = await countGraph(client);
  if (options.verifyCount !== false && counts.edges !== loaded) {
    throw new GraphCountMismatchError(loaded, counts.edges);
  }
  return { loaded, batches, ...counts };
}

export interface ReloadPostgresOptions {
  readonly batchSize?: number;
  /** Default true: full rebuild starts from a clean graph before paging `v_graph_edges`. */
  readonly clear?: boolean;
}

/**
 * Full reload from PostgreSQL `v_graph_edges` using keyset pagination on `(at_ms, transfer_id)`
 * (plan §4.1: never OFFSET). After loading, compares Neo4j edge count against `v_graph_edges`.
 */
export async function reloadFromPostgres(
  client: GraphQueryRunner,
  pgQuery: PostgresQueryFn,
  options: ReloadPostgresOptions = {},
): Promise<GraphLoadReport> {
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  assertBatchSize(batchSize);
  if (options.clear !== false) await clearGraph(client);

  let cursorAtMs: string | null = null;
  let cursorTransferId: string | null = null;
  let loaded = 0;
  let batches = 0;

  for (;;) {
    const rows: PgEdgeRow[] = await pgQuery<PgEdgeRow>(PG_RELOAD_PAGE_SQL, [
      cursorAtMs,
      cursorTransferId,
      batchSize,
    ]);
    if (rows.length === 0) break;

    const edges: GraphEdge[] = rows.map(row => ({
      transferId: row.transfer_id,
      from: row.from_account,
      to: row.to_account,
      amount: BigInt(row.amount),
      atMs: Number(row.at_ms),
    }));
    await client.runWrite(MERGE_EDGES_CYPHER, { rows: toMergeRows(edges) });
    loaded += edges.length;
    batches += 1;

    const last = rows[rows.length - 1];
    cursorAtMs = last.at_ms;
    cursorTransferId = last.transfer_id;
    if (rows.length < batchSize) break;
  }

  const [{ total }] = await pgQuery<{ total: string }>(PG_COUNT_EDGES_SQL);
  const expected = Number(total);
  const counts = await countGraph(client);
  if (counts.edges !== expected) {
    throw new GraphCountMismatchError(expected, counts.edges);
  }
  return { loaded, batches, ...counts };
}

/**
 * Adds every edge of `v_graph_edges` the graph lacks (a restarted Neo4j without a volume, copies the
 * relay could not send). A count that differs afterwards is normal here: transfers keep arriving, and
 * edges of an account that became a fund stay in the graph but left the view.
 */
export async function refillGraph(
  client: GraphQueryRunner,
  pgQuery: PostgresQueryFn,
): Promise<void> {
  try {
    await reloadFromPostgres(client, pgQuery, { clear: false });
  } catch (error) {
    if (!(error instanceof GraphCountMismatchError)) throw error;
  }
}
