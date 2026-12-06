import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { type ConfigType } from '@nestjs/config';
import { DataSource, type EntityManager } from 'typeorm';
import type { DomainEvent } from '@common/events';
import type { WorkerJob } from '@common/app-role/app-role';
import { ConsumerBase, type UnknownEventPolicy } from '@common/messaging';
import { neo4jConfig } from '@config/neo4j.config';
import { sqsConfig } from '@config/sqs.config';
import { TransactionService } from '@database/transaction.service';
import { SqsClient } from '@libs/sqs';
import type { DetectedGraphAlert } from './graph-alerts';
import type { GraphEdge } from './graph-features';
import { detectNeo4jAlertsForTransfer } from './neo4j/neo4j-alerts';
import { Neo4jGraphClient, isNeo4jTimeout, type GraphQueryRunner } from './neo4j/neo4j-client';
import { countGraph, loadEdgesBatch, refillGraph } from './neo4j/neo4j-loader';
import { ensureGraphSchema } from './neo4j/neo4j-schema';

/** `processed_events.consumer` of the graph-sync worker (plan §4.2, G4). */
export const GRAPH_SYNC_CONSUMER = 'graph-sync';

interface PreparedGraphSync {
  readonly skip: boolean;
  readonly edge?: GraphEdge;
  readonly alerts?: readonly DetectedGraphAlert[];
}

interface ViewEdgeRow {
  transfer_id: string;
  from_account: string;
  to_account: string;
  amount: string;
  at_ms: string;
}

const READ_VIEW_EDGE_SQL = `
SELECT transfer_id, from_account, to_account, amount::text AS amount, at_ms::text AS at_ms
  FROM public.v_graph_edges
 WHERE transfer_id = $1
`.trim();

/**
 * Inserts an alert unless the same one is already stored: same pattern and transfers, or same pattern
 * and accounts on the same UTC day (unique keys of GraphAlertKeys1795000036000, filled by a trigger).
 * No table lock: a conflicting insert waits only for the transaction that wrote the same key.
 * `graph_alerts` is append-only; `dbs_worker` holds SELECT and INSERT on it.
 */
export const INSERT_GRAPH_ALERT_SQL = `
INSERT INTO public.graph_alerts(pattern, accounts, transfer_ids, score)
VALUES ($1, $2::uuid[], $3::uuid[], $4)
ON CONFLICT DO NOTHING
`.trim();

export type GraphClientConnector = () => Promise<
  GraphQueryRunner & { close?: () => Promise<void> }
>;

/**
 * Continuous sync consumer `graph-sync` (plan §4.2, step G4).
 *
 * Reads `TransferCompleted` from `graph-events`, filters strictly using `v_graph_edges` (never
 * `transfers`, `accounts` or `audit_log`), upserts the edge idempotently into Neo4j (`MERGE`),
 * evaluates the three conservative alert rules around the new edge, and persists any alerts into
 * `graph_alerts` inside `ConsumerBase`'s `processed_events` transaction.
 *
 * Isolation (principle 1, AC #7):
 * - Inactive unless BOTH `NEO4J_URI` and `SQS_GRAPH_QUEUE_URL` are configured.
 * - Lazy Neo4j connection: a down Neo4j never blocks API/worker startup or transfers.
 */
@Injectable()
export class GraphSyncConsumer extends ConsumerBase {
  protected readonly consumerName = GRAPH_SYNC_CONSUMER;
  private readonly logger = new Logger(GraphSyncConsumer.name);
  private client?: GraphQueryRunner & { close?: () => Promise<void> };
  private schemaEnsured = false;
  /** Single-flight init/refill promise so concurrent SQS batch deliveries never race on Neo4j DDL. */
  private initPromise?: Promise<GraphQueryRunner & { close?: () => Promise<void> }>;
  /** Bound on driver.close() during error reset so a stuck socket cannot freeze PollingLoop. */
  private readonly closeTimeoutMs = 5_000;

  constructor(
    tx: TransactionService,
    sqs: SqsClient,
    @Inject(sqsConfig.KEY) private readonly sqsCfg: ConfigType<typeof sqsConfig>,
    @Inject(neo4jConfig.KEY) private readonly neo4jCfg: ConfigType<typeof neo4jConfig>,
    private readonly db: DataSource,
    @Optional() private readonly connectClient?: GraphClientConnector,
  ) {
    super(tx, sqs);
  }

  protected queueUrl(): string | undefined {
    if (!this.neo4jCfg.enabled || !this.sqsCfg.graphQueueUrl) return undefined;
    return this.sqsCfg.graphQueueUrl;
  }

  protected override get unknownEventPolicy(): UnknownEventPolicy {
    return 'acknowledge';
  }

  protected override get workerJob(): WorkerJob {
    return 'graph';
  }

