import { validateEnv } from './validation.schema';

const BASE_ENV: Record<string, string> = {
  NODE_ENV: 'test',
  APP_ROLE: 'both',
  DATABASE_URL: 'postgres://banking:local@localhost:5432/banking',
  REDIS_URL: 'redis://localhost:6379',
  SQS_RISK_QUEUE_URL: 'http://localhost:9324/000000000000/risk-events',
  SQS_NOTIFICATION_QUEUE_URL: 'http://localhost:9324/000000000000/notification-events',
  TRANSFER_LIMIT_PER_TX: '50000000',
  TRANSFER_LIMIT_PER_DAY: '200000000',
};

describe('neo4j environment validation (G1)', () => {
  it('allows NEO4J_URI to be omitted (graph layer disabled)', () => {
    const env = validateEnv(BASE_ENV);
    expect(env.NEO4J_URI).toBeUndefined();
    expect(env.NEO4J_USER).toBe('neo4j');
    expect(env.NEO4J_DATABASE).toBe('neo4j');
  });

  it('accepts valid bolt/neo4j URI with password', () => {
    const env = validateEnv({
      ...BASE_ENV,
      NEO4J_URI: 'bolt://localhost:7687',
      NEO4J_USER: 'neo4j',
      NEO4J_PASSWORD: 'neo4j_local_only',
      NEO4J_DATABASE: 'neo4j',
    });
    expect(env.NEO4J_URI).toBe('bolt://localhost:7687');
    expect(env.NEO4J_PASSWORD).toBe('neo4j_local_only');
  });

  it('rejects NEO4J_URI without NEO4J_PASSWORD', () => {
    expect(() =>
      validateEnv({
        ...BASE_ENV,
        NEO4J_URI: 'bolt://localhost:7687',
      }),
    ).toThrow(/NEO4J_PASSWORD/);
  });

  it('rejects non-bolt/neo4j URI scheme', () => {
    expect(() =>
      validateEnv({
        ...BASE_ENV,
        NEO4J_URI: 'http://localhost:7474',
        NEO4J_PASSWORD: 'neo4j_local_only',
      }),
    ).toThrow(/NEO4J_URI/);
  });
});
