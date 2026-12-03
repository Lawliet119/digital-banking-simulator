import { registerAs } from '@nestjs/config';
import type { Env } from './validation.schema';

export interface Neo4jConfig {
  readonly enabled: boolean;
  readonly uri?: string;
  readonly user: string;
  readonly password?: string;
  readonly database: string;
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
  };
});
