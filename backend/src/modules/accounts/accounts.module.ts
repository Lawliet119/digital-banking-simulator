import { Module } from '@nestjs/common';
import { AccountsService } from './accounts.service';
import { MailModule } from '@common/mail';
import { AuditModule } from '@modules/audit';
import { IdentityModule } from '@modules/identity';
import { OutboxModule } from '@modules/outbox';
import { CustomerProfileService } from './customer-profile.service';
import { TransactionPinService } from './transaction-pin.service';
import { TransferOtpService } from './transfer-otp.service';
import { CustomersController } from './customers.controller';
import { AccountOpeningService } from './account-opening.service';
import { AccountsController } from './accounts.controller';
import { AccountHolderReader } from './account-holder.reader';
import { ApprovalRequestStore } from './approval-requests';
import { AccountLockHooks } from './account-lock-hooks';
import { AccountReviewLockService } from './account-review-lock.service';
import { AccountNumberReader } from './account-number.reader';
import { AccountQueryService } from './account-query.service';
import { OperatorAccountSearchService } from './operator-account-search.service';
import { OperatorDeferredCreditService } from './operator-deferred-credit.service';
import { OperatorAccountsController } from './operator-accounts.controller';

@Module({
  imports: [AuditModule, IdentityModule, MailModule, OutboxModule],
  controllers: [CustomersController, AccountsController, OperatorAccountsController],
  providers: [
    AccountsService,
    CustomerProfileService,
    TransactionPinService,
    TransferOtpService,
    AccountOpeningService,
    AccountQueryService,
    AccountNumberReader,
    AccountHolderReader,
    AccountLockHooks,
    AccountReviewLockService,
    OperatorAccountSearchService,
    OperatorDeferredCreditService,
    ApprovalRequestStore,
  ],
  exports: [
    AccountsService,
    AccountNumberReader,
    AccountHolderReader,
    AccountLockHooks,
    AccountReviewLockService,
    TransactionPinService,
    TransferOtpService,
    ApprovalRequestStore,
  ],
})
export class AccountsModule {}
