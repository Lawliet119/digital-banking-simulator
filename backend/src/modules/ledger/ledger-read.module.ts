import { Module } from '@nestjs/common';
import { LedgerLineReader } from './ledger-line.reader';
import { TransferFactsReader } from './transfer-facts.reader';

/** Read helpers of the ledger for other modules, without the ledger's controllers or posting. */
@Module({
  providers: [LedgerLineReader, TransferFactsReader],
  exports: [LedgerLineReader, TransferFactsReader],
})
export class LedgerReadModule {}
