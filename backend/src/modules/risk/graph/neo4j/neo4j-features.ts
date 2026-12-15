import { createReadStream, createWriteStream } from 'node:fs';
import { createInterface } from 'node:readline';
import neo4j from 'neo4j-driver';
import {
  FEATURES_HEADER,
  GraphCsvError,
  QUERIES_HEADER,
  featureRow,
  type GraphQuery,
} from '../graph-batch';
import { GraphAsOfError, NOT_IN_GRAPH, WINDOW_MS, type GraphFeatures } from '../graph-features';
import { toNeo4jSafeNumber, type GraphQueryRunner } from './neo4j-client';

export const DEFAULT_QUERY_BATCH_SIZE = 200;
const DAY_MS = 24 * 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NON_NEG_INT = /^(0|[1-9]\d*)$/;

/**
 * Computes all 5 graph features (plan §5) for a batch of `(transferId, asOf)` queries in one
 * Cypher round-trip, strictly respecting:
 * - total edge order `(at, transferId)`
 * - temporal cutoff `at <= asOf` (zero future leakage)
 * - 7-day window `W = (X, min(asOf, t + 7d)]`
 * - exact integer 1% check `100 * |amount - a| <= a`
 * - `asOf < x.at` flagged via `asOfInvalid` so the caller throws `GraphAsOfError`
 */
export const NEO4J_FEATURES_BATCH_CYPHER = `
UNWIND $queries AS q
WITH q.idx AS idx, q.transferId AS tid, q.asOf AS asOf
OPTIONAL MATCH (s:Account)-[x:SENT {transferId: tid}]->(r:Account)
WITH idx, x, s, r, asOf,
     CASE
       WHEN x IS NULL THEN NULL
       WHEN asOf < x.at + $windowMs THEN asOf
       ELSE x.at + $windowMs
     END AS windowEnd
CALL {
  WITH x, r, windowEnd, asOf
  OPTIONAL MATCH (r)-[o:SENT]->(:Account)
  WHERE x IS NOT NULL AND asOf >= x.at
    AND o.at <= windowEnd
    AND (o.at > x.at OR (o.at = x.at AND o.transferId > x.transferId))
  WITH x, o ORDER BY o.at ASC, o.transferId ASC
  WITH x, collect(o) AS outs
  RETURN CASE WHEN size(outs) = 0 THEN -1 ELSE (outs[0].at - x.at) / 60000 END AS dwellTimeMin,
         CASE WHEN any(e IN outs WHERE
           abs(e.amount - x.amount) <= x.amount / 100 + 1
           AND 100 * abs(e.amount - x.amount) <= x.amount
         ) THEN 1 ELSE 0 END AS forwardedAmountMatch
}
CALL {
  WITH x, s, r, windowEnd, asOf
  OPTIONAL MATCH p = (r)-[:SENT*1..5]->(s)
  WHERE x IS NOT NULL AND asOf >= x.at
    AND ALL(e IN relationships(p) WHERE e.at <= windowEnd)
    AND (relationships(p)[0].at > x.at
         OR (relationships(p)[0].at = x.at AND relationships(p)[0].transferId > x.transferId))
    AND ALL(i IN range(0, size(relationships(p)) - 2) WHERE
         relationships(p)[i+1].at > relationships(p)[i].at
         OR (relationships(p)[i+1].at = relationships(p)[i].at
             AND relationships(p)[i+1].transferId > relationships(p)[i].transferId))
  RETURN coalesce(min(length(p)) + 1, 0) AS cycleLength
}
CALL {
  WITH x, s, asOf
  OPTIONAL MATCH (s)-[a:SENT]->(m:Account)
  WHERE x IS NOT NULL AND asOf >= x.at
    AND a.at >= x.at - $dayMs
    AND (a.at < x.at OR (a.at = x.at AND a.transferId <= x.transferId))
    AND m <> s
  WITH x, s, asOf, m, collect(a) AS ins
  // One expansion of the outgoing edges of each M, not one per S -> M edge (BL-458, measured 2026-12-05:
  // with one edge per transfer the planner range-scanned every edge after a.at for each of them, 200 M db hits
  // for 20,000 parallel edges between two accounts). "b.at + 0" keeps that range index out of the plan.
  OPTIONAL MATCH (m)-[b:SENT]->(d:Account)
  WHERE x IS NOT NULL AND asOf >= x.at
    AND m IS NOT NULL
    AND d <> s AND d <> m
    AND b.at + 0 <= asOf
    AND any(a IN ins WHERE
      b.at <= a.at + $dayMs
      AND (b.at > a.at OR (b.at = a.at AND b.transferId > a.transferId)))
  WITH d, count(DISTINCT CASE WHEN d IS NOT NULL THEN m ELSE NULL END) AS mules
  WITH coalesce(max(mules), 0) AS best
  RETURN CASE WHEN best >= 2 THEN best ELSE 0 END AS parallelMuleCount
}
CALL {
  WITH x, r, windowEnd, asOf
  OPTIONAL MATCH p = (r)-[:SENT*1..3]->(z:Account)
  WHERE x IS NOT NULL AND asOf >= x.at
    AND z <> r
    AND ALL(e IN relationships(p) WHERE e.at <= windowEnd)
    AND (relationships(p)[0].at > x.at
         OR (relationships(p)[0].at = x.at AND relationships(p)[0].transferId > x.transferId))
    AND ALL(i IN range(0, size(relationships(p)) - 2) WHERE
         relationships(p)[i+1].at > relationships(p)[i].at
         OR (relationships(p)[i+1].at = relationships(p)[i].at
             AND relationships(p)[i+1].transferId > relationships(p)[i].transferId))
  RETURN count(DISTINCT z) AS receiverOnwardReach7d
}
RETURN idx,
       x IS NOT NULL AS inGraph,
       (x IS NOT NULL AND asOf < x.at) AS asOfInvalid,
       cycleLength,
       parallelMuleCount,
       dwellTimeMin,
       forwardedAmountMatch,
       receiverOnwardReach7d
ORDER BY idx ASC
`.trim();

