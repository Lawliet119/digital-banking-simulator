import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { TransactionService } from '@database/transaction.service';
import { AccountHolderReader, AccountNumberReader } from '@modules/accounts';
import { AuditReason, AuditService } from '@modules/audit';
import { buildHistorySql, transferCorrelationId, type TransactionItemDto } from '@modules/ledger';
import { ErrorCode } from '@common/errors/error-code.enum';
import {
  FraudDelayedMlDto,
  FraudDetailDto,
  FraudFlagDto,
  FraudListDto,
  FraudMarkDto,
  FraudMlDto,
  FraudSummaryDto,
  RelatedGraphAlertDto,
  ReviewFraudDto,
} from './fraud-http.dto';
import { buildListSql, cursorFor, type FraudQuery } from './fraud-http.query';

const PROJECTION = `f.transfer_id AS "transferId", t.from_account_id AS "fromAccountId",
 t.to_account_id AS "toAccountId", t.amount::text AS amount, f.score, f.risk_level AS "riskLevel",
 f.review_status AS "reviewStatus", f.rule_set_version AS "ruleSetVersion", f.source,
 to_char(f.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt"`;

/**
 * The model result of a decision (ML M4), as the staff see it. The three `ml_*` columns are all NULL or
 * all set (a CHECK), so one of them tells which; the threshold is the one of the rule set the decision
 * was made under, not the current one. Only what a reviewer needs is returned: no feature values.
 */
const ML_SQL = `SELECT d.ml_model_id AS "modelId", d.ml_probability AS probability,
  d.ml_top_features AS "topFeatures",
  COALESCE(s.config #>> '{ml,threshold}', s.config #>> '{model,marks,0,threshold}')::float8 AS threshold
  FROM risk_decisions d JOIN risk_rule_sets s ON s.version = d.rule_set_version
  WHERE d.transfer_id = $1 AND d.ml_model_id IS NOT NULL`;

/** A flag as the SQL returns it, before the two accounts are named. */
type FlagRow = Omit<
  FraudFlagDto,
  'fromAccountNumber' | 'fromOwnerName' | 'toAccountNumber' | 'toOwnerName'
>;

@Injectable()
export class FraudHttpService {
  constructor(
    private readonly tx: TransactionService,
    private readonly audit: AuditService,
    private readonly accountNumbers: AccountNumberReader,
    private readonly holders: AccountHolderReader,
  ) {}

  /** Adds the number and owner name of both accounts: the operator recognises people, not ids. */
  private async named<T extends FlagRow>(
    manager: EntityManager,
    rows: T[],
  ): Promise<
    (T &
      Pick<
        FraudFlagDto,
        'fromAccountNumber' | 'fromOwnerName' | 'toAccountNumber' | 'toOwnerName'
      >)[]
  > {
    const holders = await this.holders.holdersOf(
      manager,
      rows.flatMap(row => [row.fromAccountId, row.toAccountId]),
    );
    return rows.map(row => ({
      ...row,
      fromAccountNumber: holders.get(row.fromAccountId)?.accountNumber ?? null,
      fromOwnerName: holders.get(row.fromAccountId)?.ownerName ?? null,
      toAccountNumber: holders.get(row.toAccountId)?.accountNumber ?? null,
      toOwnerName: holders.get(row.toAccountId)?.ownerName ?? null,
    }));
  }

  /** The shadow model's result for a transfer, or `null` when no model ran for it. */
  private async mlOf(manager: EntityManager, transferId: string): Promise<FraudMlDto | null> {
    const [row] = await manager.query<
      {
        modelId: string;
        probability: number;
        topFeatures: { label: string; contribution: number }[];
        threshold: number | null;
      }[]
    >(ML_SQL, [transferId]);
    // A decision with a model result under a rule set that has no `ml` block cannot be written by the
    // worker; if a hand-written row ever looked like that, show nothing rather than a made-up threshold.
    if (!row || row.threshold === null) return null;
    return {
      modelId: row.modelId,
      probability: row.probability,
      threshold: row.threshold,
      topFeatures: row.topFeatures.map(({ label, contribution }) => ({ label, contribution })),
    };
  }

