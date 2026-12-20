import {
  Inject,
  Injectable,
  Logger,
  Optional,
  type OnApplicationBootstrap,
  type BeforeApplicationShutdown,
} from '@nestjs/common';
import { type ConfigType } from '@nestjs/config';
import type { EntityManager } from 'typeorm';
import { TransactionService } from '@database/transaction.service';
import { relayConfig } from '@config/relay.config';
import { RELAY_DEFAULT_BATCH_SIZE, RELAY_DEFAULT_IDLE_DELAY_MS } from '@config/relay.defaults';
import { sqsConfig } from '@config/sqs.config';
import { type BatchEntry, SqsClient } from '@libs/sqs';
import { runsJob } from '@common/app-role/app-role';
import { safeErrorMetadata } from '@common/logging/logging.options';
import { PollingLoop } from '@common/utils/polling-loop';
import { isDonation, ROUTED_EVENT_TYPES, routesOf, type OutboxQueue } from './outbox-routing';
import type { EventType } from '@common/events';

/** ADR-03 and docs/03 §10: a batch is 100 events. */
export const RELAY_BATCH_SIZE = RELAY_DEFAULT_BATCH_SIZE;
/** docs/03 §10: poll every 500 ms when idle, so an event waits well under the 1 s budget. */
export const RELAY_IDLE_DELAY_MS = RELAY_DEFAULT_IDLE_DELAY_MS;
/**
 * One batch never starts a new event after 15 s. With a 5 s limit per send, the grouped sends of a
 * chunk (side by side), then two queues per event and the graph copy, a batch is over within
 * 15 + 5 + 3 x 5 = 35 s: inside Postgres' idle-in-transaction limit below and inside the 60 s the
 * worker task gets to stop (`stopTimeout`).
 */
export const RELAY_BATCH_BUDGET_MS = 15_000;
export const RELAY_SEND_TIMEOUT_MS = 5_000;
/** Transient send failures in a row after which the batch gives up (SQS is probably down). */
export const RELAY_MAX_TRANSIENT_FAILURES = 3;
/** An event that fails for good is left alone for 30 s, then twice as long, up to 10 minutes. */
export const RELAY_PARK_BASE_MS = 30_000;
const RELAY_PARK_MAX_MS = 10 * 60_000;
const MAX_PARKED = 1000;
/**
 * Failed sends of one event, judged permanent (see {@link quarantineCodeOf}), after which the
 * relay quarantines it (BL-181): `quarantined_at` is set and no poll selects the row again. With the
 * park above (30, 60, 120, 240 s) the fifth failure comes about 7.5 minutes after the first.
 */
export const RELAY_QUARANTINE_AFTER_ATTEMPTS = 5;
/**
 * The transaction stays open while the relay talks to SQS, so Postgres' default idle limit (10 s)
 * must not cut it short. A batch of 100 events is a few round trips, not a minute.
 */
const RELAY_IDLE_IN_TRANSACTION_MS = 60_000;

/** SQS takes at most 10 messages in one batch request. */
const RELAY_SEND_GROUP = 10;
/** A larger body is sent on its own, so ten of them never pass the request size limit of SQS. */
const RELAY_GROUPABLE_BYTES = 25_000;

interface PendingEvent {
  id: string;
  event_type: EventType;
  payload: { correlationId?: unknown; deferredCredit?: unknown };
}

function messageOf(event: PendingEvent): { body: string; attributes: Record<string, string> } {
  return {
    body: JSON.stringify(event.payload),
    attributes: {
      eventType: event.event_type,
      ...(typeof event.payload.correlationId === 'string'
        ? { correlationId: event.payload.correlationId }
        : {}),
    },
  };
}

/** One confirmed send of one event to one queue. */
const sentKey = (url: string, id: string) => `${url} ${id}`;

/** What the grouped sends of one run have done so far. */
interface SentAhead {
  confirmed: Set<string>;
  /** A group of a core queue failed: SQS is in trouble, so the rest of the run goes one by one. */
  off: boolean;
  graphFailed: boolean;
}

export interface RelayResult {
  /** Events fully sent to every queue that wants them and marked published. */
  published: number;
  /** The last send that failed in this batch; present only when one failed. */
  failure?: unknown;
  /** True when the batch stopped on its time budget with events still to try. */
  truncated?: true;
}

