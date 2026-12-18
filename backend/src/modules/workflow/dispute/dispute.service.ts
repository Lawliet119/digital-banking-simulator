import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { AuditReason, AuditService } from '@modules/audit';
import type { CurrentUserInfo } from '@modules/identity';
import { TransferFactsReader, type TransferFacts } from '@modules/ledger';
import { ErrorCode } from '@common/errors/error-code.enum';
import { TransactionService } from '@database/transaction.service';
import type { WorkflowGraph } from '../graph/graph.types';
import { TaskInputs } from '../task-inputs';
import { WorkflowService } from '../workflow.service';
import type { DisputeDto, OpenDisputeDto } from './dispute.dto';
import { DISPUTE_WINDOW_DAYS, mayBeDisputed } from './eligibility';

export const DISPUTE_WORKFLOW = 'dispute';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const OPEN_STATUSES = ['RUNNING', 'WAITING'];

interface Run {
  id: string;
  status: string;
  input: Record<string, string>;
  createdAt: Date;
  finishedAt: Date | null;
  graph: WorkflowGraph;
}

const notFound = (): NotFoundException => new NotFoundException('Transfer not found');

/**
 * A customer's request to have one of their transfers looked into (ADR-28). The request is a run of the
 * `dispute` workflow; the customer sees only that it is open or answered, and the reply written for them.
 */
@Injectable()
export class DisputeService {
  constructor(
    private readonly tx: TransactionService,
    private readonly audit: AuditService,
    private readonly transfers: TransferFactsReader,
    private readonly workflow: WorkflowService,
    private readonly taskInputs: TaskInputs,
    @Inject(DISPUTE_WINDOW_DAYS) private readonly windowDays: number,
  ) {}

  /** What the receipt of the transfer shows its sender. */
  async view(userId: string, transferId: string, correlationId: string): Promise<DisputeDto> {
    const id = transferId.toLowerCase();
    const found = await this.tx.run(async manager => {
      const transfer = UUID.test(id) ? await this.transfers.of(manager, id) : undefined;
      if (!transfer || transfer.senderUserId !== userId) {
        const receives = transfer?.status === 'COMPLETED' && transfer.recipientUserId === userId;
        return { view: undefined, stranger: !receives };
      }
      return { view: await this.viewOf(manager, userId, transfer), stranger: false };
    });
    if (found.view) return found.view;
    // The recipient is a party to the transfer and simply has nothing to see here; anyone else is logged.
    if (found.stranger) await this.denied(userId, id, correlationId);
    throw notFound();
  }

  async open(
    user: CurrentUserInfo,
    transferId: string,
    idempotencyKey: string,
    body: OpenDisputeDto,
    correlationId: string,
  ): Promise<DisputeDto> {
    const id = transferId.toLowerCase();
    if (!UUID.test(id)) {
      await this.denied(user.userId, id, correlationId);
      throw notFound();
    }
    const input = {
      transferId: id,
      reason: body.reason,
      description: body.description,
      ...(body.attachment ? { attachment: body.attachment } : {}),
    };
    try {
      await this.workflow.startForCustomer(
        user,
        DISPUTE_WORKFLOW,
        idempotencyKey,
        input,
        correlationId,
        {
          route: '/v1/transfers/:id/dispute',
          // One at a time for a transfer: two requests sent together are decided one after the other.
          lock: async manager => {
            await manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
              `dispute:${id}`,
            ]);
          },
          check: manager => this.mayOpen(manager, user.userId, id),
        },
      );
    } catch (error) {
      if (error instanceof NotFoundException) {
        await this.denied(user.userId, id, correlationId);
      }
      throw error;
    }
    return this.view(user.userId, id, correlationId);
  }

  private async mayOpen(manager: EntityManager, userId: string, id: string): Promise<void> {
    const transfer = await this.transfers.of(manager, id);
    if (!transfer || transfer.senderUserId !== userId) throw notFound();
    if (!mayBeDisputed(transfer, userId, this.windowDays, new Date())) {
      throw new UnprocessableEntityException({
        errorCode: ErrorCode.DISPUTE_NOT_ELIGIBLE,
        message: 'This transfer can no longer, or cannot, be disputed',
      });
    }
    const latest = await this.latest(manager, userId, id);
    if (latest && OPEN_STATUSES.includes(latest.status)) {
      throw new ConflictException({
        errorCode: ErrorCode.DISPUTE_ALREADY_OPEN,
        message: 'A request for this transfer is already being handled',
      });
    }
  }

  private async viewOf(
    manager: EntityManager,
    userId: string,
    transfer: TransferFacts,
  ): Promise<DisputeDto> {
    const run = await this.latest(manager, userId, transfer.id);
    // A run that failed answered nobody: the customer may ask again.
    const status =
      !run || run.status === 'FAILED'
        ? 'NONE'
        : OPEN_STATUSES.includes(run.status)
          ? 'OPEN'
          : 'ANSWERED';
    const published = await manager.query<unknown[]>(
      `SELECT 1 FROM workflow_definitions d
         JOIN workflow_versions v ON v.definition_id = d.id AND v.status = 'published'
        WHERE d.key = $1`,
      [DISPUTE_WORKFLOW],
    );
    const canOpen =
      published.length > 0 &&
      status !== 'OPEN' &&
      mayBeDisputed(transfer, userId, this.windowDays, new Date());
    const shown = status === 'NONE' ? undefined : run;
    const values =
      status === 'ANSWERED' && run ? await this.taskInputs.values(manager, run.id, run.graph) : {};
    return {
      canOpen,
      status,
      reason: shown?.input.reason ?? null,
      description: shown?.input.description ?? null,
      openedAt: shown?.createdAt.toISOString() ?? null,
      reply: values.reply ?? null,
      answeredAt: status === 'ANSWERED' ? (run?.finishedAt?.toISOString() ?? null) : null,
    };
  }

  private async latest(
    manager: EntityManager,
    userId: string,
    transferId: string,
  ): Promise<Run | undefined> {
    const rows = await manager.query<Run[]>(
      `SELECT i.id, i.status, i.input, i.created_at AS "createdAt", i.finished_at AS "finishedAt", v.graph
         FROM workflow_instances i
         JOIN workflow_versions v ON v.id = i.version_id
         JOIN workflow_definitions d ON d.id = v.definition_id
        WHERE d.key = $1 AND i.started_by = $2 AND i.input ->> 'transferId' = $3
        ORDER BY i.created_at DESC, i.id DESC LIMIT 1`,
      [DISPUTE_WORKFLOW, userId, transferId],
    );
    return rows[0];
  }

  private async denied(userId: string, id: string, correlationId: string): Promise<void> {
    await this.audit.recordDenied({
      actor: userId,
      role: 'customer',
      action: 'transfer.read',
      target: UUID.test(id) ? { type: 'transfer', id } : { type: 'user', id: userId },
      correlationId,
      metadata: { reason: AuditReason.NOT_OWNER },
    });
  }
}
