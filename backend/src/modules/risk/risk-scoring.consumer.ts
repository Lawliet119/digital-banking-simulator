import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { type ConfigType } from '@nestjs/config';
import { DataSource, type EntityManager } from 'typeorm';
import { sqsConfig } from '@config/sqs.config';
import type { DomainEvent } from '@common/events';
import { ConsumerBase, type UnknownEventPolicy } from '@common/messaging';
import { MetricsService } from '@common/metrics';
import { TransactionService } from '@database/transaction.service';
import { PoisonMessageError, SqsClient } from '@libs/sqs';
import { AuditService } from '@modules/audit';
import { RuleSetRepository } from './config/rule-set.repository';
import { OnlineFeatureProvider } from './features/online-feature-provider';
import type { TransferEvent } from './features/feature-provider';
import { MlModelRegistry } from './ml/ml-model-registry';
import type { MlFeatures } from './ml/ml-features';
import { deriveRuleFeatures } from './ml/ml-rule-features';
import {
  OneScoreError,
  ruleColumnsToSnapshot,
  scoreAtMark,
  type OneScoreResult,
} from './ml/one-score';
import { toFeatureSnapshotWithMl, type OneScoreSnapshot } from './risk-scoring.snapshot';
import type { Features } from './features/feature-provider';
import type { MarkModelConfig } from './config/rule-set';
import { countDecision, countFlag, countMlError } from './risk-scoring.metrics';

/** `processed_events.consumer` of this module. */
export const RISK_CONSUMER = 'risk';

/** What `prepare` hands to the transaction; `won` is set there when this delivery made the decision. */
interface Prepared {
  readonly transferId: string;
  readonly ruleSetVersion: number;
  /** The model's answer: the one score, its level, the probability and the three strongest columns. */
  readonly scored: OneScoreResult;
  /** The facts of the transfer, the fifteen ML features under `ml` and the seven raw columns under `rule`. */
  readonly snapshot: OneScoreSnapshot;
  won: boolean;
  /** `fraud_flags.created_at - transfers.created_at` in ms, set in `apply` when this delivery wrote a flag. */
  flagLagMs?: number;
}

/** No conflict target: both unique indexes of risk_decisions are arbiters, so a loser gets 0 rows, never 23505 (RSK-01). */
const CLAIM_DECISION = `
  INSERT INTO risk_decisions
    (transfer_id, event_id, rule_set_version, rule_score, feature_snapshot,
     ml_model_id, ml_probability, ml_top_features)
  VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8::jsonb)
  ON CONFLICT DO NOTHING
  RETURNING transfer_id`;

/**
 * Consumer of `risk-events` (UC-9, DBS-111; one score since ML M10): scores every completed TRANSFER with the model
 * of the current rule set (no outside service), records one immutable decision per transfer (RSK-01) whose
 * `rule_score` is the 0-100 score and, at 50 or more, a flag with its evidence and an audit row, all in one
 * transaction after the `processed_events` claim of `ConsumerBase`.
 *
 * Redis and the feature queries run in `prepare`, before the transaction opens. A model or feature error is thrown:
 * nothing is written, the message is retried and dead-lettered at the fifth receive, so a transfer is never recorded
 * as scored without a score. Customers never see any of this (AC-10.2): nothing here is exposed by the API or logged
 * in full.
 */
@Injectable()
export class RiskScoringConsumer extends ConsumerBase {
  protected readonly consumerName = RISK_CONSUMER;
  private readonly logger = new Logger(RiskScoringConsumer.name);

  constructor(
    tx: TransactionService,
    sqs: SqsClient,
    @Inject(sqsConfig.KEY) private readonly config: ConfigType<typeof sqsConfig>,
    private readonly ruleSets: RuleSetRepository,
    private readonly features: OnlineFeatureProvider,
    private readonly audit: AuditService,
    private readonly db: DataSource,
    /** Absent in a test that builds the consumer by hand: then nothing is measured. */
    @Optional() private readonly metrics?: MetricsService,
    /** Absent in a test that builds the consumer by hand: then the model never runs (ML M4). */
    @Optional() private readonly models?: MlModelRegistry,
  ) {
    super(tx, sqs);
  }

  protected queueUrl(): string | undefined {
    return this.config.riskQueueUrl;
  }

  /** BL-010: a type this worker does not know yet is kept for replay, not dropped. */
  protected override get unknownEventPolicy(): UnknownEventPolicy {
    return 'dead-letter';
  }

  /**
   * True when there is nothing to score: this event, or another event of the same transfer, was
   * already handled, or the money went into a deferred-credit (donation) account (ADR-17): such a
   * transfer has its `pending_credits` row from the same transaction, so the answer does not change
   * when the flag of the account is turned off later. For a duplicate this only saves the Redis and
   * SQL reads: the claims inside the transaction are what decide.
   */
  protected async earlyDedup(event: DomainEvent & { transferId: string }): Promise<boolean> {
    const [row] = await this.db.query<{ done: boolean }[]>(
      `SELECT EXISTS (SELECT 1 FROM processed_events WHERE consumer = $1 AND event_id = $2)
           OR EXISTS (SELECT 1 FROM risk_decisions WHERE transfer_id = $3)
           OR EXISTS (SELECT 1 FROM pending_credits WHERE transfer_id = $3) AS done`,
      [RISK_CONSUMER, event.eventId, event.transferId],
    );
    return row.done;
  }