  /**
   * Every mark of the three-mark model for one flag (ML M9), under the rule set the decision was made with.
   * A mark with a stored result is DONE and shows the threshold it had then. One without is PENDING while
   * the flag is open and the 7 days are not over, else CLOSED: the dossier closes by itself after the 168-hour
   * mark, or when an operator reviews the flag, and what was scored and flagged stays.
   * Under a rule set older than 6 there are no marks; `ml` and `delayedMl` tell that story.
   */
  private async marksOf(
    manager: EntityManager,
    transferId: string,
    ml: FraudMlDto | null,
    flag: FlagRow & { decidedAt: string },
  ): Promise<{ marks: FraudMarkDto[]; caseState: FraudDetailDto['caseState'] }> {
    const [cfg] = await manager.query<
      {
        model: {
          modelId: string;
          marks: { hours: number; threshold: number; role: string }[];
        } | null;
      }[]
    >(`SELECT s.config -> 'model' AS model FROM risk_rule_sets s WHERE s.version = $1`, [
      flag.ruleSetVersion,
    ]);
    const model = cfg?.model;
    if (!model || !Array.isArray(model.marks)) return { marks: [], caseState: null };
    const stored = await manager.query<
      {
        mark_hours: number;
        model_id: string;
        probability: number;
        threshold: number;
        would_flag: boolean;
        flag_outcome: 'SHADOW' | 'NONE' | 'OPENED' | 'CONFIRMED';
        top_features: { label: string; contribution: number }[];
        scored_at: Date | string;
      }[]
    >(
      `SELECT mark_hours, model_id, probability, threshold, would_flag, flag_outcome, top_features, scored_at
         FROM public.delayed_risk_scores WHERE transfer_id = $1::uuid ORDER BY mark_hours`,
      [transferId],
    );
    const iso = (value: Date | string) =>
      (value instanceof Date ? value : new Date(value)).toISOString();
    const closed = flag.reviewStatus !== 'OPEN';
    const lastDone = stored.some(row => row.mark_hours === 168);
    // The dossier needs no table of its own: it is open until an operator reviews the flag or the 168-hour
    // mark has been scored, and both are already stored. Closing deletes nothing.
    const caseState: FraudDetailDto['caseState'] = closed
      ? 'CLOSED_REVIEWED'
      : lastDone
        ? 'CLOSED_AFTER_7_DAYS'
        : 'OPEN';
    const marks = model.marks.map((mark): FraudMarkDto => {
      const hours = mark.hours as 0 | 24 | 168;
      const role = mark.role as 'ADVISORY' | 'FLAG';
      if (hours === 0) {
        // The t = 0 result is recorded with the decision (`ml`); its role is the rule set's, not the flag's.
        return {
          hours,
          role,
          state: ml ? 'DONE' : 'MISSING',
          modelId: ml?.modelId ?? null,
          probability: ml?.probability ?? null,
          threshold: ml?.threshold ?? null,
          wouldFlag: ml ? ml.probability >= ml.threshold : null,
          flagOutcome: ml ? 'SHADOW' : null,
          topFeatures: ml?.topFeatures ?? [],
          scoredAt: ml ? flag.decidedAt : null,
        };
      }
      const row = stored.find(r => r.mark_hours === hours);
      if (row) {
        return {
          hours,
          role,
          state: 'DONE',
          modelId: row.model_id,
          probability: row.probability,
          threshold: row.threshold,
          wouldFlag: row.would_flag,
          flagOutcome: row.flag_outcome,
          topFeatures: (row.top_features ?? []).map(({ label, contribution }) => ({
            label,
            contribution,
          })),
          scoredAt: iso(row.scored_at),
        };
      }
      return {
        hours,
        role,
        // Nothing scored: still to come while the dossier is open, otherwise closed before the mark.
        state: closed ? 'CLOSED' : 'PENDING',
        modelId: null,
        probability: null,
        threshold: null,
        wouldFlag: null,
        flagOutcome: null,
        topFeatures: [],
        scoredAt: null,
      };
    });
    return { marks, caseState };
  }

  /** How many flags are in each review state. */
  summary(actor: string, correlationId: string): Promise<FraudSummaryDto> {
    return this.tx.run<FraudSummaryDto>(async manager => {
      const rows: { status: string; count: number }[] = await manager.query(
        'SELECT review_status AS status, count(*)::int AS count FROM fraud_flags GROUP BY review_status',
      );
      const count = (status: string) => rows.find(row => row.status === status)?.count ?? 0;
      await this.audit.record(manager, {
        actor,
        role: 'operator',
        action: 'fraud_flag.search',
        outcome: 'SUCCESS',
        target: { type: 'fraud_flag_search', id: correlationId },
        correlationId,
        metadata: { count: rows.reduce((sum, row) => sum + row.count, 0) },
      });
      return {
        open: count('OPEN'),
        confirmedFraud: count('CONFIRMED_FRAUD'),
        falsePositive: count('FALSE_POSITIVE'),
      };
    });
  }

