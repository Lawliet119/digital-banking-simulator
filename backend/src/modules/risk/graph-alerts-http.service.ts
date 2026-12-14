import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { TransactionService } from '@database/transaction.service';
import { AccountHolderReader } from '@modules/accounts';
import { AuditService } from '@modules/audit';
import { closeOpenFlags, openFlagsOfAccountsWhere, reopenLockClosedFlags } from './flag-closing';
import { maskedOwner } from '@common/pii';
import { APPEND_REVIEW_SQL, CURRENT_REVIEW_JOIN } from './graph-alert-review.sql';
import type {
  ReopenGraphAlertResultDto,
  DelayedMlScoreDto,
  GraphAlertDetailDto,
  GraphAlertLockPreviewDto,
  GraphAlertItemDto,
  GraphAlertListDto,
  GraphAlertPatternDto,
  GraphAlertStatus,
  GraphEdgeDto,
  GraphNodeDto,
  GraphNodeRoleDto,
  LinkedFraudFlagDto,
  ReviewGraphAlertDto,
  ReviewGraphAlertResultDto,
} from './graph-alerts-http.dto';

export interface GraphAlertsQuery {
  readonly status?: GraphAlertStatus;
  readonly pattern?: GraphAlertPatternDto;
  readonly limit: number;
}

const VALID_STATUS = new Set<string>(['OPEN', 'REVIEWED', 'DISMISSED']);
const VALID_PATTERN = new Set<string>(['LAYERING_CYCLE', 'SMURF_GATHER', 'PASS_THROUGH']);
const POSITIVE_INT = /^[1-9]\d{0,17}$/;

export function parseGraphAlertsQuery(raw: Record<string, unknown>): GraphAlertsQuery {
  let status: GraphAlertStatus | undefined;
  if (raw.status !== undefined && raw.status !== '') {
    if (typeof raw.status !== 'string' || !VALID_STATUS.has(raw.status)) {
      throw new BadRequestException('Invalid status filter');
    }
    status = raw.status as GraphAlertStatus;
  }

  let pattern: GraphAlertPatternDto | undefined;
  if (raw.pattern !== undefined && raw.pattern !== '') {
    if (typeof raw.pattern !== 'string' || !VALID_PATTERN.has(raw.pattern)) {
      throw new BadRequestException('Invalid pattern filter');
    }
    pattern = raw.pattern as GraphAlertPatternDto;
  }

  let limit = 20;
  if (raw.limit !== undefined && raw.limit !== '') {
    const parsed = Number(raw.limit);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
      throw new BadRequestException('limit must be an integer between 1 and 100');
    }
    limit = parsed;
  }

  return { status, pattern, limit };
}

export function parseGraphAlertId(raw: string): string {
  if (!POSITIVE_INT.test(raw)) {
    throw new BadRequestException('alertId must be a positive integer');
  }
  return raw;
}

interface AlertRow {
  id: string;
  pattern: GraphAlertPatternDto;
  accounts: string[];
  transfer_ids: string[];
  detected_at: Date | string;
  effective_status: GraphAlertStatus;
  reviewed_by: string | null;
  review_note: string | null;
  reviewed_at: Date | string | null;
}

interface CountRow {
  open: number;
  reviewed: number;
  dismissed: number;
}

interface EdgeRow {
  transfer_id: string;
  from_account_id: string;
  to_account_id: string;
  amount: string;
  occurred_at: Date | string;
  fraud_score: number | null;
  risk_level: 'MEDIUM' | 'HIGH' | null;
}

interface LinkedFlagRow {
  transfer_id: string;
  from_account_id: string;
  to_account_id: string;
  amount: string;
  score: number;
  risk_level: 'MEDIUM' | 'HIGH';
  review_status: 'OPEN' | 'CONFIRMED_FRAUD' | 'FALSE_POSITIVE';
  source: 'MODEL' | 'RULES' | 'DELAYED_ML_V2' | 'DELAYED_ML_V3';
  created_at: Date | string;
}