export interface RelayOptions {
  budgetMs?: number;
  sendTimeoutMs?: number;
  /** Permanent failures after which an event is quarantined; a test lowers it. */
  quarantineAfterAttempts?: number;
  /** Clock in milliseconds; a test injects its own. */
  now?: () => number;
}

/** A queue URL that is not configured: it will not fix itself by retrying. */
export class QueueNotConfiguredError extends Error {
  constructor(queue: OutboxQueue) {
    super(`SQS queue URL for ${queue} is not configured`);
    this.name = 'QueueNotConfiguredError';
  }
}

/**
 * Permanent = SQS answered with a 4xx other than 429 (bad parameter, message too long, no such
 * queue) or the queue is not configured: the same event fails again every time. Everything else
 * (timeout, network, 429, 5xx) is worth another try.
 */
export function classifySendError(error: unknown): 'transient' | 'permanent' {
  if (error instanceof QueueNotConfiguredError) return 'permanent';
  const status = (error as { $metadata?: { httpStatusCode?: unknown } } | null)?.$metadata
    ?.httpStatusCode;
  return typeof status === 'number' && status >= 400 && status < 500 && status !== 429
    ? 'permanent'
    : 'transient';
}

/** SQS says the queue is missing: a deployment fault, not a fault of the event. */
const QUEUE_MISSING = /NonExistentQueue|QueueDoesNotExist/;
const ERROR_NAME = /^[A-Za-z][A-Za-z0-9_.]{0,59}$/;

/**
 * The code stored in `outbox_events.last_error_code` when the failure is the event's own fault
 * (BL-181), or `undefined` when it is not and the event must stay in the normal retry loop. Only
 * SQS answers 400 and 413 qualify (a body or an attribute SQS refuses: too long, characters it
 * does not accept): the same event fails again however often it is sent, and every other event
 * is unaffected. A 403, a 404, a missing queue or a queue URL that is not configured are faults of
 * the deployment: they would hit every event, quarantining all of them for a mistake that one
 * deploy fixes, so those events are only set aside in memory and the outbox-age alarm reports them.
 *
 * The code is `SQS_<status>` plus the error name when the SDK gave a plain identifier
 * (`SQS_400_InvalidParameterValue`). It never holds the error message, which can quote the payload.
 */
export function quarantineCodeOf(error: unknown): string | undefined {
  if (classifySendError(error) !== 'permanent' || error instanceof QueueNotConfiguredError) {
    return undefined;
  }
  const status = (error as { $metadata?: { httpStatusCode?: unknown } }).$metadata?.httpStatusCode;
  if (status !== 400 && status !== 413) return undefined;
  const name = (error as { name?: unknown } | null)?.name;
  if (typeof name !== 'string' || !ERROR_NAME.test(name)) return `SQS_${status}`;
  if (QUEUE_MISSING.test(name)) return undefined;
  return name === 'Error' ? `SQS_${status}` : `SQS_${status}_${name}`;
}

/**
 * How long the loop waits after a run. Events that did get out keep the normal pace even when
 * another event failed, so one bad event does not slow the healthy ones down. Only a run that
 * sent nothing because of a transient failure throws, which makes the loop back off.
 */
export function relayDelayMs(
  result: RelayResult,
  tuning: { batchSize?: number; idleDelayMs?: number } = {},
): number {
  if (
    result.failure !== undefined &&
    result.published === 0 &&
    !result.truncated &&
    classifySendError(result.failure) === 'transient'
  ) {
    throw result.failure instanceof Error ? result.failure : new Error('Outbox relay send failed');
  }
  const batchSize = tuning.batchSize ?? RELAY_BATCH_SIZE;
  return result.published >= batchSize || result.truncated
    ? 0
    : (tuning.idleDelayMs ?? RELAY_IDLE_DELAY_MS);
}

/**
 * The relay's poll: pending rows of the routed types in identity order, skipping rows another worker
 * holds and the ids parked after a send failure. Exported so DBS-171 can `EXPLAIN` this exact text.
 */
export const PENDING_BATCH_SQL = `SELECT id, event_type, payload FROM outbox_events
           WHERE published_at IS NULL AND quarantined_at IS NULL
             AND event_type = ANY($2::text[]) AND id <> ALL($3::bigint[])
           ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED`;

