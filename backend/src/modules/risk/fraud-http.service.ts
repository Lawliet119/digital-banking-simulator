import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { TransactionService } from '@database/transaction.service';
import { AccountHolderReader, AccountNumberReader } from '@modules/accounts';
import { AuditReason, AuditService } from '@modules/audit';
import { buildHistorySql, transferCorrelationId, type TransactionItemDto } from '@modules/ledger';
import { ErrorCode } from '@common/errors/error-code.enum';
import {
  FraudDetailDto,
  FraudFlagDto,
  FraudListDto,
  FraudMarkDto,
  FraudMlFeatureDto,
  FraudSummaryDto,
  RelatedGraphAlertDto,
  ReviewFraudDto,
} from './fraud-http.dto';
import { maskedOwner } from '@common/pii';
import { buildListSql, cursorFor, type FraudQuery } from './fraud-http.query';
import { CURRENT_REVIEW_JOIN } from './graph-alert-review.sql';

const PROJECTION = `f.transfer_id AS "transferId", t.from_account_id AS "fromAccountId",
 t.to_account_id AS "toAccountId", t.amount::text AS amount, f.score, f.risk_level AS "riskLevel",
 f.review_status AS "reviewStatus", f.rule_set_version AS "ruleSetVersion", f.source,
 to_char(f.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt"`;

/** The first rule set of the one score (ML M10): flags of older versions carry no marks. */
const FIRST_ONE_SCORE_VERSION = 7;
const MARK_HOURS = [0, 24, 168] as const;

const levelOf = (score: number): 'MEDIUM' | 'HIGH' | 'LOW' =>
  score >= 80 ? 'HIGH' : score >= 50 ? 'MEDIUM' : 'LOW';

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
      fromOwnerName: maskedOwner(holders.get(row.fromAccountId)?.ownerName),
      toAccountNumber: holders.get(row.toAccountId)?.accountNumber ?? null,
      toOwnerName: maskedOwner(holders.get(row.toAccountId)?.ownerName),
    }));
  }

  /**
   * The score of every mark for one flag. Mark 0 is the decision's own score; 24 h and 168 h are in
   * `delayed_risk_scores`. A mark with no stored result is PENDING while the flag is open and CLOSED once an
   * operator reviewed it. The dossier closes by itself after the 168-hour mark, or on review; scores stay.
   * Flags of rule sets older than 7 have no marks.
   */
  private async marksOf(
    manager: EntityManager,
    transferId: string,
    flag: FlagRow & { decidedAt: string; decisionScore: number },
  ): Promise<{ marks: FraudMarkDto[]; caseState: FraudDetailDto['caseState'] }> {
    const stored = await manager.query<
      { mark_hours: number; score: number | null; scored_at: Date | string }[]
    >(
      `SELECT mark_hours, score, scored_at
         FROM public.delayed_risk_scores WHERE transfer_id = $1::uuid ORDER BY mark_hours`,
      [transferId],
    );
    const iso = (value: Date | string) =>
      (value instanceof Date ? value : new Date(value)).toISOString();
    const closed = flag.reviewStatus !== 'OPEN';
    const lastDone = stored.some(row => row.mark_hours === 168);
    const caseState: FraudDetailDto['caseState'] = closed
      ? 'CLOSED_REVIEWED'
      : lastDone
        ? 'CLOSED_AFTER_7_DAYS'
        : 'OPEN';
    if (flag.ruleSetVersion < FIRST_ONE_SCORE_VERSION) return { marks: [], caseState };
    const marks = MARK_HOURS.map((hours): FraudMarkDto => {
      if (hours === 0) {
        return {
          hours,
          state: 'DONE',
          score: flag.decisionScore,
          level: levelOf(flag.decisionScore),
          scoredAt: flag.decidedAt,
        };
      }
      const row = stored.find(r => r.mark_hours === hours);
      if (row && row.score !== null) {
        return {
          hours,
          state: 'DONE',
          score: row.score,
          level: levelOf(row.score),
          scoredAt: iso(row.scored_at),
        };
      }
      return {
        hours,
        state: closed ? 'CLOSED' : 'PENDING',
        score: null,
        level: null,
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
      const rows = await manager.query<
        (FlagRow & {
          decidedAt: string;
          decisionScore: number;
          closedByAction: FraudDetailDto['closedByAction'];
          reasons: { label: string; contribution: number }[] | null;
        })[]
      >(
        `SELECT ${PROJECTION},
        to_char(d.decided_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "decidedAt",
        d.rule_score AS "decisionScore", f.ml_top_features AS reasons,
        f.closed_by_action AS "closedByAction"
        FROM fraud_flags f JOIN risk_decisions d ON d.transfer_id = f.transfer_id
        JOIN v_transfer_facts t ON t.id = f.transfer_id WHERE f.transfer_id = $1`,
        [id],
      );
      if (!rows.length) throw new NotFoundException('Fraud flag not found');
      const { decidedAt, decisionScore, reasons, closedByAction, ...flagRow } = rows[0];
      const topFeatures: FraudMlFeatureDto[] = (reasons ?? []).map(({ label, contribution }) => ({
        label,
        contribution,
      }));
      const { marks, caseState } = await this.marksOf(manager, id, {
        ...flagRow,
        decidedAt,
        decisionScore,
      });

      const graphAlertRows = await manager.query<
        {
          id: string;
          pattern: 'LAYERING_CYCLE' | 'SMURF_GATHER' | 'PASS_THROUGH';
          status: 'OPEN' | 'REVIEWED' | 'DISMISSED';
          detected_at: Date | string;
          account_count: number;
          transfer_count: number;
        }[]
      >(
        `SELECT a.id::text AS id,
                a.pattern,
                COALESCE(r.status, a.status) AS status,
                a.detected_at,
                cardinality(a.accounts)::int AS account_count,
                cardinality(a.transfer_ids)::int AS transfer_count
           FROM public.graph_alerts a
           ${CURRENT_REVIEW_JOIN}
          WHERE $1::uuid = ANY(a.transfer_ids)
             OR $2::uuid = ANY(a.accounts)
             OR $3::uuid = ANY(a.accounts)
          ORDER BY a.detected_at DESC, a.id DESC
          LIMIT 10`,
        [id, rows[0].fromAccountId, rows[0].toAccountId],
      );
      const relatedGraphAlerts: RelatedGraphAlertDto[] = graphAlertRows.map(g => ({
        id: g.id,
        pattern: g.pattern,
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
      const [flag] = await this.named(manager, [flagRow]);
      const lockStates = await this.holders.lockStateOf(manager, [
        flag.fromAccountId,
        flag.toAccountId,
      ]);
      const last4 = await this.holders.idNumberLast4Of(manager, [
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
        fromIdNumberLast4: last4.get(flag.fromAccountId) ?? null,
        toIdNumberLast4: last4.get(flag.toAccountId) ?? null,
        decidedAt,
        closedByAction,
        topFeatures,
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
        reviewed_by = $3, reviewed_at = clock_timestamp(), review_note = $4, closed_by_action = 'REVIEW'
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
          closedBy: 'REVIEW',
        },
      });
      return { transferId: id, reviewStatus: body.decision };
    });
  }
}
