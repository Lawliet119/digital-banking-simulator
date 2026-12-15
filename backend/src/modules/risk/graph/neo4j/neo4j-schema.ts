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

async function execSchema(
  client: SchemaRunner | GraphQueryRunner,
  statement: string,
): Promise<void> {
  if ('runSchema' in client) {
    await client.runSchema(statement);
  } else {
    await client.runWrite(statement);
  }
}

function neo4jErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * Ensures every constraint and index of the graph model exists. Safe to run repeatedly.
 *
 * Self-heals an orphaned backing index left behind when a previous process was killed mid-DDL
 * (`Neo.ClientError.Schema.IndexWithNameAlreadyExists` on `CREATE CONSTRAINT <name> IF NOT EXISTS`):
 * drops the orphaned index of the same name and retries the constraint once.
 */
export async function ensureGraphSchema(client: SchemaRunner | GraphQueryRunner): Promise<void> {
  for (const statement of GRAPH_SCHEMA_STATEMENTS) {
    try {
      await execSchema(client, statement);
    } catch (error) {
      const code = neo4jErrorCode(error);
      const constraintMatch = /^CREATE CONSTRAINT ([a-z_][a-z0-9_]*) IF NOT EXISTS\b/i.exec(
        statement,
      );
      if (constraintMatch && code === 'Neo.ClientError.Schema.IndexWithNameAlreadyExists') {
        await execSchema(client, `DROP INDEX ${constraintMatch[1]} IF EXISTS`);
        await execSchema(client, statement);
        continue;
      }
      if (
        code === 'Neo.ClientError.Schema.EquivalentSchemaRuleAlreadyExists' ||
        code === 'Neo.ClientError.Schema.IndexWithNameAlreadyExists'
      ) {
        continue;
      }
      throw error;
    }
  }
}
