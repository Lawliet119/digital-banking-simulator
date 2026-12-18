import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { TransactionService } from '@database/transaction.service';
import { Clock } from '@common/clock';
import { AccountsService, TransactionPinService, TransferOtpService } from '@modules/accounts';
import { AuditReason, AuditService } from '@modules/audit';
import { OutboxWriter } from '@modules/outbox';
import type { RejectReason } from '@common/errors/reject-reason';
import {
  creditBalance,
  debitBalance,
  formatBalance,
  formatMoney,
  parseBalance,
  parsePositiveMoney,
} from '@common/money';
import type { TransferCompleted } from '@common/events';
import { TransferDto, TransferResultDto } from './transfer.dto';
import {
  FUNDING_ACCOUNT_ID,
  LedgerPostingService,
  type StoredResponse,
} from './ledger-posting.service';
import { SyncGuardService, vietnamDay } from './sync-guard.service';
import { AccountConcurrencyLimiter } from './account-concurrency.limiter';
import { TemporarilyBusyError } from '@common/errors/temporarily-busy.error';
import { ErrorCode } from '@common/errors/error-code.enum';

class SourceOwnershipChangedError extends Error {}
/** ADR-27: other transfers took today's total over the threshold after the first look. */
class OtpNeededError extends Error {}

type Outcome =
  | { kind: 'replay'; stored: StoredResponse }
  | { kind: 'done'; reason: RejectReason | null; result: Record<string, unknown> };

/** Audit action of a DENIED source check (AccountOwnershipAction); success and REJECTED use 'transfer'. */
const DENIED_ACTION = 'ledger.transfer' as const;

@Injectable()
export class TransferService {
  constructor(
    private readonly tx: TransactionService,
    private readonly accounts: AccountsService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxWriter,
    private readonly posting: LedgerPostingService,
    private readonly guard: SyncGuardService,
    private readonly limiter: AccountConcurrencyLimiter,
    private readonly pin: TransactionPinService,
    private readonly otp: TransferOtpService,
    private readonly clock: Clock,
  ) {}