/**
 * Moves events from `outbox_events` to SQS (docs/03 §10), at least once.
 *
 * It selects pending rows with `FOR UPDATE SKIP LOCKED`, so several worker tasks never take the
 * same row, sends each event to every queue in its route (ten at a time where it can; what a group
 * does not confirm goes one by one, which is where failures are judged), and marks the row published in the same
 * transaction. This is the one place allowed to call SQS inside a transaction (CONTRIBUTING §5):
 * it locks only `outbox_events` rows, never accounts, and a repeated send is harmless because
 * consumers deduplicate on `eventId`. A crash after a send and before the commit sends the event
 * again, which is why delivery is at-least-once and not exactly-once.
 *
 * Order is not kept when an event fails (no consumer depends on it, docs/03 §10): a failed event
 * stays pending and the batch goes on with the next one, so one bad event does not block the
 * rest. A failure that will repeat (4xx) parks the event in memory for a while so it stops
 * taking a place in every batch, and when it is the event's own fault (SQS 400/413) it is also
 * counted in the row: after {@link RELAY_QUARANTINE_AFTER_ATTEMPTS} of them the row is quarantined
 * for good (BL-181), which survives a restart and is what the quarantine gauge and its alarm
 * count; three transient failures in a row end the batch. The events
 * sent before are always committed. An event whose type has no route stays pending until a
 * release that knows it (BL-010); the unpublished-age alarm is what notices it.
 */