interface DelayedScoreRow {
  transfer_id: string;
  mark_hours: 24 | 168;
  model_id: string;
  probability: number;
  threshold: number;
  score: number | null;
  would_flag: boolean;
  flag_outcome: 'SHADOW' | 'NONE' | 'OPENED' | 'CONFIRMED';
  top_features: { label: string; contribution: number }[];
  scored_at: Date | string;
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapAlertRow(row: AlertRow): GraphAlertItemDto {
  return {
    id: row.id,
    pattern: row.pattern,
    accounts: row.accounts,
    transferIds: row.transfer_ids,
    detectedAt: toIso(row.detected_at),
    status: row.effective_status,
    reviewedBy: row.reviewed_by,
    reviewNote: row.review_note,
    reviewedAt: row.reviewed_at ? toIso(row.reviewed_at) : null,
  };
}

/**
 * Classifies and orders accounts for the interactive graph visualizer so operators immediately
 * see the flow direction: cycle members in traversal order, smurfing source → mules → destination,
 * or pass-through source → intermediary → destination.
 */
export function classifyGraphNodes(
  pattern: GraphAlertPatternDto,
  accountIds: readonly string[],
  edges: readonly Pick<GraphEdgeDto, 'fromAccountId' | 'toAccountId'>[],
): { accountId: string; role: GraphNodeRoleDto; inDegree: number; outDegree: number }[] {
  const inDeg = new Map<string, number>();
  const outDeg = new Map<string, number>();
  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  const addId = (id: string) => {
    if (!seen.has(id)) {
      seen.add(id);
      uniqueIds.push(id);
    }
  };
  for (const id of accountIds) addId(id);
  for (const e of edges) {
    addId(e.fromAccountId);
    addId(e.toAccountId);
    outDeg.set(e.fromAccountId, (outDeg.get(e.fromAccountId) ?? 0) + 1);
    inDeg.set(e.toAccountId, (inDeg.get(e.toAccountId) ?? 0) + 1);
  }

  if (pattern === 'LAYERING_CYCLE') {
    const ordered: string[] = [];
    const pushed = new Set<string>();
    for (const e of edges) {
      if (!pushed.has(e.fromAccountId)) {
        pushed.add(e.fromAccountId);
        ordered.push(e.fromAccountId);
      }
    }
    for (const id of uniqueIds) {
      if (!pushed.has(id)) {
        pushed.add(id);
        ordered.push(id);
      }
    }
    return ordered.map(accountId => ({
      accountId,
      role: 'CYCLE_MEMBER' as const,
      inDegree: inDeg.get(accountId) ?? 0,
      outDegree: outDeg.get(accountId) ?? 0,
    }));
  }

  let sourceId: string | null = null;
  let destinationId: string | null = null;

  if (pattern === 'PASS_THROUGH' && edges.length > 0) {
    sourceId = edges[0].fromAccountId;
    destinationId = edges[edges.length - 1].toAccountId;
    if (destinationId === sourceId) destinationId = null;
  } else {
    // SMURF_GATHER (or fallback): source has highest (out - in), destination has highest (in - out).
    let bestSrcScore = -Infinity;
    let bestDstScore = -Infinity;
    for (const id of uniqueIds) {
      const out = outDeg.get(id) ?? 0;
      const inc = inDeg.get(id) ?? 0;
      if (out > 0 && out - inc > bestSrcScore) {
        bestSrcScore = out - inc;
        sourceId = id;
      }
      if (inc > 0 && inc - out > bestDstScore) {
        bestDstScore = inc - out;
        destinationId = id;
      }
    }
    if (destinationId === sourceId) destinationId = null;
  }

  const roleOf = (id: string): GraphNodeRoleDto => {
    if (id === sourceId) return 'SOURCE';
    if (id === destinationId) return 'DESTINATION';
    return 'INTERMEDIARY';
  };
  const roleOrder: Record<GraphNodeRoleDto, number> = {
    SOURCE: 0,
    INTERMEDIARY: 1,
    DESTINATION: 2,
    CYCLE_MEMBER: 0,
  };

  return uniqueIds
    .map(accountId => ({
      accountId,
      role: roleOf(accountId),
      inDegree: inDeg.get(accountId) ?? 0,
      outDegree: outDeg.get(accountId) ?? 0,
    }))
    .sort((a, b) => roleOrder[a.role] - roleOrder[b.role]);
}

@Injectable()
export class GraphAlertsHttpService {
  constructor(
    private readonly tx: TransactionService,
    private readonly audit: AuditService,
    private readonly holders: AccountHolderReader,
  ) {}

