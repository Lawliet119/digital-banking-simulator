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
import { ROLES_KEY, rolesFromGroups, type RequestWithUser } from '@modules/identity';

const HAS_LOCKED_ACCOUNT_SQL = `
SELECT EXISTS (
  SELECT 1 FROM accounts a
  JOIN customers c ON c.id = a.customer_id
  WHERE c.user_id = $1::uuid AND a.status = 'LOCKED'
) AS suspended`;

/**
 * ML M10: a customer with any LOCKED account (locked by an operator, e.g. for fraud) can use no
 * customer endpoint at all: every route declared `@Roles('customer')` answers 403 `ACCOUNT_SUSPENDED`,
 * and the app shows the suspension screen. Staff routes, public routes and `GET /v1/identity/me` are not
 * customer routes, so they are untouched. Global guard, after `RolesGuard` (it reads `request.user`).
 * One indexed `EXISTS` per customer request; the lock is never cached, so an unlock takes effect at once.
 */
@Injectable()
export class SuspendedCustomerGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @InjectDataSource() private readonly source: DataSource,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const required = this.reflector.getAllAndOverride<unknown>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!Array.isArray(required) || !required.includes('customer')) return true;
    const request = context.switchToHttp().getRequest<RequestWithUser>();
    const user = request.user;
    if (!user || !rolesFromGroups(user.groups).includes('customer')) return true;
    const rows = await this.source.query<{ suspended: boolean }[]>(HAS_LOCKED_ACCOUNT_SQL, [
      user.userId,
    ]);
    if (rows[0]?.suspended) {
      throw new HttpException(
        { errorCode: ErrorCode.ACCOUNT_SUSPENDED, message: 'Customer account is suspended' },
        HttpStatus.FORBIDDEN,
      );
    }
    return true;
  }
}
