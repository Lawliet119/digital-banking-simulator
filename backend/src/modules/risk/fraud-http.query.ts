import { BadRequestException, Injectable, type PipeTransform } from '@nestjs/common';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const AMOUNT = /^(?:0|[1-9]\d{0,18})$/;
const MAX_BIGINT = 9223372036854775807n;

export const FRAUD_SOURCES = ['MODEL', 'RULES', 'DELAYED_ML_V2', 'DELAYED_ML_V3'] as const;
/** A graph alert id: the `bigint` key of `graph_alerts`, in decimal, no leading zero. */
const GRAPH_ALERT_ID = /^[1-9]\d{0,17}$/;
export const MAX_Q_LENGTH = 100;
const MS_PER_DAY = 86_400_000;
const VN_OFFSET_MS = 7 * 3_600_000;

/** Every filter of the flag queue beyond the review status and the level; `null` is "not asked". */
export interface FraudFilters {
  /** First day, `YYYY-MM-DD` in Vietnam time (UTC+7), the whole day included. */
  from: string | null;
  /** Last day, `YYYY-MM-DD` in Vietnam time, the whole day included. */
  to: string | null;
  source: (typeof FRAUD_SOURCES)[number] | null;
  /** Whole VND, digits only, of the transfer the flag is on. */
  minAmount: string | null;
  maxAmount: string | null;
  /** NFC, trimmed. A digit-only term has its spaces removed, so a grouped number pastes as is. */
  q: string | null;
  /** A graph alert: only flags on one of its transfers (the transfers of one ring). */
  graphAlert: string | null;
}

export interface FraudQuery {
  status: string;
  level: string | null;
  limit: number;
  filters: FraudFilters;
  after: { rank: number; time: string; id: string } | null;
}

/** The filters as the cursor carries them: a cursor from other filters is another list. */
function filterKey(filters: FraudFilters): (string | null)[] {
  return [
    filters.from,
    filters.to,
    filters.source,
    filters.minAmount,
    filters.maxAmount,
    filters.q,
    filters.graphAlert,
  ];
}

export function cursorFor(
  query: FraudQuery,
  row: { riskLevel: string; createdAt: string; transferId: string },
): string {
  return Buffer.from(
    JSON.stringify([
      query.status,
      query.level,
      row.riskLevel === 'HIGH' ? 0 : 1,
      row.createdAt,
      row.transferId,
      filterKey(query.filters),
    ]),
  ).toString('base64url');
}

/** The first instant of `day` in Vietnam (no daylight saving there), as a UTC ISO string. */
export function vietnamDayStartIso(day: string): string {
  return new Date(`${day}T00:00:00+07:00`).toISOString();
}

