import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { exportGraphEdgesFile } from './export-graph-edges';
import {
  EDGES_HEADER,
  FEATURES_HEADER,
  GraphCsvError,
  QUERIES_HEADER,
  formatEdgesCsv,
  formatQueriesCsv,
  parseEdgesCsv,
  parseQueriesCsv,
  runBatch,
} from './graph-batch';
import { GraphAsOfError, GraphIndex } from './graph-features';
import { GRAPH_SAMPLE_CASES, allSampleEdges } from './graph-sample';

const INPUT_HEADER =
  'tx_id,occurred_at,from_account,to_account,from_customer,to_customer,amount,from_balance_before,from_account_created_at,to_account_created_at,is_fraud,scenario';
const row = (
  n: number,
  from: string,
  to: string,
  fromCustomer: string,
  toCustomer: string,
  at: string,
) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')},${at},${from},${to},${fromCustomer},${toCustomer},250000,9000000,2025-01-01T00:00:00.000Z,2025-01-01T00:00:00.000Z,1,LAYERING_CYCLE`;
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

describe('graph layer G0: the files of the contract', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dbs-graph-'));
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it('TC-G0-20 edges.csv has exactly the columns of the view, and nothing about a label, a scenario or a customer', async () => {
    expect(EDGES_HEADER).toBe('transfer_id,from_account,to_account,amount,at_ms');
    const input = join(dir, 'tune.csv');
    const output = join(dir, 'edges.csv');
    writeFileSync(
      input,
      [
        INPUT_HEADER,
        row(1, A, B, 'cust-1', 'cust-2', '2026-01-01T00:00:00.123Z'),
        row(2, B, A, 'cust-2', 'cust-1', '2026-01-01T01:00:00.000Z'),
      ].join('\n') + '\n',
    );
    const result = await exportGraphEdgesFile(input, output);
    expect(result.rows).toBe(2);
    const text = readFileSync(output, 'utf8');
    expect(text.split('\n')[0]).toBe(EDGES_HEADER);
    expect(text).not.toMatch(/cust-|LAYERING|is_fraud|,1,LAYER/);
    expect(parseEdgesCsv(text)).toEqual([
      {
        transferId: '00000000-0000-4000-8000-000000000001',
        from: A,
        to: B,
        amount: 250000n,
        atMs: Date.parse('2026-01-01T00:00:00.123Z'),
      },
      {
        transferId: '00000000-0000-4000-8000-000000000002',
        from: B,
        to: A,
        amount: 250000n,
        atMs: Date.parse('2026-01-01T01:00:00.000Z'),
      },
    ]);
  });

  it('TC-G0-21 a transfer between two accounts of one customer is left out and counted, a repeated transfer stops the export', async () => {
    const input = join(dir, 'tune.csv');
    const output = join(dir, 'edges.csv');
    writeFileSync(
      input,
      [
        INPUT_HEADER,
        row(1, A, B, 'cust-1', 'cust-1', '2026-01-01T00:00:00.000Z'), // two accounts of one customer
        row(2, A, B, 'cust-1', 'cust-2', '2026-01-01T00:00:01.000Z'),
      ].join('\n'),
    );
    const result = await exportGraphEdgesFile(input, output);
    expect(result).toEqual({ rows: 1, sameOwnerSkipped: 1 });
    expect(parseEdgesCsv(readFileSync(output, 'utf8')).map(e => e.transferId)).toEqual([
      '00000000-0000-4000-8000-000000000002',
    ]);
    writeFileSync(
      input,
      [
        INPUT_HEADER,
        row(1, A, B, 'cust-1', 'cust-2', '2026-01-01T00:00:00.000Z'),
        row(1, B, A, 'cust-2', 'cust-1', '2026-01-01T00:00:01.000Z'),
      ].join('\n'),
    );
    await expect(exportGraphEdgesFile(input, output)).rejects.toThrow(/duplicate transfer/);
  });

  it('TC-G0-24 batch mode: one output row per input row, same order, the plan columns; a transfer outside the graph is a row, not an error', () => {
    const index = new GraphIndex(allSampleEdges());
    const queries = GRAPH_SAMPLE_CASES.map(c => ({ transferId: c.transfer, asOfMs: c.asOfMs }));
    queries.splice(3, 0, { transferId: '00000000-0000-4000-8000-ffffffffffff', asOfMs: 5 });
    const text = runBatch(index, queries);
    const lines = text.trim().split('\n');
    expect(lines[0]).toBe(FEATURES_HEADER);
    expect(lines).toHaveLength(queries.length + 1);
    lines.slice(1).forEach((line, i) => {
      expect(line.split(',').slice(0, 2)).toEqual([
        queries[i].transferId,
        String(queries[i].asOfMs),
      ]);
    });
    expect(lines[4]).toBe('00000000-0000-4000-8000-ffffffffffff,5,0,0,0,-1,0,0');
  });

  it('TC-G0-25 batch mode: an as_of before the transfer stops the whole run', () => {
    const index = new GraphIndex(allSampleEdges());
    expect(() =>
      runBatch(index, [{ transferId: GRAPH_SAMPLE_CASES[0].transfer, asOfMs: 0 }]),
    ).toThrow(GraphAsOfError);
  });

  it('TC-G0-26 batch mode: the same input gives the same bytes, whatever order the edges came in', () => {
    const queries = GRAPH_SAMPLE_CASES.map(c => ({ transferId: c.transfer, asOfMs: c.asOfMs }));
    const edges = allSampleEdges();
    const first = runBatch(new GraphIndex(edges), queries);
    const second = runBatch(new GraphIndex([...edges].reverse()), queries);
    expect(second).toBe(first);
    expect(createHash('sha256').update(second).digest('hex')).toBe(
      createHash('sha256').update(first).digest('hex'),
    );
  });

  it('TC-G0-27 the CSV readers refuse a malformed line, naming the file and the line, never the content', () => {
    expect(() => parseEdgesCsv('wrong\n')).toThrow(GraphCsvError);
    expect(() => parseEdgesCsv(`${EDGES_HEADER}\nnot-a-uuid,x,y,1,2\n`)).toThrow(
      /edges\.csv: line 2/,
    );
    expect(() => parseQueriesCsv(`${QUERIES_HEADER}\n${A},abc\n`)).toThrow(/queries\.csv: line 2/);
    expect(() => parseQueriesCsv(`${QUERIES_HEADER}\n${A},007\n`)).toThrow(GraphCsvError);
    expect(() => parseEdgesCsv(`${EDGES_HEADER}\n${A},${A},${B},-5,1\n`)).toThrow(GraphCsvError);
  });

  it('TC-G0-28 the sample files round-trip: edges and queries written and read back are the same', () => {
    const edges = allSampleEdges();
    expect(parseEdgesCsv(formatEdgesCsv(edges))).toEqual(edges);
    const queries = GRAPH_SAMPLE_CASES.map(c => ({ transferId: c.transfer, asOfMs: c.asOfMs }));
    expect(parseQueriesCsv(formatQueriesCsv(queries))).toEqual(queries);
  });
});
