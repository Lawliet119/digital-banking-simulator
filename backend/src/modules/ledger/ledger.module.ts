import { Module } from '@nestjs/common';
import { Clock, SystemClock } from '@common/clock';
import { AccountsModule } from '@modules/accounts';
import { AuditModule } from '@modules/audit';
import { OutboxModule } from '@modules/outbox';
import { AccountTransactionsController } from './account-transactions.controller';
import { CustomerInsightsController } from './customer-insights.controller';
import { CustomerInsightsService } from './customer-insights.service';
import { DepositService } from './deposit.service';
import { ApprovalsService } from './approvals.service';
import { OperatorApprovalsController } from './operator-approvals.controller';
import { LedgerPostingService } from './ledger-posting.service';
import { OperatorDepositsController } from './operator-deposits.controller';
import { SyncGuardService } from './sync-guard.service';
import { AccountConcurrencyLimiter } from './account-concurrency.limiter';
import { FundsController } from './funds.controller';
import { FundsService } from './funds.service';
import { TransactionHistoryService } from './transaction-history.service';
import { TransferQueryService } from './transfer-query.service';
import { TransferService } from './transfer.service';
import { TransfersController } from './transfers.controller';

@Module({
  imports: [AccountsModule, AuditModule, OutboxModule],
  providers: [
    { provide: Clock, useClass: SystemClock },
    LedgerPostingService,
    DepositService,
    ApprovalsService,
    SyncGuardService,
    AccountConcurrencyLimiter,
    TransferService,
    TransactionHistoryService,
    TransferQueryService,
    CustomerInsightsService,
    FundsService,
  ],
  exports: [DepositService],
  controllers: [
    OperatorDepositsController,
    OperatorApprovalsController,
    TransfersController,
    FundsController,
    AccountTransactionsController,
    CustomerInsightsController,
  ],
})
export class LedgerModule {}
