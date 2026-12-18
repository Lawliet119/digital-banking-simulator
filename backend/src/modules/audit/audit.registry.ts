import { ROLES, type Role } from '@modules/identity';

/**
 * Closed registries for `audit_log.action`, `actor_role` and `target_type` (BL-019). They exist at
 * compile time only: the columns stay open `text` (database-design §4.7) and every string below is
 * a value some caller already stores, so adding a registry changed no row. A typo in a caller now
 * fails `tsc` instead of splitting one action over two spellings in the audit search.
 *
 * To add an action, role or target type, add it here first, then to the doc of the module that
 * writes it (docs/components/audit/01-concept-brief.md lists them with the caller). Do not widen a
 * type to `string` to make a caller compile.
 */

/**
 * Every `audit_log.action` the code writes. Past-tense and noun forms already differ across
 * modules (`transfer` is written on success, `ledger.transfer` on a DENIED source check): that is
 * stored history, so the registry records it as is instead of renaming it.
 */
export const AUDIT_ACTIONS = [
  // Customer
  'account.open',
  'account.list',
  'account.read',
  'account.lookup',
  'account.transactions',
  'account.limits',
  'account.summary',
  'account.recipients',
  'customer.created',
  'customer.read',
  'transfer',
  'ledger.transfer',
  'transfer.read',
  // BL-468: a customer with a suspended app (SuspendedCustomerGuard) tried a write route. One line per user and
  // minute; the route template only, never the body.
  'customer.suspended_attempt',
  // ADR-18: a wrong transaction PIN, and the lock that follows too many of them. Never the PIN.
  'transaction_pin.rejected',
  'transaction_pin.locked',
  // ADR-27: a code mailed for a large transfer, and a wrong one typed. Never the code or the address.
  'transfer_otp.issued',
  'transfer_otp.rejected',
  // Operator
  'operator.account.search',
  // P3: an operator asked to see the full name the staff screens hide. Who, whose account; never the name.
  'pii.reveal',
  // An operator asked to see the whole ID number. Who, whose account; never the number.
  'pii.id_number.reveal',
  'account.lock',
  'account.unlock',
  // ADR-17: an operator turns deferred credit (donation account) on or off.
  'account.deferred_credit.enable',
  'account.deferred_credit.disable',
  'deposit',
  // Maker-checker: a deposit above the threshold or the unlock of an investigation lock waits for a
  // second operator. The maker files (`approval.request`), another operator decides.
  'approval.request',
  'approval.approve',
  'approval.reject',
  'approval.list',
  'fraud_flag.search',
  'fraud_flag.view',
  'fraud_flag.review',
  'fraud_flag.reopen',
  'graph_alert.list',
  'graph_alert.view',
  'graph_alert.review',
  'graph_alert.reopen',
  // Auditor and admin
  'audit.search',
  'risk_config.create',
  // Maker-checker on a new risk configuration: an admin files it, another admin decides.
  'risk_config.request',
  'risk_config.approve',
  'risk_config.reject',
  'risk_config.approvals',
  // ADR-25 workflow engine: an admin made a staff account; someone started a workflow; an assignee decided a task.
  'staff.create',
  'workflow.start',
  'workflow.task.decide',
  'workflow.file.download',
  // The start form of a workflow showed an operator an account's holder, fraud flags and alerts.
  'workflow.account_context.read',
  // ADR-28: a staff member opened a step about a customer's transfer and was shown it.
  'workflow.transfer.read',
  // ADR-25 workflow builder: an admin made a draft, published a version, or retired the published one.
  'workflow.version.create',
  'workflow.version.publish',
  'workflow.version.deactivate',
  // Workers (no logged-in user)
  'notification.sent',
  'fraud.flagged',
  // ML M7: the 24-hour model opened a flag after the transfer (the rules flag is `fraud.flagged`).
  'fraud.flagged_delayed',
  // Any role: refused by RolesGuard (BL-132)
  'access.denied',
] as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[number];

/** The four Cognito roles plus the worker, which acts with no logged-in user. */
export const AUDIT_ACTOR_ROLES = [...ROLES, 'worker'] as const;

/**
 * One role, or a comma-joined list in `ROLES` order for a caller that holds several groups (only
 * the role-denial row, which records every role the guard derived: `operator,auditor`).
 */
export type AuditActorRole = (typeof AUDIT_ACTOR_ROLES)[number] | `${Role},${string}`;

/** Every `audit_log.target_type` the code writes. `target.id` is a UUID or, for a search, a fingerprint or request code. */
export const AUDIT_TARGET_TYPES = [
  'account',
  'account_search',
  'approval_request',
  'audit_search',
  'customer',
  'fraud_flag',
  'fraud_flag_search',
  'graph_alert',
  'graph_alert_search',
  'risk_rule_set',
  /** `<METHOD> <route template>` of a request RolesGuard refused. Never a URL. */
  'route',
  'transfer',
  'user',
  'workflow_instance',
  'workflow_task',
  'workflow_version',
] as const;

export type AuditTargetType = (typeof AUDIT_TARGET_TYPES)[number];

/** Joins the derived roles for `actor_role`. `ROLES` order is kept, so the value is stable. */
export function actorRoleOf(roles: readonly Role[]): AuditActorRole {
  const [first, ...rest] = roles;
  if (first === undefined) {
    throw new Error('actorRoleOf needs at least one role');
  }
  return rest.length === 0 ? first : (`${first},${rest.join(',')}` as const);
}
