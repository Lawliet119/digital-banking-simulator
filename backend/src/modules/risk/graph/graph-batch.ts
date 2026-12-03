import { GraphIndex, NOT_IN_GRAPH, type GraphEdge, type GraphFeatures } from './graph-features';

/** The columns of `edges.csv`: exactly the columns of the view `v_graph_edges`, no label, no customer. */
export const EDGES_HEADER = 'transfer_id,from_account,to_account,amount,at_ms';
/** The columns of `queries.csv`. */
export const QUERIES_HEADER = 'transfer_id,as_of_ms';
/** The columns of `features.csv`, in this order, one row per query row, in the order of the queries. */
export const FEATURES_HEADER =
  'transfer_id,as_of_ms,in_graph,cycle_length,parallel_mule_count,dwell_time_min,forwarded_amount_match,receiver_onward_reach_7d';

export interface GraphQuery {
  readonly transferId: string;
  readonly asOfMs: number;
}

export class GraphCsvError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GraphCsvError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INTEGER = /^(0|[1-9]\d*)$/;

function lines(text: string, header: string, what: string): string[] {
  const rows = text.split(/\r?\n/);
  if (rows[rows.length - 1] === '') rows.pop();
  if (rows[0] !== header) throw new GraphCsvError(`${what}: the first line must be "${header}"`);
  return rows.slice(1);
}

export function parseEdgesCsv(text: string): GraphEdge[] {
  return lines(text, EDGES_HEADER, 'edges.csv').map((row, index) => {
    const cells = row.split(',');
    const [transferId, from, to, amount, atMs] = cells;
    if (
      cells.length !== 5 ||
      !UUID.test(transferId) ||
      !UUID.test(from) ||
      !UUID.test(to) ||
      !INTEGER.test(amount) ||
      !INTEGER.test(atMs)
    ) {
      throw new GraphCsvError(`edges.csv: line ${index + 2} is not an edge`);
    }
    return { transferId, from, to, amount: BigInt(amount), atMs: Number(atMs) };
  });
}

export function formatEdgesCsv(edges: readonly GraphEdge[]): string {
  const rows = edges.map(e => `${e.transferId},${e.from},${e.to},${e.amount},${e.atMs}`);
  return [EDGES_HEADER, ...rows].join('\n') + '\n';
}

export function parseQueriesCsv(text: string): GraphQuery[] {
  return lines(text, QUERIES_HEADER, 'queries.csv').map((row, index) => {
    const cells = row.split(',');
    if (cells.length !== 2 || !UUID.test(cells[0]) || !INTEGER.test(cells[1])) {
      throw new GraphCsvError(`queries.csv: line ${index + 2} is not a query`);
    }
    return { transferId: cells[0], asOfMs: Number(cells[1]) };
  });
}

export function formatQueriesCsv(queries: readonly GraphQuery[]): string {
  return [QUERIES_HEADER, ...queries.map(q => `${q.transferId},${q.asOfMs}`)].join('\n') + '\n';
}

export function featureRow(query: GraphQuery, f: GraphFeatures): string {
  return [
    query.transferId,
    query.asOfMs,
    f.inGraph ? 1 : 0,
    f.cycleLength,
    f.parallelMuleCount,
    f.dwellTimeMin,
    f.forwardedAmountMatch,
    f.receiverOnwardReach7d,
  ].join(',');
}

/**
 * Batch mode (plan 6.1): one row of `features.csv` for each row of `queries.csv`, same order. A
 * transfer that is not in the graph gets `in_graph = 0` and the missing values, never an error. An
 * `as_of_ms` earlier than the transfer stops the run (`GraphAsOfError`): the answer would be a guess.
 * The same input gives the same bytes.
 */
export function runBatch(index: GraphIndex, queries: readonly GraphQuery[]): string {
  const rows = queries.map(query =>
    featureRow(
      query,
      index.edge(query.transferId) ? index.features(query.transferId, query.asOfMs) : NOT_IN_GRAPH,
    ),
  );
  return [FEATURES_HEADER, ...rows].join('\n') + '\n';
}
