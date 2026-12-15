export { AuditModule } from './audit.module';
export { AuditService } from './audit.service';
export { AuditReason, AuditMetadataError, AuditTargetError, FLAG_CLOSED_BY } from './audit.types';
export {
  AUDIT_ACTIONS,
  AUDIT_ACTOR_ROLES,
  AUDIT_TARGET_TYPES,
  actorRoleOf,
} from './audit.registry';
export type { AuditAction, AuditActorRole, AuditTargetType } from './audit.registry';
export type {
  AuditOutcome,
  AuditTarget,
  AuditMetadata,
  AuditRecordInput,
  FlagClosedBy,
} from './audit.types';
