import { riskTimeMilliseconds } from '../risk-time';
import {
  MIN_HISTORY_FOR_MEDIAN,
  type FeatureProvider,
  type Features,
  type TransferEvent,
} from './feature-provider';
import { TransferFacts } from './transfer-facts';
import { deriveMlFeatures, type MlFeatures } from '../ml/ml-features';

export interface OnlineFeatureProviderDeps {
  readonly facts: TransferFacts;
  /** Maximum amount of one transfer; a "small" transfer is under a tenth of it. */
  readonly perTxLimit: bigint;
}

/**
 * SQL-authoritative features, read before the consumer's decision transaction.
 * Delivery order is not commit order: a Redis coverage timestamp cannot prove that
 * every committed transfer has been consumed. Always read the committed facts.
 * Windows use event time at millisecond resolution; R3/R6 retain event snapshots.
 * The three SELECTs share one `REPEATABLE READ READ ONLY` snapshot (`TransferFacts.snapshot`).
 * SQL failures reject extraction so the consumer can retry, never score partial facts.
 */
export class OnlineFeatureProvider implements FeatureProvider {
  private readonly facts: TransferFacts;
  private readonly perTxLimit: bigint;

  constructor(deps: OnlineFeatureProviderDeps) {
    this.facts = deps.facts;
    this.perTxLimit = deps.perTxLimit;
  }

  async extract(event: TransferEvent): Promise<Features> {
    const occMs = riskTimeMilliseconds(event.occurredAt);
    // One snapshot for all three SELECTs (BL-187): they all see the same committed facts. They run
    // one after another on the snapshot's single connection; the driver deprecates queueing
    // several queries on one client, and PostgreSQL would execute them serially anyway.
    // `accountFacts` answers history (R2), velocity (R1) and outflow (R6) from one scan of the
    // account's transfers (DBS-173); R4 and R5 keep their own queries.
    const [
      { history, velocity: transfers, outflow },
      recipients,
      reverseTransferOccurredAt,
      reciprocalTransfers30d,
    ] = await this.facts.snapshot(
      async facts =>
        [
          await facts.accountFacts(event.fromAccountId, event.transferId, occMs, this.perTxLimit),
          await facts.newRecipientCount(event.fromAccountId, occMs),
          await facts.reverseTransfer(event.fromAccountId, event.toAccountId, occMs),
          await facts.reciprocalTransfers(event.fromAccountId, event.toAccountId, occMs),
        ] as const,
    );
    // Preserve the reference R1 contract even when the current row is not visible.
    const current = transfers.includesCurrent ? 0 : 1;
    const txCount10m = transfers.tenMinutes + current;
    const txCount1h = transfers.hour + current;
    return {
      txCount10m,
      txCount1h,
      historyCount30d: history.count,
      medianAmount30dTimes2: history.count >= MIN_HISTORY_FOR_MEDIAN ? history.median2 : null,
      reverseTransferOccurredAt,
      reciprocalTransfers30d,
      newRecipients1h: recipients,
      distinctRecipients24h: outflow.distinctRecipients,
      sumOut24h: outflow.sum,
      smallTxCount24h: outflow.small,
    };
  }

  /**
   * The fifteen historical ML features (plan §4.1) of a completed transfer, from the committed facts.
   * The same rules as `extract`: one `REPEATABLE READ READ ONLY` snapshot, one statement at a time,
   * and a failed read rejects instead of returning partial numbers.
   *
   * "This transfer included" holds even if its row is not visible yet: the statements say whether it
   * is (`currentVisible`), and what it would have added to a total or a distinct set is added here.
   * A fund that takes donations through staff review (`accounts.deferred_credit`, ADR-17) is paid
   * by thousands of different people; its sender count is set to 1 and is not queried at all.
   */
  async extractMl(event: TransferEvent): Promise<MlFeatures> {
    const occMs = riskTimeMilliseconds(event.occurredAt);
    const amount = BigInt(event.amount);
    const { sender, inflow, senders } = await this.facts.snapshot(async facts => {
      const sender = await facts.mlSender(
        event.fromAccountId,
        event.toAccountId,
        event.transferId,
        occMs,
      );
      const inflow = await facts.mlInflow(event.fromAccountId, occMs);
      const deferred = await facts.isDeferredCredit(event.toAccountId);
      const senders = deferred
        ? 1
        : await facts
            .mlSenders(event.fromAccountId, event.toAccountId, occMs)
            .then(found => found.senders + (found.senderIn ? 0 : 1));
      return { sender, inflow, senders };
    });
    const missing = sender.currentVisible ? 0 : 1;
    // A transfer to oneself that is already visible sits in the money received: take it back out.
    const ownLoop =
      sender.currentVisible && event.fromAccountId === event.toAccountId ? amount : 0n;
    return deriveMlFeatures({
      occMs,
      amount,
      count1m: sender.count1m + missing,
      count1h: sender.count1h + missing,
      sum1h: sender.sum1h + (missing ? amount : 0n),
      previous: sender.previous,
      uniqueRecipients1h: sender.recipients1h + (sender.toIn1h ? 0 : 1),
      uniqueRecipients24h: sender.recipients24h + (sender.toIn24h ? 0 : 1),
      uniqueSenders24h: senders,
      firstTime: sender.firstTime,
      inflow24h: inflow - ownLoop,
      outflow24h: sender.sum24h + (missing ? amount : 0n),
    });
  }
}