  async list(
    query: GraphAlertsQuery,
    actor: string,
    correlationId: string,
  ): Promise<GraphAlertListDto> {
    return this.tx.run(async manager => {
      const rows: AlertRow[] = await manager.query(
        `SELECT a.id::text AS id,
                a.pattern,
                a.accounts,
                a.transfer_ids,
                a.detected_at,
                COALESCE(r.status, a.status) AS effective_status,
                r.reviewed_by,
                r.note AS review_note,
                r.reviewed_at
           FROM public.graph_alerts a
           ${CURRENT_REVIEW_JOIN}
          WHERE ($1::text IS NULL OR COALESCE(r.status, a.status) = $1)
            AND ($2::text IS NULL OR a.pattern = $2)
          ORDER BY a.detected_at DESC, a.id DESC
          LIMIT $3`,
        [query.status ?? null, query.pattern ?? null, query.limit],
      );

      const [counts]: CountRow[] = await manager.query(
        `SELECT COUNT(*) FILTER (WHERE COALESCE(r.status, a.status) = 'OPEN')::int AS open,
                COUNT(*) FILTER (WHERE COALESCE(r.status, a.status) = 'REVIEWED')::int AS reviewed,
                COUNT(*) FILTER (WHERE COALESCE(r.status, a.status) = 'DISMISSED')::int AS dismissed
           FROM public.graph_alerts a
           ${CURRENT_REVIEW_JOIN}`,
      );

      await this.audit.record(manager, {
        actor,
        role: 'operator',
        action: 'graph_alert.list',
        outcome: 'SUCCESS',
        target: { type: 'graph_alert_search', id: correlationId },
        correlationId,
      });

      const items: GraphAlertItemDto[] = rows.map(mapAlertRow);

      return {
        items,
        counts: counts ?? { open: 0, reviewed: 0, dismissed: 0 },
      };
    });
  }