function assertBatchSize(batchSize: number): void {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 10_000) {
    throw new Error('batchSize must be an integer between 1 and 10000');
  }
}

/** Computes all 5 graph features for a batch of queries, preserving exact input order. */
export async function computeGraphFeaturesBatch(
  client: GraphQueryRunner,
  queries: readonly GraphQuery[],
  batchSize = DEFAULT_QUERY_BATCH_SIZE,
): Promise<GraphFeatures[]> {
  assertBatchSize(batchSize);
  const results: GraphFeatures[] = [];

  for (let offset = 0; offset < queries.length; offset += batchSize) {
    const slice = queries.slice(offset, offset + batchSize);
    const paramRows = slice.map((query, idx) => {
      if (!Number.isSafeInteger(query.asOfMs) || query.asOfMs < 0) {
        throw new GraphAsOfError();
      }
      return {
        idx: neo4j.int(idx),
        transferId: query.transferId,
        asOf: neo4j.int(query.asOfMs),
      };
    });

    const response = await client.runRead(NEO4J_FEATURES_BATCH_CYPHER, {
      queries: paramRows,
      windowMs: neo4j.int(WINDOW_MS),
      dayMs: neo4j.int(DAY_MS),
    });

    if (response.records.length !== slice.length) {
      throw new Error(
        `Neo4j feature batch returned ${response.records.length} row(s) for ${slice.length} queries`,
      );
    }

    for (const record of response.records) {
      if (record.get('asOfInvalid') === true) {
        throw new GraphAsOfError();
      }
      if (record.get('inGraph') !== true) {
        results.push(NOT_IN_GRAPH);
        continue;
      }
      const forwarded = toNeo4jSafeNumber(record.get('forwardedAmountMatch'));
      results.push({
        inGraph: true,
        cycleLength: toNeo4jSafeNumber(record.get('cycleLength')),
        parallelMuleCount: toNeo4jSafeNumber(record.get('parallelMuleCount')),
        dwellTimeMin: toNeo4jSafeNumber(record.get('dwellTimeMin')),
        forwardedAmountMatch: forwarded === 1 ? 1 : 0,
        receiverOnwardReach7d: toNeo4jSafeNumber(record.get('receiverOnwardReach7d')),
      });
    }
  }

  return results;
}

