import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, type EntityManager } from 'typeorm';
import { limitsConfig } from '@config/limits.config';
import { TransactionService } from '@database/transaction.service';
import {
  ApprovalRequestStore,
  type PendingApprovalDto,
  type RiskConfigApprovalListDto,
} from '@modules/accounts';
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
    private readonly approvals: ApprovalRequestStore,
    @Inject(limitsConfig.KEY) private readonly limits: ConfigType<typeof limitsConfig>,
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

  /**
   * Maker-checker: with `FOUR_EYES_RISK_CONFIG` on (always, outside the test environment) the validated
   * configuration is filed, not written: another admin approves it (`decide`). Validation runs here too, so a
   * request that could never become a version is refused at once.
   */
  async create(
    raw: unknown,
    actor: string,
    correlationId: string,
  ): Promise<RiskConfigVersionDto | PendingApprovalDto> {
    const config = validateRiskConfig(raw);
    if (!this.limits.fourEyesRiskConfig) {
      return this.tx.run(manager =>
        this.insertVersion(manager, config, actor, actor, correlationId),
      );
    }
    return this.tx.run(async manager => {
      const filed = await this.approvals.insertRiskConfig(manager, {
        payload: config,
        makerUserId: actor,
      });
      if (filed.created) {
        await this.audit.record(manager, {
          actor,
          role: 'admin',
          action: 'risk_config.request',
          outcome: 'SUCCESS',
          target: { type: 'approval_request', id: filed.id },
          correlationId,
        });
      }
      return { status: 'PENDING_APPROVAL' as const, approvalId: filed.id };
    });
  }

  /** All version writers must take the advisory lock before reading the current version. */
  private async insertVersion(
    manager: EntityManager,
    config: unknown,
    author: string,
    actor: string,
    correlationId: string,
  ): Promise<RiskConfigVersionDto> {
    await manager.query('SELECT pg_advisory_xact_lock($1::int,$2::int)', [20261110, 160]);
    const [latest] = await manager.query<{ version: number }[]>(
      'SELECT COALESCE(MAX(version),0)::int AS version FROM risk_rule_sets',
    );
    if (latest.version >= MAX_VERSION) throw new ConflictException('Risk version limit reached');
    const [created] = await manager.query<RiskConfigVersionDto[]>(
      `INSERT INTO risk_rule_sets(version,config,created_by) VALUES($1,$2::jsonb,$3)
       RETURNING ${FIELDS}`,
      [latest.version + 1, JSON.stringify(config), author],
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
  }

  async listApprovals(admin: string, correlationId: string): Promise<RiskConfigApprovalListDto> {
    return this.tx.run(async manager => {
      const items = await this.approvals.listRiskConfig(manager, admin);
      await this.audit.record(manager, {
        actor: admin,
        role: 'admin',
        action: 'risk_config.approvals',
        outcome: 'SUCCESS',
        target: { type: 'user', id: admin },
        correlationId,
        metadata: { count: items.length },
      });
      return { items };
    });
  }

  /**
   * The checker's side: approve writes the version in the same transaction as the decision (the maker is
   * its author, the checker the actor of the write); reject changes nothing else. The maker cannot decide
   * (422 APPROVAL_SELF_DECISION, and the database refuses it too); a decided request answers 409.
   */
  async decide(
    checkerId: string,
    approvalId: string,
    approve: boolean,
    correlationId: string,
  ): Promise<{ approvalId: string; status: 'APPROVED' | 'REJECTED'; version: number | null }> {
    const checker = checkerId.toLowerCase();
    return this.tx.run(async manager => {
      const request = await this.approvals.lockForDecision(manager, approvalId, checker);
      if (request.kind !== 'RISK_CONFIG') throw new NotFoundException('Approval request not found');
      let version: number | null = null;
      if (approve) {
        // Validated again: the rules may have changed since it was filed.
        const config = validateRiskConfig(request.payload);
        const created = await this.insertVersion(
          manager,
          config,
          request.makerUserId,
          checker,
          correlationId,
        );
        version = created.version;
      }
      await this.approvals.decide(manager, request.id, {
        status: approve ? 'APPROVED' : 'REJECTED',
        checkerUserId: checker,
        ...(version === null ? {} : { riskRuleVersion: version }),
      });
      await this.audit.record(manager, {
        actor: checker,
        role: 'admin',
        action: approve ? 'risk_config.approve' : 'risk_config.reject',
        outcome: 'SUCCESS',
        target: { type: 'approval_request', id: request.id },
        correlationId,
      });
      return {
        approvalId: request.id,
        status: approve ? ('APPROVED' as const) : ('REJECTED' as const),
        version,
      };
    });
  }

  /** Read-only overview of shipped ML models, their metrics, the model of the latest rule set and what it has scored. */
  async mlModels(): Promise<MlModelsOverviewDto> {
    const [latest] = await this.db.query<{ version: number; config: unknown }[]>(
      'SELECT version, config FROM risk_rule_sets ORDER BY version DESC LIMIT 1',
    );
    let active: MlActiveConfigDto | null = null;
    if (latest) {
      try {
        // The one score (ML M10): ONE model, marks 0 / 24 / 168 with the same open threshold (score 50).
        const { model } = parseRuleSet(latest.version, latest.config);
        active = {
          ruleSetVersion: latest.version,
          modelId: model.modelId,
          threshold: model.marks[0].threshold,
          highThreshold: model.highThreshold,
        };
      } catch {
        // A version written before the one score (history) or an unparsable one: no active model, rather than a failed read.
      }
    }

    const [stats] = await this.db.query<
      { scoredDecisions: number; modelFlagCount: number; markScoreCount: number }[]
    >(
      `SELECT (SELECT count(*) FROM risk_decisions WHERE ml_model_id IS NOT NULL)::int AS "scoredDecisions",
              (SELECT count(*) FROM fraud_flags WHERE source = 'MODEL')::int AS "modelFlagCount",
              (SELECT count(*) FROM delayed_risk_scores WHERE score IS NOT NULL)::int AS "markScoreCount"`,
    );

    const catalog = loadMlModelCatalog();
    return {
      ruleSetVersion: latest?.version ?? null,
      active,
      stats: {
        scoredDecisions: stats?.scoredDecisions ?? 0,
        modelFlagCount: stats?.modelFlagCount ?? 0,
        markScoreCount: stats?.markScoreCount ?? 0,
      },
      models: catalog.map(item => ({ ...item, active: active?.modelId === item.modelId })),
    };
  }
}