  async transfer(
    actor: string,
    sub: string,
    key: string,
    body: TransferDto,
    correlationId: string,
  ): Promise<TransferResultDto> {
    const fromId = body.fromAccountId.toLowerCase(),
      toId = body.toAccountId.toLowerCase();
    if (fromId === toId) throw new BadRequestException('Source and destination must be distinct');
    const amount = parsePositiveMoney(body.amount);
    // Before BEGIN: getOwnedAccount audits a foreign/missing/SYSTEM source as DENIED in its own
    // transaction (and fails closed) before it throws the 404, so nothing more to record here.
    await this.accounts.getOwnedAccount(fromId, {
      userId: actor,
      role: 'customer',
      action: DENIED_ACTION,
      correlationId,
    });
    // ADR-18: the PIN is checked in its own committed transaction BEFORE the transfer's one, so a
    // wrong PIN creates no transfer, leaves the Idempotency-Key unspent and keeps its failure count.
    // It is never part of the request fingerprint below.
    await this.pin.verify(actor, body.transactionPin, correlationId);
    // ADR-17: the donor's choices for the fund page. Absent keys keep the hash of a plain transfer
    // unchanged, so keys stored before these fields existed still replay; a different message under
    // the same key is a different request (422 IDEMPOTENCY_KEY_REUSED).
    const note =
      body.message !== undefined || body.showName === false
        ? { message: body.message ?? null, showName: body.showName !== false }
        : undefined;
    const hash = this.posting.hashRequest('/v1/transfers', {
      amount: formatMoney(amount),
      fromAccountId: fromId,
      toAccountId: toId,
      ...(note?.message != null && { message: note.message }),
      ...(note && !note.showName && { showName: 'false' }),
    });
    // ADR-27: a large transfer, or one past the day's threshold, also carries the code mailed for
    // exactly this body and key. A code that is sent is always judged. A retry of a request that
    // already finished needs none: it only replays the stored answer.
    const day = vietnamDay(this.clock.now());
    const { needsOtp, spent } = await this.tx.run(async manager => {
      const needsOtp =
        body.transactionOtp !== undefined ||
        (await this.otp.requiredFor(manager, actor, amount, day));
      return {
        needsOtp,
        spent: needsOtp && (await this.posting.isKeySpent(manager, actor, key, hash)),
      };
    });
    const otpRequest = {
      userId: actor,
      sub,
      idempotencyKey: key,
      requestHash: hash,
      toAccountId: toId,
      amount,
      code: body.transactionOtp,
      correlationId,
    };
    if (needsOtp && !spent) await this.otp.verify(otpRequest);
    // Bulkhead slots of the attempt in flight; held until the transaction has ended (commit included).
    let release: (() => void) | undefined;
    try {
      const outcome = await this.tx.run<Outcome>(async manager => {
        // A retried attempt (deadlock) starts again from here and takes its slots again.
        release?.();
        release = undefined;
        const stored = await this.posting.claimKey(manager, actor, key, hash);
        if (stored) return { kind: 'replay', stored };
        // The key that let this request skip the code was deleted by the retention job since: without
        // a code this would be a new large transfer. Throwing rolls the claim back.
        if (spent)
          throw new UnprocessableEntityException({
            errorCode: ErrorCode.TRANSACTION_OTP_EXPIRED,
            message: 'The code can no longer be used; ask for a new one',
          });
        // ADR-17: a deferred-credit (donation) destination is never locked. Thousands of donors would
        // otherwise queue on its row; its CREDIT line is written in batches by the settlement job.
        const found =
          toId === FUNDING_ACCOUNT_ID
            ? undefined
            : await this.accounts.findDeferredCreditTarget(toId, manager);
        const deferred =
          found && found.type !== 'SYSTEM' && found.customerId !== null && found.userId !== null
            ? found
            : undefined;
        // The funding account (ADR-09) is the only SYSTEM account and has a fixed, guessable id. A
        // customer may name it as destination, so never lock it here: that would queue behind every
        // deposit, which holds this row for its whole transaction, and end in a 503 instead of the
        // 422 this destination always gets. If another SYSTEM account is ever added, extend this check.
        const lockIds = toId === FUNDING_ACCOUNT_ID || deferred ? [fromId] : [fromId, toId];
        // Bulkhead: refuse before queueing on a row that already has too many transfers waiting in
        // this task. The throw rolls back the claimed key, so the client may retry with the same one.
        release = this.limiter.tryAcquire(lockIds);
        if (!release)
          throw new TemporarilyBusyError('Too many transfers on this account right now');
        const locked = await this.accounts.lockForUpdate(lockIds, manager);
        const source = locked.find(a => a.id === fromId),
          target = deferred ?? locked.find(a => a.id === toId);
        // Authorization reads never supply the money snapshot; check ownership again under lock.
        if (
          !source ||
          source.type === 'SYSTEM' ||
          source.customerId === null ||
          source.userId !== actor
        )
          throw new SourceOwnershipChangedError();
        const customerTarget =
          target && target.type !== 'SYSTEM' && target.customerId !== null && target.userId !== null
            ? target
            : undefined;
        const fromBefore = parseBalance(source.balance);
        // Always awaited: a Promise is truthy and would refuse every transfer (SyncGuardService).
        const reason = deferred
          ? await this.guard.checkDeferredCreditGuards(manager, source, deferred, amount)
          : await this.guard.checkGuards(
              manager,
              source,
              customerTarget && locked.find(a => a.id === customerTarget.id),
              amount,
            );
        // The first look was without a lock: transfers sent in parallel all pass it. Ask again while
        // no other one of this customer can commit; the throw rolls back the claimed key.
        if (!reason && !needsOtp && (await this.otp.requiredUnderLock(manager, actor, amount, day)))
          throw new OtpNeededError();
        // Overflow is a capacity/invariant error, never a business rejection after a failed SQL write.
        const fromAfter = reason ? undefined : debitBalance(fromBefore, amount);
        // A deferred credit has no destination balance yet: the settlement job computes it.
        const toAfter =
          reason || deferred
            ? undefined
            : creditBalance(parseBalance(customerTarget!.balance), amount);
        const transfer = await this.posting.insertTransfer(manager, {
          type: 'TRANSFER',
          fromAccountId: fromId,
          toAccountId: customerTarget?.id ?? null,
          amount,
          rejectReason: reason ?? null,
          actor,
          correlationId,
        });
        if (!reason && deferred && fromAfter !== undefined) {
          await this.posting.postDeferredCredit(manager, {
            transferId: transfer.id,
            debitAccountId: fromId,
            creditAccountId: deferred.id,
            amount,
            debitBalanceAfter: fromAfter,
            note,
          });
        } else if (!reason && customerTarget && fromAfter !== undefined && toAfter !== undefined) {
          await this.posting.postDoubleEntry(manager, {
            transferId: transfer.id,
            debitAccountId: fromId,
            creditAccountId: customerTarget.id,
            amount,
            debitBalanceAfter: fromAfter,
            creditBalanceAfter: toAfter,
            ...(body.message !== undefined && { note: { message: body.message } }),
          });
        }
        await this.audit.record(manager, {
          actor,
          role: 'customer',
          action: 'transfer',
          outcome: reason ? 'REJECTED' : 'SUCCESS',
          target: { type: 'transfer', id: transfer.id },
          correlationId,
          metadata: reason ? { id: toId, reason } : { id: toId },
        });
        if (!reason && customerTarget) {
          const event: TransferCompleted = {
            eventId: randomUUID(),
            eventType: 'TransferCompleted',
            occurredAt: transfer.created_at.toISOString(),
            correlationId,
            transferId: transfer.id,
            type: 'TRANSFER',
            fromAccountId: fromId,
            toAccountId: customerTarget.id,
            amount: formatMoney(amount),
            fromBalanceBefore: formatBalance(fromBefore),
            fromAccountCreatedAt: source.createdAt.toISOString(),
            toAccountCreatedAt: customerTarget.createdAt.toISOString(),
            fromUserId: source.userId,
            toUserId: customerTarget.userId!,
            sameOwner: source.userId === customerTarget.userId,
          };
          await this.outbox.add(manager, event);
        }
        const result: Record<string, unknown> = reason
          ? { errorCode: reason, transferId: transfer.id, message: 'Transfer rejected' }
          : { transferId: transfer.id, status: 'COMPLETED' as const };
        await this.posting.storeResult(manager, actor, key, transfer.id, {
          code: reason ? 422 : 201,
          body: result,
        });
        return { kind: 'done', reason, result };
      });
      // Business rejection must commit its transfer, audit and key before the HTTP exception.
      if (outcome.kind === 'replay') return this.posting.replay<TransferResultDto>(outcome.stored);
      if (outcome.reason) throw new UnprocessableEntityException(outcome.result);
      return outcome.result as unknown as TransferResultDto;
    } catch (error) {
      // Never open a second transaction from inside TransactionService's retryable callback.
      if (error instanceof SourceOwnershipChangedError)
        return this.deny(actor, fromId, correlationId);
      if (error instanceof OtpNeededError) {
        // Sending a mail takes time: give the slots back first. Without a code this always throws.
        release?.();
        release = undefined;
        await this.otp.verify(otpRequest);
      }
      throw error;
    } finally {
      release?.();
    }
  }

  private async deny(actor: string, sourceId: string, correlationId: string): Promise<never> {
    await this.audit.recordDenied({
      actor,
      role: 'customer',
      action: DENIED_ACTION,
      target: { type: 'account', id: sourceId },
      correlationId,
      metadata: { reason: AuditReason.NOT_OWNER },
    });
    throw new NotFoundException('Account not found');
  }
}