  list(query: FraudQuery, actor: string, correlationId: string): Promise<FraudListDto> {
    return this.tx.run(async manager => {
      const page = buildListSql(query, PROJECTION);
      const rows: FlagRow[] = await manager.query(page.sql, page.parameters);
      const items = await this.named(manager, rows.slice(0, query.limit));
      await this.audit.record(manager, {
        actor,
        role: 'operator',
        action: 'fraud_flag.search',
        outcome: 'SUCCESS',
        target: { type: 'fraud_flag_search', id: correlationId },
        correlationId,
        metadata: { count: items.length },
      });
      return {
        items,
        nextCursor: rows.length > query.limit ? cursorFor(query, items[items.length - 1]) : null,
      };
    });
  }

  detail(id: string, actor: string, correlationId: string): Promise<FraudDetailDto> {
    return this.tx.run(async manager => {
      const rows = await manager.query<(FlagRow & { decidedAt: string })[]>(
        `SELECT ${PROJECTION},
        to_char(d.decided_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "decidedAt"
        FROM fraud_flags f JOIN risk_decisions d ON d.transfer_id = f.transfer_id
        JOIN v_transfer_facts t ON t.id = f.transfer_id WHERE f.transfer_id = $1`,
        [id],
      );
      if (!rows.length) throw new NotFoundException('Fraud flag not found');
      const hits = await manager.query<FraudDetailDto['hits']>(
        `SELECT rule_id AS "ruleId", weight, explanation
        FROM fraud_rule_hits WHERE transfer_id = $1 ORDER BY rule_id`,
        [id],
      );
      const ml = await this.mlOf(manager, id);
      const [delayedRow] = await manager.query<
        {
          model_id: string;
          probability: number;
          threshold: number;
          would_flag: boolean;
          flag_outcome: 'SHADOW' | 'NONE' | 'OPENED' | 'CONFIRMED';
          top_features: { label: string; contribution: number }[];
          scored_at: Date | string;
        }[]
      >(
        `SELECT model_id, probability, threshold, would_flag, flag_outcome, top_features, scored_at
           FROM public.delayed_risk_scores
          WHERE transfer_id = $1::uuid
          ORDER BY scored_at DESC
          LIMIT 1`,
        [id],
      );
      const { marks, caseState } = await this.marksOf(manager, id, ml, rows[0]);
      const delayedMl: FraudDelayedMlDto | null = delayedRow
        ? {
            modelId: delayedRow.model_id,
            probability: delayedRow.probability,
            threshold: delayedRow.threshold,
            wouldFlag: delayedRow.would_flag,
            flagOutcome: delayedRow.flag_outcome,
            topFeatures: (delayedRow.top_features ?? []).map(({ label, contribution }) => ({
              label,
              contribution,
            })),
            scoredAt:
              delayedRow.scored_at instanceof Date
                ? delayedRow.scored_at.toISOString()
                : new Date(delayedRow.scored_at).toISOString(),
          }
        : null;

      const graphAlertRows = await manager.query<
        {
          id: string;
          pattern: 'LAYERING_CYCLE' | 'SMURF_GATHER' | 'PASS_THROUGH';
          score: number;
          status: 'OPEN' | 'REVIEWED' | 'DISMISSED';
          detected_at: Date | string;
          account_count: number;
          transfer_count: number;
        }[]
      >(
        `SELECT a.id::text AS id,
                a.pattern,
                a.score,
                COALESCE(r.status, a.status) AS status,
                a.detected_at,
                cardinality(a.accounts)::int AS account_count,
                cardinality(a.transfer_ids)::int AS transfer_count
           FROM public.graph_alerts a
           LEFT JOIN public.graph_alert_reviews r ON r.alert_id = a.id
          WHERE $1::uuid = ANY(a.transfer_ids)
             OR $2::uuid = ANY(a.accounts)
             OR $3::uuid = ANY(a.accounts)
          ORDER BY a.score DESC, a.detected_at DESC
          LIMIT 10`,
        [id, rows[0].fromAccountId, rows[0].toAccountId],
      );
      const relatedGraphAlerts: RelatedGraphAlertDto[] = graphAlertRows.map(g => ({
        id: g.id,
        pattern: g.pattern,
        score: g.score,
        status: g.status,
        detectedAt:
          g.detected_at instanceof Date
            ? g.detected_at.toISOString()
            : new Date(g.detected_at).toISOString(),
        accountCount: g.account_count,
        transferCount: g.transfer_count,
      }));

      const history = buildHistorySql(rows[0].fromAccountId, {
        from: null,
        to: null,
        cursor: null,
        limit: 10,
      });
      const movements = await manager.query<
        Omit<TransactionItemDto, 'counterpartyAccountNumber'>[]
      >(history.sql, history.parameters);
      const numbers = await this.accountNumbers.numbersOf(
        manager,
        movements.flatMap(row => (row.counterpartyAccountId ? [row.counterpartyAccountId] : [])),
      );
      const recentTransactions = movements.slice(0, 10).map(row => ({
        entryId: row.entryId,
        transferId: row.transferId,
        type: row.type,
        direction: row.direction,
        amount: row.amount,
        balanceAfter: row.balanceAfter,
        counterpartyAccountId: row.counterpartyAccountId,
        counterpartyAccountNumber: row.counterpartyAccountId
          ? (numbers.get(row.counterpartyAccountId) ?? null)
          : null,
        // The staff view of a flag never shows what a customer wrote (ADR-18): the note stays null.
        note: null,
        createdAt: row.createdAt,
      }));
      // BL-226 (DBS-135, AC-8.2): a view of one flag is a step of that transfer's chain, same as
      // the review, so the auditor who looks up the transfer's code sees who opened the flag. The
      // request's own code stays in metadata.id (log lines, response header). The flag was read
      // above, so its transfer exists (foreign key): no fallback to the request code.
      const chainCode = await transferCorrelationId(manager, id);
      if (!chainCode) throw new Error('Transfer of a viewed flag has no correlationId');
      await this.audit.record(manager, {
        actor,
        role: 'operator',
        action: 'fraud_flag.view',
        outcome: 'SUCCESS',
        target: { type: 'fraud_flag', id },
        correlationId: chainCode,
        metadata: { id: correlationId },
      });
      const [flag] = await this.named(manager, rows);
      const lockStates = await this.holders.lockStateOf(manager, [
        flag.fromAccountId,
        flag.toAccountId,
      ]);
      const fromState = lockStates.get(flag.fromAccountId);
      const toState = lockStates.get(flag.toAccountId);
      return {
        ...flag,
        // A SYSTEM account has no customer: the lock endpoint answers 404 for it, so no status here.
        fromAccountStatus: fromState?.customerId ? fromState.status : null,
        toAccountStatus: toState?.customerId ? toState.status : null,
        sameOwner: !!fromState?.customerId && fromState.customerId === toState?.customerId,
        hits,
        ml,
        delayedMl,
        marks,
        caseState,
        relatedGraphAlerts,
        recentTransactions,
      };
    });
  }

