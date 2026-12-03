import { setTimeout } from 'node:timers/promises';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { Neo4jGraphClient } from '../../src/modules/risk/graph/neo4j/neo4j-client';
import { assertDockerAvailable, STARTUP_TIMEOUT_MS, withTimeout } from './postgres.container';
import { controlService, startServiceContainer, type ControlledService } from './service-container';

export const NEO4J_IMAGE = 'neo4j:5.26.0-community';
export const NEO4J_TEST_USER = 'neo4j';
export const NEO4J_TEST_PASSWORD = 'neo4j_test_only';
export const NEO4J_PROBE_TIMEOUT_MS = 120_000;

export interface StartedNeo4j extends ControlledService {
  readonly host: string;
  readonly port: number;
  readonly uri: string;
  readonly user: string;
  readonly password: string;
}

const PROBE_ATTEMPTS = 40;

async function probeNeo4j(
  started: StartedTestContainer,
  signal: AbortSignal,
  attempts = PROBE_ATTEMPTS,
): Promise<void> {
  const uri = `bolt://${started.getHost()}:${started.getMappedPort(7687)}`;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (signal.aborted) throw new Error('Neo4j probe aborted');
    try {
      const client = await withTimeout(
        Neo4jGraphClient.connect({
          uri,
          user: NEO4J_TEST_USER,
          password: NEO4J_TEST_PASSWORD,
        }),
        5_000,
        'Neo4j Bolt connection timed out',
      );
      await client.close();
      return;
    } catch (error) {
      if (attempt === attempts || signal.aborted) throw error;
      await setTimeout(1_000);
    }
  }
}

export async function startNeo4jContainer(): Promise<StartedNeo4j> {
  await assertDockerAvailable(undefined, 'Neo4j graph layer tests');
  const { container } = await startServiceContainer(
    'Neo4j',
    new GenericContainer(NEO4J_IMAGE)
      .withExposedPorts(7687)
      .withEnvironment({
        NEO4J_AUTH: `${NEO4J_TEST_USER}/${NEO4J_TEST_PASSWORD}`,
        NEO4J_server_memory_heap_initial__size: '256m',
        NEO4J_server_memory_heap_max__size: '512m',
        NEO4J_server_memory_pagecache_size: '128m',
      })
      .withWaitStrategy(Wait.forLogMessage(/Bolt enabled on/))
      .withStartupTimeout(STARTUP_TIMEOUT_MS)
      .start(),
    probeNeo4j,
    NEO4J_PROBE_TIMEOUT_MS,
  );
  const host = container.getHost();
  const port = container.getMappedPort(7687);
  return {
    ...controlService(container),
    host,
    port,
    uri: `bolt://${host}:${port}`,
    user: NEO4J_TEST_USER,
    password: NEO4J_TEST_PASSWORD,
  };
}
