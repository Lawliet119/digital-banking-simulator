import type { DynamicModule, Type } from '@nestjs/common';
import { AppRole, runsHttp, runsWorkers } from '@common/app-role/app-role';
import { AuditModule } from './audit';
import { AuditHttpModule } from './audit/audit-http.module';
import { HealthModule } from './health';
import { IdentityModule, SessionRevocationModule } from './identity';
import { OutboxModule, OutboxRelayModule } from './outbox';
import { NotificationHttpModule, NotificationModule } from './notification';
import { AccountsModule } from './accounts';
import { RiskModule, RiskWorkerModule } from './risk';
import { FraudHttpModule } from './risk/fraud-http.module';
import { LedgerModule, LedgerReconciliationModule } from './ledger';
import { RiskConfigHttpModule } from './risk/risk-config-http.module';
import { WorkflowModule } from './workflow';

type ModuleRef = Type<unknown> | DynamicModule;

/**
 * Where each module is registered. This file is the single place that decides which role loads
 * what; see README.md in this folder for the rules.
 *
 * Add a module to `apiModules` when it only serves HTTP (controllers), to `workerModules` when it
 * only runs consumers/schedulers, and to `sharedModules` when it has both. A shared module that
 * starts a consumer must guard it with `runsWorkers()` so an `api` instance never polls a queue.
 */
const sharedModules: ModuleRef[] = [
  OutboxModule,
  AuditModule,
  RiskModule,
  // A module that other modules only import (AccountsModule is imported by LedgerModule) does not
  // need to be listed for each role: Nest resolves it through the importer. AccountsModule sits in
  // apiModules so an `api` instance fails at boot if its providers ever stop resolving.
];

const apiModules: ModuleRef[] = [
  RiskConfigHttpModule,
  SessionRevocationModule,
  HealthModule,
  IdentityModule,
  AccountsModule,
  LedgerModule,
  AuditHttpModule,
  FraudHttpModule,
  NotificationHttpModule,
  WorkflowModule,
];

const workerModules: ModuleRef[] = [
  OutboxRelayModule,
  NotificationModule,
  LedgerReconciliationModule,
  RiskWorkerModule,
];

/** The module list for the given role (defaults to the current process's `APP_ROLE`). */
export function modulesForRole(role?: AppRole): ModuleRef[] {
  return [
    ...sharedModules,
    ...(runsHttp(role) ? apiModules : []),
    ...(runsWorkers(role) ? workerModules : []),
  ];
}
