import neo4j, { type Driver, type QueryResult, type RecordShape } from 'neo4j-driver';

export interface Neo4jConnectionOptions {
  readonly uri: string;
  readonly user: string;
  readonly password: string;
  readonly database?: string;
  /** Timeout of every read transaction, sent to Neo4j, which terminates it (BL-458). Absent = none. */
  readonly readTimeoutMs?: number;
}

/**
 * Neo4j terminated the transaction because it ran past its timeout (the one the driver sent, or the server's
 * `db.transaction.timeout`). The query is too expensive for this graph, not broken: callers skip the one
 * item and go on instead of failing the batch or the connection.
 */
export function isNeo4jTimeout(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return (
    typeof code === 'string' &&
    (code.startsWith('Neo.ClientError.Transaction.TransactionTimedOut') ||
      code === 'Neo.TransientError.Transaction.Terminated' ||
      code === 'Neo.ClientError.Transaction.Terminated')
  );
}

/** Minimal execution surface used by graph schema, loader, feature and alert modules. */
export interface GraphQueryRunner {
  runRead<T extends RecordShape = RecordShape>(
    cypher: string,
    params?: Record<string, unknown>,
  ): Promise<QueryResult<T>>;
  runWrite<T extends RecordShape = RecordShape>(
    cypher: string,
    params?: Record<string, unknown>,
  ): Promise<QueryResult<T>>;
}

/**
 * Thin wrapper around `neo4j-driver` (graph layer G1). Every read and write runs in a short-lived
 * session targeting the configured database and closes cleanly on shutdown.
 */
export class Neo4jGraphClient implements GraphQueryRunner {
  private constructor(
    private readonly driver: Driver,
    readonly database: string,
    private readonly readTimeoutMs?: number,
  ) {}

  static async connect(options: Neo4jConnectionOptions): Promise<Neo4jGraphClient> {
    const driver = neo4j.driver(options.uri, neo4j.auth.basic(options.user, options.password), {
      disableLosslessIntegers: false,
    });
    try {
      await driver.verifyConnectivity();
    } catch (error) {
      await driver.close();
      throw error;
    }
    return new Neo4jGraphClient(driver, options.database ?? 'neo4j', options.readTimeoutMs);
  }

  async runRead<T extends RecordShape = RecordShape>(
    cypher: string,
    params?: Record<string, unknown>,
  ): Promise<QueryResult<T>> {
    const session = this.driver.session({
      database: this.database,
      defaultAccessMode: neo4j.session.READ,
    });
    try {
      return await session.executeRead(
        tx => tx.run<T>(cypher, params),
        this.readTimeoutMs ? { timeout: this.readTimeoutMs } : undefined,
      );
    } finally {
      await session.close();
    }
  }

  async runWrite<T extends RecordShape = RecordShape>(
    cypher: string,
    params?: Record<string, unknown>,
  ): Promise<QueryResult<T>> {
    const session = this.driver.session({
      database: this.database,
      defaultAccessMode: neo4j.session.WRITE,
    });
    try {
      return await session.executeWrite(tx => tx.run<T>(cypher, params));
    } finally {
      await session.close();
    }
  }

  /**
   * Schema DDL (CREATE CONSTRAINT / CREATE INDEX) cannot run inside a managed write transaction
   * with mixed data writes; execute directly on a session.
   */
  async runSchema(cypher: string): Promise<void> {
    const session = this.driver.session({
      database: this.database,
      defaultAccessMode: neo4j.session.WRITE,
    });
    try {
      await session.run(cypher);
    } finally {
      await session.close();
    }
  }

  async close(): Promise<void> {
    await this.driver.close();
  }
}

/** Converts a Neo4j Integer / number / bigint count into a safe JS integer. */
export function toNeo4jSafeNumber(value: unknown): number {
  if (neo4j.isInt(value)) return value.toNumber();
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'number') return value;
  throw new Error(`Expected Neo4j integer, received ${typeof value}`);
}
