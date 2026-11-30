import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { donationSummaryConfig } from '@config/donation-summary.config';
import { sqsConfig } from '@config/sqs.config';
import { SqsModule } from '@libs/sqs';
import { AuditModule } from '@modules/audit';
import { DonationSummaryService } from './donation-summary.service';
import { NotificationConsumer } from './notification.consumer';

/** Worker-only (`workerModules`): the consumer also checks `runsWorkers()` before it polls. */
@Module({
  imports: [
    ConfigModule.forFeature(sqsConfig),
    ConfigModule.forFeature(donationSummaryConfig),
    SqsModule,
    AuditModule,
  ],
  providers: [NotificationConsumer, DonationSummaryService],
  exports: [NotificationConsumer, DonationSummaryService],
})
export class NotificationModule {}
