import { Module } from '@nestjs/common';
import { ConfigModule, type ConfigType } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { limitsConfig } from '@config/limits.config';
import { neo4jConfig } from '@config/neo4j.config';
import { sqsConfig } from '@config/sqs.config';
import { databaseConfig } from '@config/database.config';
import { RedisClient, RedisModule } from '@libs/redis';
import { SqsModule } from '@libs/sqs';
import { AuditModule } from '@modules/audit';
import { RuleSetRepository } from './config/rule-set.repository';
import { OnlineFeatureProvider } from './features/online-feature-provider';
import {
  DELAYED_ML_SCORER,
  DelayedGraphScoringService,
} from './graph/delayed-graph-scoring.service';
import { GraphFeatureService } from './graph/graph-feature.service';
import { GraphSyncConsumer } from './graph/graph-sync.consumer';
import { MlDelayedShadowScorer } from './ml/ml-delayed-scorer';
import { MlModelRegistry } from './ml/ml-model-registry';
import { TransferFacts } from './features/transfer-facts';
import { RiskScoringConsumer } from './risk-scoring.consumer';
import { RiskMetrics } from './risk.metrics';
import { ScoringService } from './scoring.service';

/**
 * Worker-only half of risk (DBS-111): the `risk-events` consumer and what it reads with. Listed in
 * `workerModules`; the consumer also checks `runsWorkers()` before it polls. Shared `RiskModule`
 * stays the home of anything an `api` instance will need (the review API).
 */
@Module({
  imports: [
    ConfigModule.forFeature(sqsConfig),
    ConfigModule.forFeature(neo4jConfig),
    ConfigModule.forFeature(limitsConfig),
    ConfigModule.forFeature(databaseConfig),
    SqsModule,
    RedisModule,
    AuditModule,
  ],
  providers: [
    RiskMetrics,
    ScoringService,
    // ML M4: every model of ml/models is read and checked once, here. A file that is unreadable or
    // lists other features than ML_FEATURE_NAMES makes this factory throw, so the worker does not start.
    { provide: MlModelRegistry, useFactory: () => MlModelRegistry.load() },
    {
      provide: TransferFacts,
      inject: [DataSource],
      useFactory: (db: DataSource) => new TransferFacts(db),
    },
    {
      provide: RuleSetRepository,
      inject: [RedisClient, DataSource, RiskMetrics],
      useFactory: (redis: RedisClient, db: DataSource, metrics: RiskMetrics) =>
        new RuleSetRepository({ redis, db, metrics }),
    },
    {
      provide: OnlineFeatureProvider,
      inject: [TransferFacts, limitsConfig.KEY],
      useFactory: (facts: TransferFacts, limits: ConfigType<typeof limitsConfig>) =>
        new OnlineFeatureProvider({
          facts,
          perTxLimit: limits.transfer.perTx,
        }),
    },
    RiskScoringConsumer,
    GraphSyncConsumer,
    GraphFeatureService,
    MlDelayedShadowScorer,
    { provide: DELAYED_ML_SCORER, useExisting: MlDelayedShadowScorer },
    DelayedGraphScoringService,
  ],
  exports: [
    RiskScoringConsumer,
    GraphSyncConsumer,
    GraphFeatureService,
    MlDelayedShadowScorer,
    { provide: DELAYED_ML_SCORER, useExisting: MlDelayedShadowScorer },
    DelayedGraphScoringService,
  ],
})
export class RiskWorkerModule {}
