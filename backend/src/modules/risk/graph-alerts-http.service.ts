import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { TransactionService } from '@database/transaction.service';
import { AuditService } from '@modules/audit';
import type {
  GraphAlertItemDto,
  GraphAlertListDto,
  GraphAlertPatternDto,
  GraphAlertStatus,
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
  score: number;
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

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

@Injectable()
export class GraphAlertsHttpService {
  constructor(
    private readonly tx: TransactionService,
    private readonly audit: AuditService,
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
                a.score,
                a.detected_at,
                COALESCE(r.status, a.status) AS effective_status,
                r.reviewed_by,
                r.note AS review_note,
                r.reviewed_at
           FROM public.graph_alerts a
           LEFT JOIN public.graph_alert_reviews r ON r.alert_id = a.id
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
           LEFT JOIN public.graph_alert_reviews r ON r.alert_id = a.id`,
      );

      await this.audit.record(manager, {
        actor,
        role: 'operator',
        action: 'graph_alert.list',
        outcome: 'SUCCESS',
        target: { type: 'graph_alert_search', id: correlationId },
        correlationId,
      });

      const items: GraphAlertItemDto[] = rows.map(row => ({
        id: row.id,
        pattern: row.pattern,
        accounts: row.accounts,
        transferIds: row.transfer_ids,
        score: row.score,
        detectedAt: toIso(row.detected_at),
        status: row.effective_status,
        reviewedBy: row.reviewed_by,
        reviewNote: row.review_note,
        reviewedAt: row.reviewed_at ? toIso(row.reviewed_at) : null,
      }));

      return {
        items,
        counts: counts ?? { open: 0, reviewed: 0, dismissed: 0 },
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
      const existing: { id: string }[] = await manager.query(
        'SELECT id::text AS id FROM public.graph_alerts WHERE id = $1::bigint',
        [alertId],
      );
      if (existing.length === 0) {
        throw new NotFoundException('Graph alert not found');
      }

      const inserted: { reviewed_at: Date | string }[] = await manager.query(
        `INSERT INTO public.graph_alert_reviews(alert_id, status, reviewed_by, note)
         VALUES ($1::bigint, $2, $3::uuid, $4)
         ON CONFLICT (alert_id) DO NOTHING
         RETURNING reviewed_at`,
        [alertId, body.status, actor, body.note ?? null],
      );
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

      return {
        alertId,
        status: body.status,
        reviewedAt: toIso(inserted[0].reviewed_at),
      };
    });
  }
}