  /** Returns the decision to record, or `null` when there is nothing to score (see §2 of the design). */
  protected override async prepare(event: DomainEvent): Promise<unknown> {
    if (event.eventType !== 'TransferCompleted') {
      throw new PoisonMessageError('Only TransferCompleted belongs on risk-events');
    }
    if (event.type !== 'TRANSFER') return null; // a deposit is never scored (FR-RSK-01)
    if (await this.earlyDedup(event)) return null;
    // The narrowing above makes this a TRANSFER event (the rules' `TransferEvent`).
    const transfer = event;
    const ruleSet = await this.ruleSets.current();
    const features = await this.features.extract(transfer);
    return this.prepareOneScore(transfer, features, ruleSet.version, ruleSet.model);
  }

  /**
   * The model is the ONLY scorer, so a fault must stop the decision. It is thrown (the message is retried and
   * dead-lettered at the fifth receive) and nothing is written. The six raw rule columns are inputs of the model, and
   * are stored in the snapshot so the 24 h and 168 h marks read what t = 0 saw.
   */
  private async prepareOneScore(
    transfer: TransferEvent,
    features: Features,
    version: number,
    config: MarkModelConfig,
  ): Promise<Prepared> {
    if (!this.models) throw new OneScoreError('model_missing');
    let ml: MlFeatures;
    try {
      ml = await this.features.extractMl(transfer);
    } catch (cause) {
      countMlError('failed');
      throw new OneScoreError('failed', { cause });
    }
    const rule = deriveRuleFeatures(transfer, features);
    let scored: OneScoreResult;
    try {
      scored = scoreAtMark(this.models, config, ml, null, 0, rule);
    } catch (error) {
      countMlError(error instanceof OneScoreError ? error.failure : 'failed');
      throw error;
    }
    return {
      transferId: transfer.transferId,
      ruleSetVersion: version,
      scored,
      snapshot: toFeatureSnapshotWithMl(transfer, features, ml, ruleColumnsToSnapshot(rule)),
      won: false,
    };
  }

  protected async apply(
    event: DomainEvent,
    manager: EntityManager,
    prepared?: unknown,
  ): Promise<void> {
    const decision = prepared as Prepared | null | undefined;
    if (!decision) return;
    decision.won = false; // a deadlock retry runs this again from the start
    decision.flagLagMs = undefined;
    const { scored } = decision;
    const claimed: unknown[] = await manager.query(CLAIM_DECISION, [
      decision.transferId,
      event.eventId,
      decision.ruleSetVersion,
      scored.score,
      JSON.stringify(decision.snapshot),
      scored.modelId,
      scored.probability,
      JSON.stringify(scored.topFeatures),
    ]);
    if (claimed.length === 0) return; // another event of this transfer decided first
    decision.won = true;
    if (scored.level === 'LOW') return;
    // `occurredAt` is `transfers.created_at` and `created_at` of the flag is the clock of the same
    // database, so the difference is the SLO measure of docs/03 §14 (transfer -> flag, p95 < 5 s).
    // The flag is the model's, opened at mark 0, with its evidence.
    const flagged = await manager.query<{ lag_ms: number }[]>(
      `INSERT INTO fraud_flags(transfer_id, score, risk_level, rule_set_version, source,
                               ml_model_id, ml_probability, ml_threshold, ml_top_features, ml_mark_hours)
       VALUES ($1, $2, $3, $4, 'MODEL', $6, $7, $8, $9::jsonb, 0)
       RETURNING (EXTRACT(EPOCH FROM created_at - $5::timestamptz) * 1000)::float8 AS lag_ms`,
      [
        decision.transferId,
        scored.score,
        scored.level,
        decision.ruleSetVersion,
        event.occurredAt,
        scored.modelId,
        scored.probability,
        scored.threshold,
        JSON.stringify(scored.topFeatures),
      ],
    );
    decision.flagLagMs = Number(flagged[0]?.lag_ms);
    await this.audit.record(manager, {
      actor: null,
      role: 'worker',
      action: 'fraud.flagged',
      outcome: 'SUCCESS',
      target: { type: 'transfer', id: decision.transferId },
      correlationId: event.correlationId,
      metadata: { count: scored.topFeatures.length },
    });
  }

  protected override onCommitted(event: DomainEvent, prepared?: unknown): void {
    const decision = prepared as Prepared | null | undefined;
    if (!decision?.won) return;
    countDecision();
    this.metrics?.recordDistribution('risk_ml_inference_ms', decision.scored.inferenceMs);
    // DBS-187: a flag was written exactly when the level is not LOW (the claim above was won).
    if (decision.scored.level !== 'LOW') countFlag(decision.scored.level);
    if (decision.flagLagMs !== undefined && Number.isFinite(decision.flagLagMs)) {
      this.metrics?.recordDistribution('risk_transfer_to_flag_ms', decision.flagLagMs);
    }
    // Ids, the level and the score only: no amount and no explanation in the logs.
    this.logger.log(
      {
        eventId: event.eventId,
        transferId: decision.transferId,
        riskLevel: decision.scored.level,
        score: decision.scored.score,
        ruleSetVersion: decision.ruleSetVersion,
      },
      'Risk decision recorded',
    );
  }
}
