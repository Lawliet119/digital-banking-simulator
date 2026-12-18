import { Module } from '@nestjs/common';
import { AccountsModule } from '@modules/accounts';
import { AuditModule } from '@modules/audit';
import { IdentityModule } from '@modules/identity';
import { LedgerModule, LedgerReadModule } from '@modules/ledger';
import { CreateStaffAction } from './actions/create-staff.action';
import { ActionCatalogService } from './actions/catalog';
import { AdminWorkflowController } from './admin/admin-workflow.controller';
import { AdminWorkflowService } from './admin/admin-workflow.service';
import { ConfirmLockAction } from './actions/confirm-lock.action';
import { DepositAction } from './actions/deposit.action';
import { ReleaseLockAction } from './actions/release-lock.action';
import { ReviewLockAction } from './actions/review-lock.action';
import { AccountContextReader } from './account-context.reader';
import { DepositAllowance } from './deposit-allowance';
import { InstanceSecrets } from './instance-secrets';
import { DisputeController } from './dispute/dispute.controller';
import { DisputeService } from './dispute/dispute.service';
import { DISPUTE_WINDOW_DAYS, disputeWindowDays } from './dispute/eligibility';
import { TaskInputs } from './task-inputs';
import { FILE_STORAGE, fileStorageFrom } from './files/file-storage';
import { WorkflowFiles } from './files/workflow-files.service';
import { WorkflowFilesController } from './files/workflow-files.controller';
import { WorkflowEngine } from './engine/workflow-engine';
import { StaffDirectoryService } from './staff/staff-directory.service';
import { WorkflowController } from './workflow.controller';
import { WorkflowService } from './workflow.service';

@Module({
  imports: [AccountsModule, AuditModule, IdentityModule, LedgerModule, LedgerReadModule],
  controllers: [
    WorkflowController,
    WorkflowFilesController,
    AdminWorkflowController,
    DisputeController,
  ],
  providers: [
    { provide: FILE_STORAGE, useFactory: () => fileStorageFrom(process.env) },
    WorkflowFiles,
    StaffDirectoryService,
    DepositAllowance,
    AccountContextReader,
    InstanceSecrets,
    TaskInputs,
    DisputeService,
    { provide: DISPUTE_WINDOW_DAYS, useFactory: () => disputeWindowDays(process.env) },
    CreateStaffAction,
    DepositAction,
    ReviewLockAction,
    ConfirmLockAction,
    ReleaseLockAction,
    ActionCatalogService,
    WorkflowEngine,
    WorkflowService,
    AdminWorkflowService,
  ],
})
export class WorkflowModule {}
