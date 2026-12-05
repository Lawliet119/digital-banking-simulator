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
import type { MlShadowConfig } from './config/rule-set';
import { toFeatureSnapshot, type FeatureInput } from './features/feature-snapshot';
import { OnlineFeatureProvider } from './features/online-feature-provider';
import type { TransferEvent } from './features/feature-provider';
import { MlModelRegistry } from './ml/ml-model-registry';
import type { MlFeatures } from './ml/ml-features';
import { MlShadowError, scoreMlShadow, type MlShadowResult } from './ml/ml-shadow';
import { deriveRuleFeatures } from './ml/ml-rule-features';
import {
  OneScoreError,
  type RuleSnapshot,
  ruleColumnsToSnapshot,
  scoreAtMark,
  type OneScoreResult,
} from './ml/one-score';
import { toFeatureSnapshotWithMl } from './risk-scoring.snapshot';
import type { Features } from './features/feature-provider';
import type { MarkModelConfig } from './config/rule-set';
import { countDecision, countFlag, countMlError, countMlWouldFlag } from './risk-scoring.metrics';
import { ScoringService, type ScoringResult } from './scoring.service';

/** `processed_events.consumer` of this module. */
export const RISK_CONSUMER = 'risk';

/** What `prepare` hands to the transaction; `won` is set there when this delivery made the decision. */
interface Prepared {
  readonly transferId: string;
  readonly ruleSetVersion: number;
  readonly result: ScoringResult;
  /** The facts the rules saw; with a model result, also the fifteen ML features under `ml`. */
  readonly snapshot: FeatureInput & { ml?: MlFeatures; rule?: RuleSnapshot };
  /** ML M4 (shadow): what the model said, recorded with the decision and never acted on. */
  readonly ml?: MlShadowResult;
  /** ML M10 (one score): the model is the only scorer; `result` above is built from this and has no rule hits. */
  readonly oneScore?: OneScoreResult;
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
 * Consumer of `risk-events` (UC-9, DBS-111): scores every completed TRANSFER with the six rules R1
 * to R6 (no outside service), records one immutable decision per transfer (RSK-01) and, at MEDIUM or
 * HIGH, a flag with its rule hits and an audit row, all in one transaction after the
 * `processed_events` claim of `ConsumerBase`.
 *
 * Redis and the feature queries run in `prepare`, before the transaction opens. A rule or feature
 * error is thrown: nothing is written, the message is retried and dead-lettered at the fifth
 * receive. Customers never see any of this (AC-10.2): nothing here is exposed by the API or logged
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
    private readonly scoring: ScoringService,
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
   * True when this event, or another event of the same transfer, was already handled. Only saves
   * the Redis and SQL reads of a duplicate: the claims inside the transaction are what decide.
   */
  protected async earlyDedup(event: DomainEvent & { transferId: string }): Promise<boolean> {
    const [row] = await this.db.query<{ done: boolean }[]>(
      `SELECT EXISTS (SELECT 1 FROM processed_events WHERE consumer = $1 AND event_id = $2)
           OR EXISTS (SELECT 1 FROM risk_decisions WHERE transfer_id = $3) AS done`,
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
    if (ruleSet.oneScore && ruleSet.model) {
      return this.prepareOneScore(transfer, features, ruleSet.version, ruleSet.model);
    }
    const result = this.scoring.score(transfer, features, ruleSet);
    if (!result) return null;
    // The rules have decided; the model only adds what it would have said (shadow mode, and for the
    // three-mark model of version 6 the t = 0 mark is advisory too: its threshold is only shown).
    const mlConfig = ruleSet.model
      ? { modelId: ruleSet.model.modelId, threshold: ruleSet.model.marks[0].threshold }
      : ruleSet.ml;
    // The fifteen historical features are read ONCE: they are the input of the t = 0 model and of every
    // later mark, so they are stored whenever the rule set has any model block, even when the t = 0
    // model itself fails or is missing (ML M9). A fault reading them is counted once, here.
    const mlFeatures =
      ruleSet.ml || ruleSet.delayedMl || ruleSet.model
        ? await this.extractMlFeatures(transfer)
        : undefined;
    const ml =
      mlConfig && mlFeatures ? await this.scoreMl(transfer, mlConfig, mlFeatures) : undefined;
    const snapshot = toFeatureSnapshot(transfer, features);
    const decision: Prepared = {
      transferId: transfer.transferId,
      ruleSetVersion: ruleSet.version,
      result,
      snapshot: mlFeatures ? { ...snapshot, ml: mlFeatures } : snapshot,
      ml,
      won: false,
    };
    return decision;
  }

  /**
   * ML M10, the one score: the model is the ONLY scorer, so a fault must stop the decision. It is thrown (the message
   * is retried and dead-lettered at the fifth receive) and nothing is written: a transfer is never recorded as
   * "scored" without a score. The six rules do not run; their raw columns are inputs of the model, and are stored in
   * the snapshot so the 24 h and 168 h marks read what t = 0 saw.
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
      result: { hits: [], score: scored.score, level: scored.level },
      snapshot: toFeatureSnapshotWithMl(transfer, features, ml, ruleColumnsToSnapshot(rule)),
      oneScore: scored,
      won: false,
    };
  }

  /** The ML features alone; a fault is counted and logged and the decision goes on without them. */
  private async extractMlFeatures(transfer: TransferEvent): Promise<MlFeatures | undefined> {
    if (!this.models) return undefined; // built without a registry: the model is off
    try {
      return await this.features.extractMl(transfer);
    } catch {
      countMlError('failed');
      this.logger.warn(
        { transferId: transfer.transferId, reason: 'failed' },
        'ML features skipped',
      );
      return undefined;
    }
  }

  /**
   * Shadow mode: a model fault must never hold back a rule flag, so a failure here is counted and logged
   * (the reason only, no id of a person, no feature) and the decision is recorded without a model result.
   */
  private async scoreMl(
    transfer: TransferEvent,
    config: MlShadowConfig,
    features: MlFeatures,
  ): Promise<MlShadowResult | undefined> {
    if (!this.models) return undefined; // built without a registry: the model is off
    try {
      return await scoreMlShadow(
        { models: this.models, extractMl: () => Promise.resolve(features) },
        transfer,
        config,
      );
    } catch (error) {
      const failure = error instanceof MlShadowError ? error.failure : 'failed';
      countMlError(failure);
      this.logger.warn(
        { transferId: transfer.transferId, modelId: config.modelId, reason: failure },
        'ML shadow scoring skipped',
      );
      return undefined;
    }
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
    const { result } = decision;
    const claimed: unknown[] = await manager.query(CLAIM_DECISION, [
      decision.transferId,
      event.eventId,
      decision.ruleSetVersion,
      result.score,
      JSON.stringify(decision.snapshot),
      (decision.oneScore ?? decision.ml)?.modelId ?? null,
      (decision.oneScore ?? decision.ml)?.probability ?? null,
      decision.oneScore || decision.ml
        ? JSON.stringify((decision.oneScore ?? decision.ml)!.topFeatures)
        : null,
    ]);
    if (claimed.length === 0) return; // another event of this transfer decided first
    decision.won = true;
    if (result.level === 'LOW') return;
    // `occurredAt` is `transfers.created_at` and `created_at` of the flag is the clock of the same
    // database, so the difference is the SLO measure of docs/03 §14 (transfer -> flag, p95 < 5 s).
    const scored = decision.oneScore;
    const flagged = scored
      ? await manager.query<{ lag_ms: number }[]>(
          // The one score (ML M10): the flag is the model's, opened at mark 0, with its evidence.
          `INSERT INTO fraud_flags(transfer_id, score, risk_level, rule_set_version, source,
                                   ml_model_id, ml_probability, ml_threshold, ml_top_features, ml_mark_hours)
           VALUES ($1, $2, $3, $4, 'MODEL', $6, $7, $8, $9::jsonb, 0)
           RETURNING (EXTRACT(EPOCH FROM created_at - $5::timestamptz) * 1000)::float8 AS lag_ms`,
          [
            decision.transferId,
            result.score,
            result.level,
            decision.ruleSetVersion,
            event.occurredAt,
            scored.modelId,
            scored.probability,
            scored.threshold,
            JSON.stringify(scored.topFeatures),
          ],
        )
      : await manager.query<{ lag_ms: number }[]>(
          `INSERT INTO fraud_flags(transfer_id, score, risk_level, rule_set_version) VALUES ($1, $2, $3, $4)
           RETURNING (EXTRACT(EPOCH FROM created_at - $5::timestamptz) * 1000)::float8 AS lag_ms`,
          [
            decision.transferId,
            result.score,
            result.level,
            decision.ruleSetVersion,
            event.occurredAt,
          ],
        );
    decision.flagLagMs = Number(flagged[0]?.lag_ms);
    for (const hit of result.hits) {
      await manager.query(
        `INSERT INTO fraud_rule_hits(transfer_id, rule_id, weight, explanation) VALUES ($1, $2, $3, $4)`,
        [decision.transferId, hit.id, hit.weight, hit.explanation],
      );
    }
    await this.audit.record(manager, {
      actor: null,
      role: 'worker',
      action: 'fraud.flagged',
      outcome: 'SUCCESS',
      target: { type: 'transfer', id: decision.transferId },
      correlationId: event.correlationId,
      metadata: { count: scored ? scored.topFeatures.length : result.hits.length },
    });
  }

  protected override onCommitted(event: DomainEvent, prepared?: unknown): void {
    const decision = prepared as Prepared | null | undefined;
    if (!decision?.won) return;
    countDecision();
    if (decision.ml) {
      this.metrics?.recordDistribution('risk_ml_inference_ms', decision.ml.inferenceMs);
      if (decision.ml.wouldFlag) countMlWouldFlag();
    }
    if (decision.oneScore) {
      this.metrics?.recordDistribution('risk_ml_inference_ms', decision.oneScore.inferenceMs);
    }
    // DBS-187: a flag was written exactly when the level is not LOW (the claim above was won).
    if (decision.result.level !== 'LOW') countFlag(decision.result.level);
    if (decision.flagLagMs !== undefined && Number.isFinite(decision.flagLagMs)) {
      this.metrics?.recordDistribution('risk_transfer_to_flag_ms', decision.flagLagMs);
    }
    // Ids, the level and the rule ids only: no amount and no explanation in the logs.
    this.logger.log(
      {
        eventId: event.eventId,
        transferId: decision.transferId,
        riskLevel: decision.result.level,
        ruleSetVersion: decision.ruleSetVersion,
        rules: decision.result.hits.map(hit => hit.id),
      },
      'Risk decision recorded',
    );
  }
}