  override onApplicationBootstrap(): void {
    if (!this.queueUrl()) return;
    super.onApplicationBootstrap();
  }

  override async beforeApplicationShutdown(): Promise<void> {
    await super.beforeApplicationShutdown();
    await this.resetClient();
  }

  private async getClient(): Promise<GraphQueryRunner & { close?: () => Promise<void> }> {
    if (this.initPromise) return this.initPromise;
    if (this.client && this.schemaEnsured) {
      // Metadata check: if the sidecar Neo4j restarted without a volume, re-run single-flight init/refill.
      const empty = (await countGraph(this.client)).edges === 0;
      if (!empty) return this.client;
    }
    const run = (async () => {
      if (!this.client) {
        if (this.connectClient) {
          this.client = await this.connectClient();
        } else {
          if (!this.neo4jCfg.uri || !this.neo4jCfg.password) {
            throw new Error('Neo4j is not configured');
          }
          this.client = await Neo4jGraphClient.connect({
            uri: this.neo4jCfg.uri,
            user: this.neo4jCfg.user,
            password: this.neo4jCfg.password,
            database: this.neo4jCfg.database,
            readTimeoutMs: this.neo4jCfg.readTimeoutMs,
          });
        }
        this.schemaEnsured = false;
      }
      const empty = (await countGraph(this.client)).edges === 0;
      if (!this.schemaEnsured || empty) {
        await ensureGraphSchema(this.client);
        this.schemaEnsured = true;
      }
      if (empty) await refillGraph(this.client, (sql, params) => this.db.query(sql, params));
      return this.client;
    })();
    this.initPromise = run;
    try {
      return await run;
    } finally {
      if (this.initPromise === run) this.initPromise = undefined;
    }
  }

  private async resetClient(
    failedClient?: GraphQueryRunner & { close?: () => Promise<void> },
  ): Promise<void> {
    if (failedClient && this.client !== failedClient) return;
    const current = this.client;
    this.client = undefined;
    this.schemaEnsured = false;
    this.initPromise = undefined;
    if (current?.close) {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          current.close(),
          new Promise<void>(resolve => {
            timer = setTimeout(resolve, this.closeTimeoutMs);
            timer.unref();
          }),
        ]);
      } catch (error) {
        this.logger.warn(
          { errorName: (error as Error).name },
          'Failed to close Neo4j client cleanly during reset',
        );
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
  }

  protected override async prepare(event: DomainEvent): Promise<PreparedGraphSync> {
    if (event.eventType !== 'TransferCompleted') {
      return { skip: true };
    }
    // Fast-path filter (plan §1 & §4.2): deposits and same-owner transfers are never graph edges.
    if (event.type !== 'TRANSFER' || event.sameOwner === true) {
      return { skip: true };
    }

    // Authoritative filter through `v_graph_edges` (also excludes SYSTEM and any donation account).
    const rows: ViewEdgeRow[] = await this.db.query(READ_VIEW_EDGE_SQL, [event.transferId]);
    if (rows.length === 0) {
      return { skip: true };
    }

    const row = rows[0];
    const edge: GraphEdge = {
      transferId: row.transfer_id,
      from: row.from_account,
      to: row.to_account,
      amount: BigInt(row.amount),
      atMs: Number(row.at_ms),
    };

    let client: (GraphQueryRunner & { close?: () => Promise<void> }) | undefined;
    try {
      client = await this.getClient();
      await loadEdgesBatch(client, [edge], 1);
      let alerts: readonly DetectedGraphAlert[];
      try {
        alerts = await detectNeo4jAlertsForTransfer(client, edge.transferId);
      } catch (error) {
        // BL-458: the alert rules on a dense graph can run past the read timeout. The edge is in the graph
        // (the features and the next transfers see it); only the alerts of this one transfer are skipped, so a
        // too-expensive pattern never blocks the queue with redeliveries.
        if (!isNeo4jTimeout(error)) throw error;
        this.logger.warn(
          { transferId: edge.transferId, timeoutMs: this.neo4jCfg.readTimeoutMs },
          'Graph alert rules stopped by the Neo4j read timeout; alerts of this transfer skipped',
        );
        alerts = [];
      }
      return { skip: false, edge, alerts };
    } catch (error) {
      // Reset cached driver on Neo4j error so the next delivery reconnects cleanly.
      await this.resetClient(client);
      throw error;
    }
  }

  protected async apply(
    _event: DomainEvent,
    manager: EntityManager,
    prepared?: unknown,
  ): Promise<void> {
    const data = prepared as PreparedGraphSync | undefined;
    if (!data || data.skip || !data.alerts || data.alerts.length === 0) return;

    for (const alert of data.alerts) {
      await manager.query(INSERT_GRAPH_ALERT_SQL, [
        alert.pattern,
        alert.accounts,
        alert.transferIds,
        alert.score,
      ]);
    }
  }
}