  review(
    id: string,
    body: ReviewFraudDto,
    actor: string,
    correlationId: string,
  ): Promise<{ transferId: string; reviewStatus: string }> {
    return this.tx.run(async manager => {
      // RETURNING is required: TypeORM PostgreSQL UPDATE returns [rows, affectedCount].
      const result = await manager.query<[Array<{ transfer_id: string }>, number]>(
        `UPDATE fraud_flags SET review_status = $2,
        reviewed_by = $3, reviewed_at = clock_timestamp(), review_note = $4
        WHERE transfer_id = $1 AND review_status = 'OPEN' RETURNING transfer_id`,
        [id, body.decision, actor, body.note ?? null],
      );
      if (!result[1]) {
        const found = await manager.query<unknown[]>(
          'SELECT 1 FROM fraud_flags WHERE transfer_id = $1',
          [id],
        );
        if (!found.length) throw new NotFoundException('Fraud flag not found');
        throw new ConflictException({
          errorCode: ErrorCode.FLAG_ALREADY_REVIEWED,
          message: 'Fraud flag already reviewed',
        });
      }
      // DBS-135 (AC-8.2): the review is a step of the transfer's chain, so its audit line carries
      // the code of the transfer, not the code of this request. The request's own code stays in
      // metadata.id, which keeps the line linked to this request's log lines and response header.
      // No fallback to the request code: a missing transfer cannot happen after the UPDATE above
      // (foreign key), so fail the transaction rather than file the line under the wrong chain.
      const chainCode = await transferCorrelationId(manager, id);
      if (!chainCode) throw new Error('Transfer of a reviewed flag has no correlationId');
      await this.audit.record(manager, {
        actor,
        role: 'operator',
        action: 'fraud_flag.review',
        outcome: 'SUCCESS',
        target: { type: 'fraud_flag', id },
        correlationId: chainCode,
        metadata: {
          reason:
            body.decision === 'CONFIRMED_FRAUD'
              ? AuditReason.CONFIRMED_FRAUD
              : AuditReason.FRAUD_FALSE_POSITIVE,
          id: correlationId,
        },
      });
      return { transferId: id, reviewStatus: body.decision };
    });
  }
}