  async detail(
    alertId: string,
    actor: string,
    correlationId: string,
  ): Promise<GraphAlertDetailDto> {
    return this.tx.run(async manager => {
      const alertRows: AlertRow[] = await manager.query(
        `SELECT a.id::text AS id,
                a.pattern,
                a.accounts,
                a.transfer_ids,
                a.detected_at,
                COALESCE(r.status, a.status) AS effective_status,
                r.reviewed_by,
                r.note AS review_note,
                r.reviewed_at
           FROM public.graph_alerts a
           ${CURRENT_REVIEW_JOIN}
          WHERE a.id = $1::bigint`,
        [alertId],
      );
      if (alertRows.length === 0) {
        throw new NotFoundException('Graph alert not found');
      }
      const alert = mapAlertRow(alertRows[0]);

      const edgeRows: EdgeRow[] = await manager.query(
        `SELECT transfer_id,
                from_account_id,
                to_account_id,
                amount,
                occurred_at,
                fraud_score,
                risk_level
           FROM (
             SELECT t.id::text AS transfer_id,
                    t.from_account_id::text AS from_account_id,
                    t.to_account_id::text AS to_account_id,
                    t.amount::text AS amount,
                    t.created_at AS occurred_at,
                    f.score AS fraud_score,
                    f.risk_level AS risk_level,
                    (t.id = ANY($1::uuid[])) AS is_primary
               FROM public.v_transfer_facts t
               LEFT JOIN public.fraud_flags f ON f.transfer_id = t.id
              WHERE t.id = ANY($1::uuid[])
                 OR (
                   t.type = 'TRANSFER'
                   AND t.status = 'COMPLETED'
                   AND t.from_account_id = ANY($2::uuid[])
                   AND t.to_account_id = ANY($2::uuid[])
                   AND t.from_account_id <> t.to_account_id
                   AND t.created_at >= $3::timestamptz - INTERVAL '24 hours'
                   AND t.created_at <= $3::timestamptz + INTERVAL '24 hours'
                 )
              ORDER BY is_primary DESC, t.created_at ASC, t.id ASC
              LIMIT 40
           ) sub
          ORDER BY occurred_at ASC, transfer_id ASC`,
        [alert.transferIds, alert.accounts, alert.detectedAt],
      );

      const edges: GraphEdgeDto[] = edgeRows.map((row, idx) => ({
        transferId: row.transfer_id,
        fromAccountId: row.from_account_id,
        toAccountId: row.to_account_id,
        amount: row.amount,
        occurredAt: toIso(row.occurred_at),
        stepIndex: idx + 1,
        hasFraudFlag: row.fraud_score !== null,
        fraudScore: row.fraud_score,
        riskLevel: row.risk_level,
      }));

      const classified = classifyGraphNodes(alert.pattern, alert.accounts, edges);

      const linkedFlagRows: LinkedFlagRow[] = await manager.query(
        `SELECT f.transfer_id::text AS transfer_id,
                t.from_account_id::text AS from_account_id,
                t.to_account_id::text AS to_account_id,
                t.amount::text AS amount,
                f.score,
                f.risk_level,
                f.review_status,
                f.source,
                f.created_at
           FROM public.fraud_flags f
           JOIN public.v_transfer_facts t ON t.id = f.transfer_id
          WHERE f.transfer_id = ANY($1::uuid[])
             OR t.from_account_id = ANY($2::uuid[])
             OR t.to_account_id = ANY($2::uuid[])
          ORDER BY f.risk_level ASC, f.created_at DESC
          LIMIT 20`,
        [alert.transferIds, alert.accounts],
      );

      const delayedRows: DelayedScoreRow[] = await manager.query(
        `SELECT transfer_id::text AS transfer_id,
                mark_hours,
                model_id,
                probability,
                threshold,
                score,
                would_flag,
                flag_outcome,
                top_features,
                scored_at
           FROM public.delayed_risk_scores
          WHERE transfer_id = ANY($1::uuid[])
          ORDER BY scored_at DESC
          LIMIT 20`,
        [alert.transferIds],
      );

      const allAccountIds = [
        ...classified.map(n => n.accountId),
        ...linkedFlagRows.flatMap(f => [f.from_account_id, f.to_account_id]),
      ];
      const holderMap = await this.holders.holdersOf(manager, allAccountIds);
      const lockStates = await this.holders.lockStateOf(
        manager,
        classified.map(n => n.accountId),
      );

      const openFlagAccounts = new Set<string>();
      for (const f of linkedFlagRows) {
        if (f.review_status === 'OPEN') {
          openFlagAccounts.add(f.from_account_id);
          openFlagAccounts.add(f.to_account_id);
        }
      }

      const nodes: GraphNodeDto[] = classified.map(n => {
        const holder = holderMap.get(n.accountId);
        const state = lockStates.get(n.accountId);
        return {
          accountId: n.accountId,
          accountNumber: holder?.accountNumber ?? null,
          ownerName: maskedOwner(holder?.ownerName),
          role: n.role,
          inDegree: n.inDegree,
          outDegree: n.outDegree,
          hasOpenFlag: openFlagAccounts.has(n.accountId),
          // A SYSTEM account has no customer: the lock endpoint answers 404 for it, so no status here.
          status: state?.customerId ? state.status : null,
        };
      });

      const linkedFlags: LinkedFraudFlagDto[] = linkedFlagRows.map(f => ({
        transferId: f.transfer_id,
        fromAccountNumber: holderMap.get(f.from_account_id)?.accountNumber ?? null,
        fromOwnerName: maskedOwner(holderMap.get(f.from_account_id)?.ownerName),
        toAccountNumber: holderMap.get(f.to_account_id)?.accountNumber ?? null,
        toOwnerName: maskedOwner(holderMap.get(f.to_account_id)?.ownerName),
        amount: f.amount,
        score: f.score,
        riskLevel: f.risk_level,
        reviewStatus: f.review_status,
        source: f.source,
        createdAt: toIso(f.created_at),
      }));

      const delayedScores: DelayedMlScoreDto[] = delayedRows.map(r => ({
        transferId: r.transfer_id,
        markHours: r.mark_hours,
        modelId: r.model_id,
        probability: r.probability,
        threshold: r.threshold,
        score: r.score,
        wouldFlag: r.would_flag,
        flagOutcome: r.flag_outcome,
        topFeatures: (r.top_features ?? []).map(({ label, contribution }) => ({
          label,
          contribution,
        })),
        scoredAt: toIso(r.scored_at),
      }));

      await this.audit.record(manager, {
        actor,
        role: 'operator',
        action: 'graph_alert.view',
        outcome: 'SUCCESS',
        target: { type: 'graph_alert', id: alertId },
        correlationId,
      });

      return { alert, nodes, edges, linkedFlags, delayedScores };
    });
  }

