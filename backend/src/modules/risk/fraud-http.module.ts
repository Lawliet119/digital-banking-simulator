import { Module } from '@nestjs/common';
import { AccountsModule } from '@modules/accounts';
import { AuditModule } from '@modules/audit';
import { FraudHttpController } from './fraud-http.controller';
import { FraudHttpService } from './fraud-http.service';
import { FraudLockListener } from './fraud-lock.listener';
import { GraphAlertsHttpController } from './graph-alerts-http.controller';
import { GraphAlertsHttpService } from './graph-alerts-http.service';

@Module({
  imports: [AccountsModule, AuditModule],
  controllers: [FraudHttpController, GraphAlertsHttpController],
  providers: [FraudHttpService, GraphAlertsHttpService, FraudLockListener],
})
export class FraudHttpModule {}
