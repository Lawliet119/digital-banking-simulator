import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { TransactionService } from '@database/transaction.service';
import { AuditService } from '@modules/audit';
import { parseRuleSet } from './config/rule-set';
import { loadMlModelCatalog } from './ml/model-catalog';
import { validateRiskConfig } from './risk-config-validation';
import type {
  MlActiveConfigDto,
  MlModelsOverviewDto,
  RiskConfigListDto,
  RiskConfigVersionDto,
} from './risk-config-http.dto';
import type { RiskConfigQuery } from './risk-config-http.query';

const FIELDS = 'version,config,created_by AS "createdBy",created_at AS "createdAt"';
const MAX_VERSION = 2_147_483_647;

@Injectable()
export class RiskConfigHttpService {
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly tx: TransactionService,
    private readonly audit: AuditService,
  ) {}

  async latest(): Promise<RiskConfigVersionDto> {
    const [row] = await this.db.query<RiskConfigVersionDto[]>(
      `SELECT ${FIELDS} FROM risk_rule_sets ORDER BY version DESC LIMIT 1`,
    );
    if (!row) throw new NotFoundException('Risk configuration not found');
    return row;
  }

  async get(version: number): Promise<RiskConfigVersionDto> {
    const [row] = await this.db.query<RiskConfigVersionDto[]>(
      `SELECT ${FIELDS} FROM risk_rule_sets WHERE version=$1`,
      [version],
    );
    if (!row) throw new NotFoundException('Risk configuration not found');
    return row;
  }

  async list(query: RiskConfigQuery): Promise<RiskConfigListDto> {
    const rows = await this.db.query<RiskConfigVersionDto[]>(
      `SELECT ${FIELDS} FROM risk_rule_sets
       WHERE ($1::int IS NULL OR version < $1)
       ORDER BY version DESC LIMIT $2`,
      [query.before, query.limit + 1],
    );
    const items = rows.slice(0, query.limit);
    const nextBefore = rows.length > query.limit ? items[items.length - 1].version : null;
    return { items, nextBefore };
  }

  async create(raw: unknown, actor: string, correlationId: string): Promise<RiskConfigVersionDto> {
    const config = validateRiskConfig(raw);
    return this.tx.run(async manager => {
      // All version writers must acquire this lock before reading the current version.
      await manager.query('SELECT pg_advisory_xact_lock($1::int,$2::int)', [20261110, 160]);
      const [latest] = await manager.query<{ version: number }[]>(
        'SELECT COALESCE(MAX(version),0)::int AS version FROM risk_rule_sets',
      );
      if (latest.version >= MAX_VERSION) throw new ConflictException('Risk version limit reached');
      const [created] = await manager.query<RiskConfigVersionDto[]>(
        `INSERT INTO risk_rule_sets(version,config,created_by) VALUES($1,$2::jsonb,$3)
         RETURNING ${FIELDS}`,
        [latest.version + 1, JSON.stringify(config), actor],
      );
      await this.audit.record(manager, {
        actor,
        role: 'admin',
        action: 'risk_config.create',
        outcome: 'SUCCESS',
        target: { type: 'risk_rule_set', id: String(created.version) },
        correlationId,
      });
      return created;
    });
  }

  /** Read-only overview of shipped ML models, their metrics, active rule-set binding, and live shadow counts. */
  async mlModels(): Promise<MlModelsOverviewDto> {
    const [latest] = await this.db.query<{ version: number; config: unknown }[]>(
      'SELECT version, config FROM risk_rule_sets ORDER BY version DESC LIMIT 1',
    );
    let active: MlActiveConfigDto | null = null;
    let activeDelayed: MlActiveConfigDto | null = null;
    if (latest) {
      try {
        const parsed = parseRuleSet(latest.version, latest.config);
        if (parsed.ml) {
          active = {
            ruleSetVersion: latest.version,
            enabled: true,
            shadow: true,
            modelId: parsed.ml.modelId,
            threshold: parsed.ml.threshold,
          };
        }
        if (parsed.model) {
          // ML M9: ONE model; t = 0 is advisory (the shadow card), 24 h and 168 h flag (the delayed card).
          active = {
            ruleSetVersion: latest.version,
            enabled: true,
            shadow: true,
            modelId: parsed.model.modelId,
            threshold: parsed.model.marks[0].threshold,
          };
          activeDelayed = {
            ruleSetVersion: latest.version,
            enabled: true,
            shadow: false,
            modelId: parsed.model.modelId,
            threshold: parsed.model.marks[1].threshold,
          };
        }
        if (parsed.delayedMl) {
          activeDelayed = {
            ruleSetVersion: latest.version,
            enabled: true,
            shadow: !parsed.delayedMl.live,
            modelId: parsed.delayedMl.modelId,
            threshold: parsed.delayedMl.threshold,
          };
        }
      } catch {
        // Legacy or unparsable rule set: treat as no active ML block rather than failing the read.
      }
    }

    const activeThreshold = active?.threshold ?? null;
    const [decisionStats] = await this.db.query<
      { totalDecisions: number; scoredDecisions: number; wouldFlagCount: number }[]
    >(
      `SELECT count(*)::int AS "totalDecisions",
              count(ml_model_id)::int AS "scoredDecisions",
              count(*) FILTER (
                WHERE ml_model_id IS NOT NULL
                  AND $1::float8 IS NOT NULL
                  AND ml_probability >= $1::float8
              )::int AS "wouldFlagCount"
         FROM risk_decisions`,
      [activeThreshold],
    );

    const [delayedStats] = await this.db.query<
      { delayedScoredCount: number; delayedWouldFlagCount: number }[]
    >(
      `SELECT count(*)::int AS "delayedScoredCount",
              count(*) FILTER (WHERE would_flag)::int AS "delayedWouldFlagCount"
         FROM delayed_risk_scores`,
    );

    const catalog = loadMlModelCatalog();
    return {
      ruleSetVersion: latest?.version ?? null,
      active,
      activeDelayed,
      shadowStats: {
        totalDecisions: decisionStats?.totalDecisions ?? 0,
        scoredDecisions: decisionStats?.scoredDecisions ?? 0,
        wouldFlagCount: decisionStats?.wouldFlagCount ?? 0,
        delayedScoredCount: delayedStats?.delayedScoredCount ?? 0,
        delayedWouldFlagCount: delayedStats?.delayedWouldFlagCount ?? 0,
      },
      models: catalog.map(item => ({
        ...item,
        active: active?.modelId === item.modelId,
        activeDelayed: activeDelayed?.modelId === item.modelId,
        shadow:
          (active?.modelId === item.modelId && active.shadow) ||
          (activeDelayed?.modelId === item.modelId && activeDelayed.shadow),
      })),
    };
  }
}