@Injectable()
export class OutboxRelayService implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger(OutboxRelayService.name);
  private stopping = false;
  /** Outbox id -> when it may be tried again, and how many times it already failed for good. */
  private readonly parked = new Map<string, { retryAt: number; attempts: number }>();
  private readonly relayLoop = new PollingLoop(
    async () => this.nextDelayMs(await this.relayOnce()),
    error => this.logger.error(safeErrorMetadata(error), 'Outbox relay failed'),
  );
  constructor(
    private readonly tx: TransactionService,
    private readonly sqs: SqsClient,
    @Inject(sqsConfig.KEY) private readonly config: ConfigType<typeof sqsConfig>,
    // DBS-175: poll and batch from the environment. Absent (a test that builds the relay by hand) = the constants above.
    @Optional() @Inject(relayConfig.KEY) private readonly tuning?: ConfigType<typeof relayConfig>,
  ) {}

  /** How long the loop sleeps after `result`, with the configured poll and batch (throws on a total transient failure). */
  nextDelayMs(result: RelayResult): number {
    return relayDelayMs(result, { batchSize: this.batchSize, idleDelayMs: this.idleDelayMs });
  }

  private get batchSize(): number {
    return this.tuning?.batchSize ?? RELAY_BATCH_SIZE;
  }

  private get idleDelayMs(): number {
    return this.tuning?.idleDelayMs ?? RELAY_IDLE_DELAY_MS;
  }

  onApplicationBootstrap(): void {
    // Producers run in every role; only the worker (and `both`) moves events on.
    if (!runsJob('core')) return;
    this.stopping = false;
    // The values in force, once: with an optional config a wiring mistake would otherwise fall back to the defaults silently.
    this.logger.log(
      { idleDelayMs: this.idleDelayMs, batchSize: this.batchSize },
      'Outbox relay started',
    );
    this.relayLoop.start();
  }

  async beforeApplicationShutdown(): Promise<void> {
    // The batch in flight finishes the event it is on, commits, and starts no other. This is
    // `beforeApplicationShutdown`, not `onApplicationShutdown`: SqsClient destroys its SDK client in
    // `onApplicationShutdown` (BL-249), so the loop must be over by then. Nest runs the hooks in
    // phases (every onModuleDestroy, then every beforeApplicationShutdown, then every
    // onApplicationShutdown), so this holds whatever the module order.
    this.stopping = true;
    await this.relayLoop.stop();
  }

  /** One batch. Never throws for a failed send: it reports it in `failure` after committing. */
  async relayOnce(limit = this.batchSize, options: RelayOptions = {}): Promise<RelayResult> {
    const now = options.now ?? Date.now;
    const budgetMs = options.budgetMs ?? RELAY_BATCH_BUDGET_MS;
    const sendTimeoutMs = options.sendTimeoutMs ?? RELAY_SEND_TIMEOUT_MS;
    const started = now();
    const parkedIds = [...this.parked].filter(([, p]) => p.retryAt > started).map(([id]) => id);
    return this.tx.run(
      async manager => {
        const pending: PendingEvent[] = await manager.query(PENDING_BATCH_SQL, [
          limit,
          ROUTED_EVENT_TYPES,
          parkedIds,
        ]);
        const sent: string[] = [];
        const failedForGood: { id: string; code: string; event: PendingEvent }[] = [];
        let failure: unknown;
        let transientInARow = 0;
        const ahead: SentAhead = { confirmed: new Set(), off: false, graphFailed: false };
        let truncated = false;
        for (const [index, event] of pending.entries()) {
          if (
            index % RELAY_SEND_GROUP === 0 &&
            !ahead.off &&
            !this.stopping &&
            now() - started < budgetMs
          ) {
            await this.sendAhead(
              pending.slice(index, index + RELAY_SEND_GROUP),
              ahead,
              sendTimeoutMs,
            );
          }
          // An event every core queue has confirmed only needs its mark: no stop, no budget.
          if (!this.isSent(event, ahead)) {
            if (this.stopping) break;
            if (now() - started >= budgetMs) {
              truncated = true;
              break;
            }
          }
          try {
            const { body, attributes } = messageOf(event);
            for (const url of routesOf(event.event_type, event.payload).map(queue =>
              this.queueUrl(queue),
            )) {
              if (ahead.confirmed.has(sentKey(url, event.id))) continue;
              await this.sqs.send(url, body, attributes, { timeoutMs: sendTimeoutMs });
            }
            if (
              this.wantsGraphCopy(event) &&
              this.config.graphQueueUrl &&
              !ahead.graphFailed &&
              !ahead.confirmed.has(sentKey(this.config.graphQueueUrl, event.id))
            ) {
              // Best effort, after the core queues: the graph layer is optional and reloads what it
              // misses from `v_graph_edges` (GraphFeatureService), so its fault never delays an event.
              try {
                await this.sqs.send(this.config.graphQueueUrl, body, attributes, {
                  timeoutMs: sendTimeoutMs,
                });
              } catch (error) {
                this.skipGraph(ahead, error, event.id);
              }
            }
            sent.push(event.id);
            transientInARow = 0;
            this.parked.delete(event.id);
          } catch (error) {
            failure = error;
            const kind = classifySendError(error);
            this.logger.warn(
              {
                ...safeErrorMetadata(error),
                outboxId: event.id,
                kind,
                // The relay runs outside any request, so name the event's chain explicitly.
                ...(typeof event.payload.correlationId === 'string'
                  ? { correlationId: event.payload.correlationId }
                  : {}),
              },
              'Outbox event could not be sent',
            );
            if (kind === 'permanent') {
              this.park(event.id, now());
              const code = quarantineCodeOf(error);
              if (code !== undefined) failedForGood.push({ id: event.id, code, event });
            } else if (++transientInARow >= RELAY_MAX_TRANSIENT_FAILURES) break;
          }
        }
        if (sent.length > 0) {
          await manager.query(
            'UPDATE outbox_events SET published_at = clock_timestamp() WHERE id = ANY($1::bigint[])',
            [sent],
          );
        }
        await this.recordFailures(manager, failedForGood, options.quarantineAfterAttempts);
        return {
          published: sent.length,
          ...(failure === undefined ? {} : { failure }),
          ...(truncated ? { truncated: true as const } : {}),
        };
      },
      // A deadlock retry would send the batch twice for nothing; the next poll retries anyway.
      { maxRetries: 0, idleInTransactionTimeoutMs: RELAY_IDLE_IN_TRANSACTION_MS },
    );
  }

  private wantsGraphCopy(event: PendingEvent): boolean {
    return event.event_type === 'TransferCompleted' && !isDonation(event.payload);
  }

  private skipGraph(ahead: SentAhead, error: unknown, outboxId: string): void {
    ahead.graphFailed = true;
    this.logger.warn(
      { ...safeErrorMetadata(error), outboxId },
      'Graph copies skipped for the rest of this batch',
    );
  }

  /** Every core queue of the event has confirmed it. */
  private isSent(event: PendingEvent, ahead: SentAhead): boolean {
    return routesOf(event.event_type, event.payload).every(queue => {
      const url = this.configuredUrl(queue);
      return url !== undefined && ahead.confirmed.has(sentKey(url, event.id));
    });
  }

  /**
   * Sends one group of events with a single request per queue, the queues side by side, and records
   * what SQS confirmed. It decides nothing: whatever is not confirmed goes through the one by one
   * send, which classifies, parks and quarantines. So a failed request is only noted here.
   */
  private async sendAhead(
    events: PendingEvent[],
    ahead: SentAhead,
    timeoutMs: number,
  ): Promise<void> {
    const core = new Map<string, BatchEntry[]>();
    const graph: BatchEntry[] = [];
    for (const event of events) {
      const entry = { id: String(event.id), ...messageOf(event) };
      if (Buffer.byteLength(entry.body, 'utf8') > RELAY_GROUPABLE_BYTES) continue;
      for (const queue of routesOf(event.event_type, event.payload)) {
        const url = this.configuredUrl(queue);
        if (url === undefined) continue;
        const entries = core.get(url);
        if (entries) entries.push(entry);
        else core.set(url, [entry]);
      }
      if (this.wantsGraphCopy(event)) graph.push(entry);
    }
    // A lone message gains nothing from a batch request.
    const groups = [...core].filter(([, entries]) => entries.length > 1);
    await Promise.all(
      groups.map(async ([url, entries]) => {
        try {
          for (const id of await this.sqs.sendBatch(url, entries, { timeoutMs })) {
            ahead.confirmed.add(sentKey(url, id));
          }
        } catch (error) {
          ahead.off = true;
          this.logger.warn(
            { ...safeErrorMetadata(error), events: entries.length },
            'Outbox batch send failed; sending one by one',
          );
        }
      }),
    );
    const graphUrl = this.config.graphQueueUrl;
    // Best effort and after the core queues, as for a single send.
    if (!graphUrl || graph.length < 2 || ahead.off || ahead.graphFailed) return;
    try {
      for (const id of await this.sqs.sendBatch(graphUrl, graph, { timeoutMs })) {
        ahead.confirmed.add(sentKey(graphUrl, id));
      }
    } catch (error) {
      this.skipGraph(ahead, error, String(graph[0].id));
    }
  }

  private configuredUrl(queue: OutboxQueue): string | undefined {
    return queue === 'risk' ? this.config.riskQueueUrl : this.config.notificationQueueUrl;
  }

  /**
   * Counts the failures that will repeat in the rows themselves, in the batch transaction (the rows
   * are locked by it already), and quarantines the ones that reached the limit. Only a code and
   * a count are written: no message and no payload.
   */
  private async recordFailures(
    manager: EntityManager,
    failed: { id: string; code: string; event: PendingEvent }[],
    limit = RELAY_QUARANTINE_AFTER_ATTEMPTS,
  ): Promise<void> {
    if (failed.length === 0) return;
    const rows: { id: string; attempts: number; quarantined: boolean }[] = await manager.query(
      // A data-modifying CTE read by a SELECT: TypeORM hands back `[rows, count]` for a bare
      // UPDATE ... RETURNING, but plain rows for a SELECT.
      `WITH updated AS (
         UPDATE outbox_events AS o
            SET attempts = o.attempts + 1,
                last_attempt_at = clock_timestamp(),
                last_error_code = f.code,
                quarantined_at = CASE WHEN o.attempts + 1 >= $3 THEN clock_timestamp() END
           FROM unnest($1::bigint[], $2::text[]) AS f(id, code)
          WHERE o.id = f.id
          RETURNING o.id, o.attempts, o.quarantined_at IS NOT NULL AS quarantined)
       SELECT id, attempts, quarantined FROM updated`,
      [failed.map(f => f.id), failed.map(f => f.code), limit],
    );
    for (const row of rows) {
      if (!row.quarantined) continue;
      const entry = failed.find(f => String(f.id) === String(row.id));
      this.parked.delete(String(row.id));
      this.logger.warn(
        {
          outboxId: String(row.id),
          attempts: row.attempts,
          errorCode: entry?.code,
          eventType: entry?.event.event_type,
          ...(typeof entry?.event.payload.correlationId === 'string'
            ? { correlationId: entry.event.payload.correlationId }
            : {}),
        },
        'Outbox event quarantined',
      );
    }
  }

  private park(id: string, at: number): void {
    const known = this.parked.get(id);
    if (!known && this.parked.size >= MAX_PARKED) return;
    const attempts = (known?.attempts ?? 0) + 1;
    const wait = Math.min(RELAY_PARK_BASE_MS * 2 ** (attempts - 1), RELAY_PARK_MAX_MS);
    this.parked.set(id, { retryAt: at + wait, attempts });
  }

  private queueUrl(queue: OutboxQueue): string {
    const url = this.configuredUrl(queue);
    if (!url) throw new QueueNotConfiguredError(queue);
    return url;
  }
}