/** Computes all 5 graph features for a single transfer at `asOfMs`. */
export async function computeGraphFeaturesOne(
  client: GraphQueryRunner,
  transferId: string,
  asOfMs: number,
): Promise<GraphFeatures> {
  const [features] = await computeGraphFeaturesBatch(client, [{ transferId, asOfMs }], 1);
  return features;
}

/** Batch mode (plan §6.1): returns `features.csv` text, byte-identical to G0's `runBatch`. */
export async function runNeo4jBatchCsv(
  client: GraphQueryRunner,
  queries: readonly GraphQuery[],
  batchSize = DEFAULT_QUERY_BATCH_SIZE,
): Promise<string> {
  const features = await computeGraphFeaturesBatch(client, queries, batchSize);
  const rows = queries.map((query, index) => featureRow(query, features[index]));
  return [FEATURES_HEADER, ...rows].join('\n') + '\n';
}

function parseQueryLine(line: string, lineNumber: number): GraphQuery {
  const cells = line.split(',');
  if (cells.length !== 2 || !UUID.test(cells[0]) || !NON_NEG_INT.test(cells[1])) {
    throw new GraphCsvError(`queries.csv: line ${lineNumber} is not a query`);
  }
  const asOfMs = Number(cells[1]);
  if (!Number.isSafeInteger(asOfMs)) {
    throw new GraphCsvError(`queries.csv: line ${lineNumber} has an out-of-range timestamp`);
  }
  return { transferId: cells[0], asOfMs };
}

async function writeChunk(
  stream: ReturnType<typeof createWriteStream>,
  text: string,
): Promise<void> {
  if (!stream.write(text)) {
    await new Promise<void>((resolve, reject) => {
      stream.once('drain', resolve);
      stream.once('error', reject);
    });
  }
}

/**
 * Streaming file-to-file batch runner (`queries.csv` → `features.csv`, plan §6.1). Handles large
 * query files with bounded memory and produces deterministic output in the exact input order.
 */
export async function runNeo4jBatchFiles(
  client: GraphQueryRunner,
  queriesPath: string,
  outputPath: string,
  batchSize = DEFAULT_QUERY_BATCH_SIZE,
): Promise<{ rows: number; batches: number }> {
  assertBatchSize(batchSize);

  const rl = createInterface({
    input: createReadStream(queriesPath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });
  const out = createWriteStream(outputPath, { encoding: 'utf8' });

  let lineNumber = 0;
  let rows = 0;
  let batches = 0;
  let buffer: GraphQuery[] = [];

  try {
    await writeChunk(out, `${FEATURES_HEADER}\n`);

    for await (const rawLine of rl) {
      lineNumber += 1;
      if (lineNumber === 1) {
        if (rawLine !== QUERIES_HEADER) {
          throw new GraphCsvError(`queries.csv: the first line must be "${QUERIES_HEADER}"`);
        }
        continue;
      }
      if (rawLine === '') continue;
      buffer.push(parseQueryLine(rawLine, lineNumber));
      if (buffer.length >= batchSize) {
        const computed = await computeGraphFeaturesBatch(client, buffer, batchSize);
        const text = buffer.map((q, i) => featureRow(q, computed[i])).join('\n') + '\n';
        await writeChunk(out, text);
        rows += buffer.length;
        batches += 1;
        buffer = [];
      }
    }

    if (lineNumber === 0) {
      throw new GraphCsvError(`queries.csv: the first line must be "${QUERIES_HEADER}"`);
    }

    if (buffer.length > 0) {
      const computed = await computeGraphFeaturesBatch(client, buffer, batchSize);
      const text = buffer.map((q, i) => featureRow(q, computed[i])).join('\n') + '\n';
      await writeChunk(out, text);
      rows += buffer.length;
      batches += 1;
    }

    await new Promise<void>((resolve, reject) => {
      out.end(() => resolve());
      out.once('error', reject);
    });
    return { rows, batches };
  } catch (error) {
    out.destroy();
    throw error;
  }
}
