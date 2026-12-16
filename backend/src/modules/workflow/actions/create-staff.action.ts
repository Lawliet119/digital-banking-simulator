import { Injectable } from '@nestjs/common';
import { AuditService } from '@modules/audit';
import { IdentityService, UserDirectory, UserDirectoryError } from '@modules/identity';
import { StaffDirectoryService, type StaffKind } from '../staff/staff-directory.service';
import type { ActionContext, ActionResult, WorkflowAction } from './action';

const ROLES = new Set(['operator', 'auditor', 'admin']);
const KINDS = new Set(['maker', 'checker']);
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** An optional parameter as it is stored: `null` when the graph has none or the form left it empty. */
const text = (value: string | undefined): string | null => {
  const clean = (value ?? '').normalize('NFC').trim();
  return clean === '' ? null : clean;
};

/**
 * `create_staff_account`: makes the account in the identity provider (which mails the temporary password),
 * then the `users` row and the directory row. The audit line has the new user's id and nothing else:
 * no email, no password.
 */
@Injectable()
export class CreateStaffAction implements WorkflowAction {
  readonly name = 'create_staff_account';
  readonly requiredParams = ['email', 'role'];
  readonly allowedStart = { roles: ['admin'], kind: null } as const;

  constructor(
    private readonly directory: UserDirectory,
    private readonly identity: IdentityService,
    private readonly staff: StaffDirectoryService,
    private readonly audit: AuditService,
  ) {}

  async run(ctx: ActionContext, params: Record<string, string>): Promise<ActionResult> {
    const email = (params.email ?? '').normalize('NFC').trim().toLowerCase();
    const role = params.role;
    const kind = params.kind === undefined || params.kind === '' ? null : params.kind;
    if (email.length > 254 || !EMAIL.test(email) || !ROLES.has(role)) {
      return { ok: false, errorCode: 'INVALID_PARAMS' };
    }
    // A kind goes with an operator and with nobody else.
    if ((role === 'operator') !== (kind !== null) || (kind !== null && !KINDS.has(kind))) {
      return { ok: false, errorCode: 'INVALID_PARAMS' };
    }
    if (await this.staff.findByEmail(ctx.manager, email)) {
      return { ok: false, errorCode: 'STAFF_ALREADY_EXISTS' };
    }
    // Checked before the account is made outside the database; the unique index settles a race.
    const employeeCode = text(params.employeeCode);
    if (employeeCode !== null && (await this.staff.hasEmployeeCode(ctx.manager, employeeCode))) {
      return { ok: false, errorCode: 'STAFF_ALREADY_EXISTS' };
    }
    let sub: string;
    try {
      sub = (await this.directory.createUser({ email, role: role as 'operator' })).sub;
    } catch (error) {
      if (error instanceof UserDirectoryError) {
        return {
          ok: false,
          errorCode:
            error.code === 'ALREADY_EXISTS' ? 'STAFF_ALREADY_EXISTS' : 'STAFF_PROVIDER_FAILED',
        };
      }
      throw error;
    }
    // The account now exists outside the database. If anything below fails the transaction rolls back (and
    // may run again), so take the account back first: otherwise a mailed password signs in to a user with
    // no directory row and no audit line, and the same email can never be created again.
    try {
      const userId = await this.identity.ensureUser(ctx.manager, sub);
      await this.staff.insert(ctx.manager, {
        userId,
        email,
        role: role as 'operator' | 'auditor' | 'admin',
        kind: kind as StaffKind | null,
        viaInstance: ctx.instanceId,
        fullName: text(params.fullName),
        employeeCode,
        branch: text(params.branch),
      });
      await this.audit.record(ctx.manager, {
        actor: ctx.starterId,
        role: 'admin',
        action: 'staff.create',
        outcome: 'SUCCESS',
        target: { type: 'user', id: userId },
        correlationId: ctx.correlationId,
      });
    } catch (error) {
      await this.directory.removeUser(email);
      throw error;
    }
    return { ok: true };
  }
}
