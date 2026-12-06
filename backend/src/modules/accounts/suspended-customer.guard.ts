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

const HAS_LOCKED_ACCOUNT_SQL = `
SELECT EXISTS (
  SELECT 1 FROM accounts a
  JOIN customers c ON c.id = a.customer_id
  WHERE c.user_id = $1::uuid AND a.status = 'LOCKED'
    AND (a.lock_reason IS NULL OR a.lock_reason IN ('CONFIRMED_FRAUD', 'SUSPICIOUS_ACTIVITY', 'COMPLIANCE_HOLD'))
) AS suspended`;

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
 * One indexed `EXISTS` per customer request; the lock is never cached, so an unlock takes effect at once.
 * A lock for `CUSTOMER_REQUEST` or `OPERATOR_LOCK` freezes that account only (the account checks of each
 * route), the rest of the app stays usable. The 403 never says which reason (BR-13).
 *
 * BL-468: a blocked write (POST, PUT, PATCH, DELETE) also writes an audit line `customer.suspended_attempt`
 * (DENIED, target `<METHOD> <route template>`, reason `ACCOUNT_SUSPENDED`; never the body), at most one per
 * user and minute, in its own transaction. Only the blocked path pays for it: a transaction, an advisory lock
 * and one index lookup on `audit_log (actor_user_id, occurred_at)`. Fail-closed like the role denial (BL-132):
 * if the line cannot be written the error propagates and the customer gets a 500, never a silent 403.
 */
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
    const rows = await this.source.query<{ suspended: boolean }[]>(HAS_LOCKED_ACCOUNT_SQL, [
      user.userId,
    ]);
    if (rows[0]?.suspended) {
      if (WRITE_METHODS.has(request.method)) await this.recordAttempt(request, user);
      throw new HttpException(
        { errorCode: ErrorCode.ACCOUNT_SUSPENDED, message: 'Customer account is suspended' },
        HttpStatus.FORBIDDEN,
      );
    }
    return true;
  }

  private async recordAttempt(
    request: RequestWithUser & RequestWithCorrelationId,
    user: NonNullable<RequestWithUser['user']>,
  ): Promise<void> {
    // Express types `route` as any. Only the path template is read, never `url`/`originalUrl`.
    const route = request.route as { path?: unknown } | undefined;
    const routeTemplate = typeof route?.path === 'string' ? route.path : UNKNOWN_ROUTE;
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