/** The first instant of the day after `day` in Vietnam: an exclusive upper bound. */
export function vietnamDayEndIso(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00+07:00`) + MS_PER_DAY).toISOString();
}

/** A real calendar day from 2000 to 2999, or not: `2026-02-30` must not roll over to March. */
function isCalendarDay(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = DAY.exec(value);
  if (!match || Number(match[1]) < 2000 || Number(match[1]) > 2999) return false;
  const start = Date.parse(`${value}T00:00:00+07:00`);
  return (
    Number.isFinite(start) && new Date(start + VN_OFFSET_MS).toISOString().slice(0, 10) === value
  );
}

function isAmount(value: unknown): value is string {
  return typeof value === 'string' && AMOUNT.test(value) && BigInt(value) <= MAX_BIGINT;
}

/** A term made only of digits and spaces is an account number (maybe grouped, maybe partial). */
function normalizeTerm(raw: string): string {
  const term = raw.normalize('NFC').trim();
  return /^[0-9 ]+$/.test(term) ? term.replace(/ /g, '') : term;
}

@Injectable()
export class FraudQueryPipe implements PipeTransform<unknown, FraudQuery> {
  transform(value: unknown): FraudQuery {
    const bad = (): never => {
      throw new BadRequestException('Invalid fraud query');
    };
    if (!value || typeof value !== 'object' || Array.isArray(value)) return bad();
    const q = value as Record<string, unknown>;
    const allowed = [
      'review_status',
      'level',
      'limit',
      'cursor',
      'from',
      'to',
      'source',
      'min_amount',
      'max_amount',
      'q',
      'graph_alert',
    ];
    if (Object.keys(q).some(key => !allowed.includes(key))) return bad();
    const status = q.review_status ?? 'OPEN';
    const level = q.level ?? null;
    if (
      typeof status !== 'string' ||
      !['OPEN', 'CONFIRMED_FRAUD', 'FALSE_POSITIVE'].includes(status)
    )
      return bad();
    if (level !== null && (typeof level !== 'string' || !['MEDIUM', 'HIGH'].includes(level)))
      return bad();
    if (
      q.limit !== undefined &&
      (typeof q.limit !== 'string' || !/^(?:[1-9]\d?|100)$/.test(q.limit))
    )
      return bad();

    const filters: FraudFilters = {
      from: null,
      to: null,
      source: null,
      minAmount: null,
      maxAmount: null,
      q: null,
      graphAlert: null,
    };
    if (q.from !== undefined) filters.from = isCalendarDay(q.from) ? q.from : bad();
    if (q.to !== undefined) filters.to = isCalendarDay(q.to) ? q.to : bad();
    if (filters.from !== null && filters.to !== null && filters.from > filters.to) return bad();
    if (q.source !== undefined) {
      if (typeof q.source !== 'string' || !(FRAUD_SOURCES as readonly string[]).includes(q.source))
        return bad();
      filters.source = q.source as FraudFilters['source'];
    }
    if (q.min_amount !== undefined)
      filters.minAmount = isAmount(q.min_amount) ? q.min_amount : bad();
    if (q.max_amount !== undefined)
      filters.maxAmount = isAmount(q.max_amount) ? q.max_amount : bad();
    if (
      filters.minAmount !== null &&
      filters.maxAmount !== null &&
      BigInt(filters.minAmount) > BigInt(filters.maxAmount)
    )
      return bad();
    if (q.q !== undefined) {
      if (typeof q.q !== 'string') return bad();
      const term = normalizeTerm(q.q);
      if (term.length < 1 || [...term].length > MAX_Q_LENGTH || /\p{Cc}/u.test(term)) return bad();
      filters.q = term;
    }
    if (q.graph_alert !== undefined) {
      if (typeof q.graph_alert !== 'string' || !GRAPH_ALERT_ID.test(q.graph_alert)) return bad();
      filters.graphAlert = q.graph_alert;
    }

    const result: FraudQuery = {
      status,
      level,
      limit: Number(q.limit ?? 20),
      filters,
      after: null,
    };
    if (q.cursor !== undefined) {
      if (
        typeof q.cursor !== 'string' ||
        q.cursor.length > 1024 ||
        !/^[A-Za-z0-9_-]+$/.test(q.cursor)
      )
        return bad();
      let decoded: unknown;
      try {
        decoded = JSON.parse(Buffer.from(q.cursor, 'base64url').toString('utf8'));
      } catch {
        return bad();
      }
      if (!Array.isArray(decoded) || decoded.length !== 6) return bad();
      const [s, l, rank, time, id, key] = decoded as unknown[];
      if (
        s !== status ||
        l !== level ||
        // A cursor belongs to the filters it was made under: another filter is another list.
        JSON.stringify(key) !== JSON.stringify(filterKey(filters)) ||
        (rank !== 0 && rank !== 1) ||
        typeof time !== 'string' ||
        !TIME.test(time) ||
        time.startsWith('0000-') ||
        !Number.isFinite(Date.parse(time)) ||
        typeof id !== 'string' ||
        !UUID.test(id)
      )
        return bad();
      // Validate the calendar without using the millisecond Date as the pagination key.
      if (new Date(time).toISOString().slice(0, 23) !== time.slice(0, 23)) return bad();
      result.after = { rank, time, id };
    }
    return result;
  }
}

/**
 * The accounts a `q` names, as the one condition of the `hit` CTE. A term of 12 digits is an
 * account number, looked up exactly (the UNIQUE index); fewer digits is part of a number; anything
 * else is part of the owner's name, folded as `lower(f_unaccent(x))` on both sides (BL-178) so that
 * "nguyen" finds "Nguyễn". The term is always a bind parameter, never text of the SQL. For a name
 * the `\`, `%` and `_` of the term are escaped in SQL after the folding (the full-width forms turn
 * into the plain ones only there), so they match themselves instead of acting as wildcards.
 */
function accountMatch(term: string, param: string): string {
  if (/^[0-9]+$/.test(term)) {
    return term.length === 12
      ? `a.account_number = ${param}::text`
      : `a.account_number LIKE '%' || ${param}::text || '%'`;
  }
  const folded = `lower(public.f_unaccent(${param}::text))`;
  return (
    `lower(public.f_unaccent(c.full_name)) LIKE '%' || ` +
    `replace(replace(replace(${folded}, '\\', '\\\\'), '%', '\\%'), '_', '\\_') || '%' ESCAPE '\\'`
  );
}

/**
 * The page query: every filter is a clause present only when asked, each value one bind parameter,
 * so the plan of the common call (no filter) is the plan it always was. A flag belongs to the day
 * its `created_at` falls on in Vietnam time; `q` keeps a flag if the sender OR the recipient of the
 * transfer is one of the accounts it names.
 */
export function buildListSql(
  query: FraudQuery,
  projection: string,
): { sql: string; parameters: unknown[] } {
  const parameters: unknown[] = [];
  const bind = (value: unknown): string => {
    parameters.push(value);
    return `$${parameters.length}`;
  };
  const { filters } = query;
  const where = [`f.review_status = ${bind(query.status)}`];
  if (query.level !== null) where.push(`f.risk_level = ${bind(query.level)}`);
  if (filters.from !== null)
    where.push(`f.created_at >= ${bind(vietnamDayStartIso(filters.from))}::timestamptz`);
  if (filters.to !== null)
    where.push(`f.created_at < ${bind(vietnamDayEndIso(filters.to))}::timestamptz`);
  if (filters.source !== null) where.push(`f.source = ${bind(filters.source)}`);
  if (filters.minAmount !== null) where.push(`t.amount >= ${bind(filters.minAmount)}::bigint`);
  if (filters.maxAmount !== null) where.push(`t.amount <= ${bind(filters.maxAmount)}::bigint`);
  let cte = '';
  if (filters.q !== null) {
    const param = bind(filters.q);
    const join = /^[0-9]+$/.test(filters.q) ? '' : ' JOIN customers c ON c.id = a.customer_id';
    cte = `WITH hit AS (SELECT a.id FROM accounts a${join} WHERE ${accountMatch(filters.q, param)})\n`;
    where.push(
      '(t.from_account_id IN (SELECT id FROM hit) OR t.to_account_id IN (SELECT id FROM hit))',
    );
  }
  if (filters.graphAlert !== null) {
    where.push(
      `f.transfer_id IN (SELECT unnest(g.transfer_ids) FROM graph_alerts g WHERE g.id = ${bind(filters.graphAlert)}::bigint)`,
    );
  }
  if (query.after) {
    const rank = bind(query.after.rank === 0 ? 'HIGH' : 'MEDIUM');
    const time = bind(query.after.time);
    const id = bind(query.after.id);
    where.push(
      `(f.risk_level > ${rank} OR (f.risk_level = ${rank} AND ` +
        `(f.created_at, f.transfer_id) < (${time}::timestamptz, ${id}::uuid)))`,
    );
  }
  const limit = bind(query.limit + 1);
  return {
    sql:
      `${cte}SELECT ${projection}\nFROM fraud_flags f JOIN v_transfer_facts t ON t.id = f.transfer_id\n` +
      `WHERE ${where.join('\n AND ')}\n` +
      `ORDER BY f.risk_level, f.created_at DESC, f.transfer_id DESC LIMIT ${limit}`,
    parameters,
  };
}
