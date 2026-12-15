import { registerAs } from '@nestjs/config';
import type { Env } from './validation.schema';

export interface Neo4jConfig {
  readonly enabled: boolean;
  readonly uri?: string;
  readonly user: string;
  readonly password?: string;
  readonly database: string;
  /** Longest a read transaction may run; Neo4j terminates it past this (BL-458). */
  readonly readTimeoutMs?: number;
  /** Age at which a transfer gets its delayed score; absent = 24 h. */
  readonly delayedMarkMs?: number;
  /** Age at which the 168-hour result of the three-mark model is made; absent = 7 days. */
  readonly delayedMark168Ms?: number;
}

/**
 * Optional Neo4j connection settings (graph layer G1). When `NEO4J_URI` is unset, the graph layer
 * stays disabled and the rest of the application runs without touching Neo4j.
 */
export const neo4jConfig = registerAs('neo4j', (): Neo4jConfig => {
  const env = process.env as unknown as Env;
  const uri = env.NEO4J_URI || undefined;
  return {
    enabled: Boolean(uri),
    uri,
    user: env.NEO4J_USER || 'neo4j',
    password: env.NEO4J_PASSWORD || undefined,
    database: env.NEO4J_DATABASE || 'neo4j',
    readTimeoutMs: Number(env.NEO4J_READ_TIMEOUT_MS ?? 10_000),
    ...(env.GRAPH_DELAYED_MARK_MS ? { delayedMarkMs: Number(env.GRAPH_DELAYED_MARK_MS) } : {}),
    ...(env.GRAPH_DELAYED_MARK_168_MS
      ? { delayedMark168Ms: Number(env.GRAPH_DELAYED_MARK_168_MS) }
      : {}),
  };
});
