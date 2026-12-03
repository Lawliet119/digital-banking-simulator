import type { GraphQueryRunner } from './neo4j-client';

/**
 * Graph schema DDL (plan §3, step G1).
 *
 * - `Account.id` is unique (supported on both Neo4j 5 Community and Enterprise).
 * - `SENT.transferId` gets a range index (relationship property uniqueness constraints require
 *   Enterprise Edition; idempotency is enforced via `MERGE (s)-[e:SENT {transferId: row.transferId}]->(r)`
 *   backed by this index).
 * - `SENT.at` gets a range index for 7-day / 24-hour temporal window scans.
 *
 * Every statement uses `IF NOT EXISTS` so running schema setup repeatedly is safe.
 */
export const GRAPH_SCHEMA_STATEMENTS: readonly string[] = [
  'CREATE CONSTRAINT account_id_unique IF NOT EXISTS FOR (a:Account) REQUIRE a.id IS UNIQUE',
  'CREATE INDEX sent_transfer_id_idx IF NOT EXISTS FOR ()-[r:SENT]-() ON (r.transferId)',
  'CREATE INDEX sent_at_idx IF NOT EXISTS FOR ()-[r:SENT]-() ON (r.at)',
];

export interface SchemaRunner {
  runSchema(cypher: string): Promise<void>;
}

/** Ensures every constraint and index of the graph model exists. Safe to run repeatedly. */
export async function ensureGraphSchema(client: SchemaRunner | GraphQueryRunner): Promise<void> {
  for (const statement of GRAPH_SCHEMA_STATEMENTS) {
    if ('runSchema' in client) {
      await client.runSchema(statement);
    } else {
      await client.runWrite(statement);
    }
  }
}