  /**
   * BL-469: what "Khóa đường dây" would do to each customer account of the alert, before anything is sent: its
   * status, whether it is a donation fund, and the OPEN flags a lock for CONFIRMED_FRAUD closes (same predicate as
   * `closeOpenFlags`), split by side. Read only; audited as a view of the alert.
   */
  async lockPreview(
    alertId: string,
    actor: string,
    correlationId: string,
  ): Promise<GraphAlertLockPreviewDto> {
    return this.tx.run(async manager => {
      const existing: { accounts: string[] }[] = await manager.query(
        'SELECT accounts FROM public.graph_alerts WHERE id = $1::bigint',
        [alertId],
      );
      if (existing.length === 0) {
        throw new NotFoundException('Graph alert not found');
      }
      const ids = [...new Set(existing[0].accounts)];
      const lockStates = await this.holders.lockStateOf(manager, ids);
      const owned = ids.filter(id => lockStates.get(id)?.customerId);
      const holderMap = await this.holders.holdersOf(manager, owned);
      const funds: { id: string }[] = owned.length
        ? await manager.query(
            'SELECT id::text AS id FROM public.accounts WHERE id = ANY($1::uuid[]) AND deferred_credit',
            [owned],
          )
        : [];
      const fundIds = new Set(funds.map(row => row.id));
      const flags: { transfer_id: string; from_id: string; to_id: string }[] = owned.length
        ? await manager.query(
            `SELECT f.transfer_id::text AS transfer_id, t.from_account_id::text AS from_id,
                    t.to_account_id::text AS to_id
               FROM public.fraud_flags f JOIN public.transfers t ON t.id = f.transfer_id
              WHERE ${openFlagsOfAccountsWhere('= ANY($1::uuid[])')}
              ORDER BY f.transfer_id`,
            [owned],
          )
        : [];

      await this.audit.record(manager, {
        actor,
        role: 'operator',
        action: 'graph_alert.view',
        outcome: 'SUCCESS',
        target: { type: 'graph_alert', id: alertId },
        correlationId,
      });

      return {
        alertId,
        accounts: owned.map(accountId => {
          const sent = flags.filter(f => f.from_id === accountId);
          const received = flags.filter(f => f.to_id === accountId);
          const holder = holderMap.get(accountId);
          return {
            accountId,
            accountNumber: holder?.accountNumber ?? null,
            ownerName: maskedOwner(holder?.ownerName),
            status: lockStates.get(accountId)!.status,
            fund: fundIds.has(accountId),
            sentOpenFlags: sent.length,
            receivedOpenFlags: received.length,
            openFlagTransferIds: [
              ...new Set([...sent, ...received].map(f => f.transfer_id)),
            ].sort(),
          };
        }),
      };
    });
  }

