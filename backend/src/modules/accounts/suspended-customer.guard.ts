import {
  type CanActivate,
  type ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';
import { ErrorCode } from '@common/errors/error-code.enum';
import type { RequestWithCorrelationId } from '@common/middleware/correlation-id.middleware';
import { TransactionService } from '@database/transaction.service';
import { actorRoleOf, AuditService } from '@modules/audit';
import { ROLES_KEY, rolesFromGroups, type RequestWithUser } from '@modules/identity';

/**
 * NULL when nothing suspends the customer. `UNDER_REVIEW` only while every blocking lock is a review a
 * checker has yet to decide (ADR-26); any other blocking lock makes it `LOCKED`.
 */
const SUSPENSION_SQL = `
SELECT CASE
         WHEN bool_or(a.lock_reason IS DISTINCT FROM 'UNDER_REVIEW') THEN 'LOCKED'
         WHEN count(*) > 0 THEN 'UNDER_REVIEW'
       END AS suspension
  FROM accounts a
  JOIN customers c ON c.id = a.customer_id
 WHERE c.user_id = $1::uuid AND a.status = 'LOCKED'
   AND (a.lock_reason IS NULL OR a.lock_reason IN ('UNDER_REVIEW', 'CONFIRMED_FRAUD', 'SUSPICIOUS_ACTIVITY', 'COMPLIANCE_HOLD'))`;

/**
 * BL-473: what a suspended customer may still read, as `<METHOD> <route template>`: their accounts and
 * balances, the history of an account, their notifications. An allowlist: a route added later is blocked
 * until it is named here. Every write stays blocked. `GET /v1/customers/me` stays blocked on purpose: every
 * customer page asks for it first, so the app still shows the suspension screen everywhere.
 */
export const SUSPENDED_READ_ROUTES: ReadonlySet<string> = new Set([
  'GET /v1/accounts',
  'GET /v1/accounts/:id',
  'GET /v1/accounts/:id/transactions',
  'GET /v1/notifications',
]);

/** Methods that change something: a blocked one is an attempt worth keeping (BL-468). */
const WRITE_METHODS: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Shown when Express set no route. Never the URL. */
const UNKNOWN_ROUTE = '(unknown route)';

/** One attempt line per user and minute: serialised per user, then written only if the minute has none. */
const ATTEMPT_LOCK_SQL = 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';
const ATTEMPT_SEEN_SQL = `
SELECT EXISTS (
  SELECT 1 FROM audit_log
  WHERE actor_user_id = $1::uuid AND action = 'customer.suspended_attempt'
    AND occurred_at >= date_trunc('minute', clock_timestamp())
) AS seen`;

/**
 * ML M10: a customer with any account LOCKED for an investigation reason (BL-472: `CONFIRMED_FRAUD`,
 * `SUSPICIOUS_ACTIVITY`, `COMPLIANCE_HOLD`, or no recorded reason, a lock from before the column) can use no
 * customer endpoint at all: every route declared `@Roles('customer')` answers 403 `ACCOUNT_SUSPENDED`,
 * and the app shows the suspension screen. Staff routes, public routes and `GET /v1/identity/me` are not
 * customer routes, so they are untouched. Global guard, after `RolesGuard` (it reads `request.user`).
 * BL-473: the reads in `SUSPENDED_READ_ROUTES` pass without the query (a suspended customer still sees
 * their money). One indexed lookup per other customer request; the lock is never cached, so an unlock takes effect at once.
 * A lock for `CUSTOMER_REQUEST` or `OPERATOR_LOCK` freezes that account only (the account checks of each
 * route), the rest of the app stays usable. The 403 says only whether the lock is under review or
 * decided (`suspension`), never which reason (BR-13).
 *
 * BL-468: a blocked write (POST, PUT, PATCH, DELETE) also writes an audit line `customer.suspended_attempt`
 * (DENIED, target `<METHOD> <route template>`, reason `ACCOUNT_SUSPENDED`; never the body), at most one per
 * user and minute, in its own transaction. Only the blocked path pays for it: a transaction, an advisory lock
 * and one index lookup on `audit_log (actor_user_id, occurred_at)`. Fail-closed like the role denial (BL-132):
 * if the line cannot be written the error propagates and the customer gets a 500, never a silent 403.
 */
/** The route template Express matched. Only the template is read, never `url`/`originalUrl`. */
function routeTemplateOf(request: { route?: unknown }): string {
  // Express types `route` as any.
  const route = request.route as { path?: unknown } | undefined;
  return typeof route?.path === 'string' ? route.path : UNKNOWN_ROUTE;
}

@Injectable()
export class SuspendedCustomerGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @InjectDataSource() private readonly source: DataSource,
    private readonly tx: TransactionService,
    private readonly audit: AuditService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const required = this.reflector.getAllAndOverride<unknown>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!Array.isArray(required) || !required.includes('customer')) return true;
    const request = context.switchToHttp().getRequest<RequestWithUser & RequestWithCorrelationId>();
    const user = request.user;
    if (!user || !rolesFromGroups(user.groups).includes('customer')) return true;
    if (SUSPENDED_READ_ROUTES.has(`${request.method} ${routeTemplateOf(request)}`)) return true;
    const rows = await this.source.query<{ suspension: 'UNDER_REVIEW' | 'LOCKED' | null }[]>(
      SUSPENSION_SQL,
      [user.userId],
    );
    const suspension = rows[0]?.suspension;
    if (suspension) {
      if (WRITE_METHODS.has(request.method)) await this.recordAttempt(request, user);
      throw new HttpException(
        {
          errorCode: ErrorCode.ACCOUNT_SUSPENDED,
          suspension,
          message: 'Customer account is suspended',
        },
        HttpStatus.FORBIDDEN,
      );
    }
    return true;
  }

  private async recordAttempt(
    request: RequestWithUser & RequestWithCorrelationId,
    user: NonNullable<RequestWithUser['user']>,
  ): Promise<void> {
    const routeTemplate = routeTemplateOf(request);
    if (!request.correlationId) {
      throw new Error('SuspendedCustomerGuard needs request.correlationId');
    }
    const correlationId = request.correlationId;
    await this.tx.run(async manager => {
      await manager.query(ATTEMPT_LOCK_SQL, [`customer.suspended_attempt:${user.userId}`]);
      const [row] = await manager.query<{ seen: boolean }[]>(ATTEMPT_SEEN_SQL, [user.userId]);
      if (row?.seen) return;
      await this.audit.record(manager, {
        actor: user.userId,
        role: actorRoleOf(rolesFromGroups(user.groups)),
        action: 'customer.suspended_attempt',
        outcome: 'DENIED',
        target: { type: 'route', id: `${request.method} ${routeTemplate}` },
        correlationId,
        metadata: { reason: ErrorCode.ACCOUNT_SUSPENDED },
      });
    });
  }
}