  async review(
    alertId: string,
    body: ReviewGraphAlertDto,
    actor: string,
    correlationId: string,
  ): Promise<ReviewGraphAlertResultDto> {
    return this.tx.run(async manager => {
      const existing: { id: string; transfer_ids: string[] }[] = await manager.query(
        'SELECT id::text AS id, transfer_ids FROM public.graph_alerts WHERE id = $1::bigint',
        [alertId],
      );
      if (existing.length === 0) {
        throw new NotFoundException('Graph alert not found');
      }

      // BL-474: a conclusion is the next generation, allowed while the alert has none (never reviewed,
      // or reopened). A concluded alert, or a concurrent conclusion, gives no row: 409.
      const inserted: { reviewed_at: Date | string }[] = await manager.query(APPEND_REVIEW_SQL, [
        alertId,
        body.status,
        actor,
        body.note ?? null,
        ['NONE', 'REOPENED'],
      ]);
      if (inserted.length === 0) {
        throw new ConflictException('Graph alert already reviewed');
      }

      await this.audit.record(manager, {
        actor,
        role: 'operator',
        action: 'graph_alert.review',
        outcome: 'SUCCESS',
        target: { type: 'graph_alert', id: alertId },
        correlationId,
      });

      // ML M10: dismissing a ring says its transfers are normal, so their open flags close as false
      // positives, each with its own review audit line. A flag already concluded stays as it is.
      if (body.status === 'DISMISSED') {
        await closeOpenFlags(
          manager,
          this.audit,
          { transferIds: existing[0].transfer_ids },
          {
            decision: 'FALSE_POSITIVE',
            closedBy: 'RING_DISMISS',
            actor,
            requestCorrelationId: correlationId,
            note: body.note ?? null,
          },
        );
      }

      return {
        alertId,
        status: body.status,
        reviewedAt: toIso(inserted[0].reviewed_at),
      };
    });
  }

  /**
   * BL-474 ("Mở khóa đường dây"): ends the REVIEWED conclusion of an alert with an appended `REOPENED` row
   * (the alert reads OPEN again) and reopens the flags the ring's fraud locks closed
   * (`reopenLockClosedFlags`). The client unlocks the accounts first, through the account endpoint; a flag
   * whose transfer still has an account locked for fraud stays closed. One transaction; audit
   * `graph_alert.reopen` (`count` = flags reopened) and one `fraud_flag.reopen` per flag. 404 for an
   * unknown alert, 409 unless the alert is REVIEWED (or when a concurrent reopen won).
   */
  async reopen(
    alertId: string,
    actor: string,
    correlationId: string,
  ): Promise<ReopenGraphAlertResultDto> {
    return this.tx.run(async manager => {
      const existing: { accounts: string[] }[] = await manager.query(
        'SELECT accounts FROM public.graph_alerts WHERE id = $1::bigint',
        [alertId],
      );
      if (existing.length === 0) {
        throw new NotFoundException('Graph alert not found');
      }
      const inserted: { reviewed_at: Date | string }[] = await manager.query(APPEND_REVIEW_SQL, [
        alertId,
        'REOPENED',
        actor,
        null,
        ['REVIEWED'],
      ]);
      if (inserted.length === 0) {
        throw new ConflictException('Graph alert is not REVIEWED');
      }
      const reopened = await reopenLockClosedFlags(manager, this.audit, existing[0].accounts, {
        actor,
        correlationId,
      });
      await this.audit.record(manager, {
        actor,
        role: 'operator',
        action: 'graph_alert.reopen',
        outcome: 'SUCCESS',
        target: { type: 'graph_alert', id: alertId },
        correlationId,
        metadata: { count: reopened.length },
      });
      return {
        alertId,
        status: 'OPEN',
        reopenedFlagTransferIds: reopened,
        reopenedAt: toIso(inserted[0].reviewed_at),
      };
    });
  }
}
