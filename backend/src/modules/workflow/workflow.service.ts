import {
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import type { EntityManager } from 'typeorm';
import { limitsConfig } from '@config/limits.config';
import { TransactionService } from '@database/transaction.service';
import { accountIdByNumber, AccountHolderReader } from '@modules/accounts';
import { AuditService } from '@modules/audit';
import { actorRoleOf } from '@modules/audit';
import type { CurrentUserInfo } from '@modules/identity';
import { ErrorCode } from '@common/errors/error-code.enum';
import { safeErrorMetadata } from '@common/logging/logging.options';
import { maskedOwner } from '@common/pii';
import type { HumanConfig, StartField, WorkflowGraph } from './graph/graph.types';
import { autoKind, cannotReject, formFields, startFields, stepFields } from './graph/form-fields';
import { refsIn, REMAINING_REF, resolveRef } from './graph/expression';
import { validateStartInput, type InputIssue } from './graph/input-validator';
import { AccountContextReader } from './account-context.reader';
import { DepositAllowance } from './deposit-allowance';
import { InstanceSecrets, splitSecrets } from './instance-secrets';
import { WorkflowFiles } from './files/workflow-files.service';
import { noteIssues } from './actions/transfer-note';
import { TaskInputs } from './task-inputs';
import { runWithAfterCommit } from './engine/after-commit';
import { runProgress } from './engine/progress';
import { noAssignee, WorkflowEngine } from './engine/workflow-engine';
import { StaffDirectoryService, type StaffKind } from './staff/staff-directory.service';
import type {
  AccountContextDto,
  DecideResultDto,
  DepositAllowanceDto,
  FieldValueDto,
  InstanceDetailDto,
  ProgressStepDto,
  InstanceSummaryDto,
  StaffMemberDto,
  StaffMeDto,
  StartableWorkflowDto,
  StartResultDto,
  TaskDetailDto,
  TaskHistoryDto,
  TaskSummaryDto,
} from './workflow.dto';

const LIST_LIMIT = 50;

const gone = (message: string) =>
  new NotFoundException({ errorCode: ErrorCode.WORKFLOW_NOT_FOUND, message });

interface Replay {
  id: string;
  status: string;
  key: string;
  input: Record<string, string>;
  /** The graph of the version the instance is pinned to: a retry is read with that form. */
  graph: WorkflowGraph;
}

const sameInput = (a: Record<string, string>, b: Record<string, string>): boolean => {
  const keys = Object.keys(a).sort();
  const other = Object.keys(b).sort();
  return (
    keys.length === other.length && keys.every((key, i) => key === other[i] && a[key] === b[key])
  );
};

/** The string values of a request body that has not been validated yet. */
const textValues = (raw: unknown): Record<string, string> =>
  typeof raw === 'object' && raw !== null && !Array.isArray(raw)
    ? Object.fromEntries(
        Object.entries(raw).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      )
    : {};

/** A form sent with a rejection, or read again for a retry: nothing is required of it. */
const optional = (fields: StartField[]): StartField[] =>
  fields.map(field => ({ ...field, required: false, requiredIf: undefined }));

/**
 * The route a customer starts a workflow through (ADR-28). `lock` is taken and `check` decides, in the
 * start's transaction, before the form is read.
 */
export interface CustomerChannel {
  route: string;
  lock: (manager: EntityManager) => Promise<void>;
  check: (manager: EntityManager) => Promise<void>;
}

@Injectable()
export class WorkflowService {
  private readonly logger = new Logger(WorkflowService.name);

  private readonly effectFailed = (error: unknown): void => {
    this.logger.error(safeErrorMetadata(error), 'Workflow after-commit effect failed');
  };

  constructor(
    private readonly tx: TransactionService,
    private readonly engine: WorkflowEngine,
    private readonly staff: StaffDirectoryService,
    private readonly audit: AuditService,
    private readonly holders: AccountHolderReader,
    private readonly allowance: DepositAllowance,
    private readonly secrets: InstanceSecrets,
    private readonly accountContexts: AccountContextReader,
    private readonly files: WorkflowFiles,
    private readonly taskInputs: TaskInputs,
    @Inject(limitsConfig.KEY) private readonly limits: ConfigType<typeof limitsConfig>,
  ) {}

  /** The published workflows this person may start: their role is in `start_roles` and, when a kind is asked, they have it. */
  startable(user: CurrentUserInfo): Promise<StartableWorkflowDto[]> {
    return this.tx.run(async manager => {
      const rows = await manager.query<
        {
          key: string;
          name: string;
          startKind: StaffKind | null;
          version: number;
          graph: WorkflowGraph;
        }[]
      >(
        `SELECT d.key, d.name, d.start_kind AS "startKind", v.version, v.graph
           FROM workflow_definitions d
           JOIN workflow_versions v ON v.definition_id = d.id AND v.status = 'published'
          WHERE d.start_roles && $1::text[] AND NOT 'customer' = ANY(d.start_roles) ORDER BY d.name`,
        [user.roles],
      );
      const mine = await this.staff.find(manager, user.userId);
      return rows
        .filter(row => row.startKind === null || mine?.kind === row.startKind)
        .map(row => ({
          key: row.key,
          name: row.name,
          version: row.version,
          fields: startFields(row.graph).map(field => this.withLimits(field)),
        }));
    });
  }

  private async findByKey(
    manager: EntityManager,
    userId: string,
    idempotencyKey: string,
  ): Promise<Replay | undefined> {
    const rows = await manager.query<Replay[]>(
      `SELECT i.id, i.status, i.input, d.key, v.graph
         FROM workflow_instances i
         JOIN workflow_versions v ON v.id = i.version_id
         JOIN workflow_definitions d ON d.id = v.definition_id
        WHERE i.started_by = $1 AND i.idempotency_key = $2`,
      [userId, idempotencyKey],
    );
    return rows[0];
  }

  /**
   * The answer to a request whose Idempotency-Key already made an instance. The same key must mean the same
   * request (BR-07): a retry after a lost answer is the first instance, a corrected form under the old key is
   * refused. The body is read with the form of the pinned version, so a publish, a deactivation, a changed
   * limit or a retired approver since the first call does not turn a retry into an error.
   */
  private async replayOf(
    manager: EntityManager,
    found: Replay,
    workflowKey: string,
    rawInput: unknown,
    starterId: string,
  ): Promise<StartResultDto> {
    const fields = optional(startFields(found.graph));
    const checked = await validateStartInput(fields, rawInput, {
      starterId,
      limits: this.limitsForForms(),
      staffLookup: () => Promise.resolve(true),
    });
    const given = checked.ok ? splitSecrets(fields, checked.input) : null;
    // The row holds a citizen id masked, so two ids with the same last digits are told apart by the sealed one.
    if (
      found.key !== workflowKey ||
      !given ||
      !sameInput(
        await this.files.byContent(manager, starterId, fields, found.input),
        await this.files.byContent(manager, starterId, fields, given.stored),
      ) ||
      (Object.keys(given.secrets).length > 0 &&
        !sameInput(await this.secrets.open(manager, found.id), given.secrets))
    ) {
      throw new UnprocessableEntityException({
        errorCode: ErrorCode.IDEMPOTENCY_KEY_REUSED,
        message: 'This Idempotency-Key was used for a different request',
      });
    }
    return { instanceId: found.id, status: found.status };
  }

  /**
   * `requiredIf` compares with a limit by name in the graph; the form only knows numbers, so the server
   * resolves it. A rule on the day's allowance is marked `perAccount`: the form asks again once it knows the account.
   */
  private withLimits(field: StartField): StartField {
    if (!field.requiredIf) return field;
    if (refsIn(field.requiredIf.value).includes(REMAINING_REF)) {
      const value = this.limitsForForms().depositApprovalThreshold;
      const requiredIf = { ...field.requiredIf, value, perAccount: true };
      return { ...field, requiredIf };
    }
    const value = resolveRef(field.requiredIf.value, {
      input: {},
      limits: this.limitsForForms(),
      actor: '',
    });
    return { ...field, requiredIf: { ...field.requiredIf, value } };
  }

  /** Fraud flags and alerts of any account: staff of the counter only, and the look is recorded (BR-10). */
  accountContext(
    user: CurrentUserInfo,
    accountNumber: string,
    correlationId: string,
  ): Promise<AccountContextDto> {
    return this.tx.run(async manager => {
      await this.requireStaff(manager, user);
      const id = await accountIdByNumber(manager, accountNumber);
      if (id) {
        await this.audit.record(manager, {
          actor: user.userId,
          role: actorRoleOf(user.roles),
          action: 'workflow.account_context.read',
          outcome: 'SUCCESS',
          target: { type: 'account', id },
          correlationId,
        });
      }
      return this.accountContexts.context(manager, accountNumber);
    });
  }

  private async requireStaff(manager: EntityManager, user: CurrentUserInfo): Promise<void> {
    if (await this.staff.find(manager, user.userId)) return;
    throw new ForbiddenException({
      errorCode: ErrorCode.STAFF_NOT_REGISTERED,
      message: 'Your account is not in the staff directory',
    });
  }

  /** What a maker may still deposit into an account today without naming a checker. */
  /** What an account took in today is its owner's business: only staff of the counter may ask. */
  depositAllowance(user: CurrentUserInfo, accountNumber: string): Promise<DepositAllowanceDto> {
    return this.tx.run(async manager => {
      await this.requireStaff(manager, user);
      return { remaining: (await this.allowance.remaining(manager, accountNumber)).toString() };
    });
  }

  private limitsForForms(): { depositApprovalThreshold: string } {
    return { depositApprovalThreshold: this.limits.deposit.approvalThreshold.toString() };
  }

  async start(
    user: CurrentUserInfo,
    workflowKey: string,
    idempotencyKey: string,
    rawInput: unknown,
    correlationId: string,
    channel?: CustomerChannel,
  ): Promise<StartResultDto> {
    try {
      return await this.startInTransaction(
        user,
        workflowKey,
        idempotencyKey,
        rawInput,
        correlationId,
        channel,
      );
    } catch (error) {
      // BL-132: a start refused by `start_roles` or the staff kind leaves the same evidence as a 403
      // of RolesGuard. Written after the start's transaction has rolled back, in its own.
      if (error instanceof ForbiddenException) {
        await this.audit.recordRoleDenied({
          userId: user.userId,
          roles: user.roles,
          method: 'POST',
          route: channel?.route ?? '/v1/workflows/:key/start',
          correlationId,
        });
      }
      throw error;
    }
  }

  /**
   * A start by a customer (ADR-28): only the workflows customers start, only through the route that knows
   * what they may ask about, which decides under its own lock before the run is made.
   */
  startForCustomer(
    user: CurrentUserInfo,
    workflowKey: string,
    idempotencyKey: string,
    rawInput: unknown,
    correlationId: string,
    channel: CustomerChannel,
  ): Promise<StartResultDto> {
    return this.start(user, workflowKey, idempotencyKey, rawInput, correlationId, channel);
  }

  private startInTransaction(
    user: CurrentUserInfo,
    workflowKey: string,
    idempotencyKey: string,
    rawInput: unknown,
    correlationId: string,
    channel?: CustomerChannel,
  ): Promise<StartResultDto> {
    return runWithAfterCommit(
      this.tx,
      async (manager, afterCommit) => {
        const replay = await this.findByKey(manager, user.userId, idempotencyKey);
        if (replay) return this.replayOf(manager, replay, workflowKey, rawInput, user.userId);

        const found = await manager.query<
          {
            versionId: string;
            startRoles: string[];
            startKind: StaffKind | null;
            graph: WorkflowGraph;
          }[]
        >(
          `SELECT v.id AS "versionId", d.start_roles AS "startRoles", d.start_kind AS "startKind", v.graph
           FROM workflow_definitions d
           JOIN workflow_versions v ON v.definition_id = d.id AND v.status = 'published'
          WHERE d.key = $1`,
          [workflowKey],
        );
        const definition = found[0];
        if (!definition) throw gone('Workflow does not exist or has no published version');
        // Also refuses a staff member who is a customer too: a transfer is only named by its own route.
        if (
          definition.startRoles.includes('customer') !== (channel !== undefined) ||
          !user.roles.some(role => definition.startRoles.includes(role))
        ) {
          throw new ForbiddenException({
            errorCode: ErrorCode.WORKFLOW_NOT_STARTABLE,
            message: 'Your role cannot start this workflow',
          });
        }
        if (definition.startKind !== null) {
          const mine = await this.staff.find(manager, user.userId);
          if (!mine) {
            throw new ForbiddenException({
              errorCode: ErrorCode.STAFF_NOT_REGISTERED,
              message: 'Your account is not in the staff directory',
            });
          }
          if (mine.kind !== definition.startKind) {
            throw new ForbiddenException({
              errorCode: ErrorCode.WORKFLOW_NOT_STARTABLE,
              message: 'Your kind of operator cannot start this workflow',
            });
          }
        }

        if (channel) {
          await channel.lock(manager);
          // A parallel request with the same key may have committed while this one waited.
          const winner = await this.findByKey(manager, user.userId, idempotencyKey);
          if (winner) return this.replayOf(manager, winner, workflowKey, rawInput, user.userId);
          await channel.check(manager);
        }

        // Locks the accounts this run would deposit into, so the rule of the approver field and the
        // waiting task this run may leave behind are decided together.
        const remaining = await this.allowance.remainingFor(
          manager,
          definition.graph,
          textValues(rawInput),
        );
        const asked = startFields(definition.graph);
        const checked = await validateStartInput(asked, rawInput, {
          starterId: user.userId,
          limits: { ...this.limitsForForms(), depositApprovalRemaining: remaining.toString() },
          staffLookup: async (userId, filter) => {
            const row = await this.staff.find(manager, userId);
            return row?.role === filter.role && row.kind === filter.kind;
          },
          referenceLookup: (kind, value, accountNumber) =>
            this.accountContexts.refersTo(manager, kind, value, accountNumber),
          fileLookup: fileId => this.files.attachable(manager, fileId, user.userId),
        });
        const issues: InputIssue[] = checked.ok
          ? noteIssues(definition.graph, checked.input)
          : checked.issues;
        if (!checked.ok || issues.length > 0) {
          // A retry can reach this point only after its own first request committed, and be refused
          // for what that request did (the day's allowance it used). Its answer is that run.
          const winner = await this.findByKey(manager, user.userId, idempotencyKey);
          if (winner) return this.replayOf(manager, winner, workflowKey, rawInput, user.userId);
          throw new UnprocessableEntityException({
            errorCode: ErrorCode.WORKFLOW_INPUT_INVALID,
            message: 'The form has errors',
            issues,
          });
        }

        // Refused before a run exists when a later step could be given to nobody.
        for (const node of definition.graph.nodes) {
          const kind =
            node.type === 'human' ? autoKind((node.config as HumanConfig).assignee) : null;
          if (kind && !(await this.staff.hasOperator(manager, kind, user.userId))) {
            throw noAssignee();
          }
        }

        const { stored, secrets } = splitSecrets(asked, checked.input);
        const inserted = await manager.query<{ id: string }[]>(
          `INSERT INTO workflow_instances (version_id, started_by, status, input, idempotency_key)
         VALUES ($1, $2, 'RUNNING', $3::jsonb, $4)
         ON CONFLICT (started_by, idempotency_key) DO NOTHING RETURNING id`,
          [definition.versionId, user.userId, JSON.stringify(stored), idempotencyKey],
        );
        if (!inserted[0]) {
          // A parallel request with the same key committed first.
          const winner = await this.findByKey(manager, user.userId, idempotencyKey);
          if (!winner) throw new Error('Idempotency conflict without a winner');
          return this.replayOf(manager, winner, workflowKey, rawInput, user.userId);
        }
        const instanceId = inserted[0].id;
        await this.secrets.save(manager, instanceId, secrets);
        await this.files.bind(manager, instanceId, user.userId, asked, checked.input);
        await this.audit.record(manager, {
          actor: user.userId,
          role: actorRoleOf(user.roles),
          action: 'workflow.start',
          outcome: 'SUCCESS',
          target: { type: 'workflow_instance', id: instanceId },
          correlationId,
        });
        const status = await this.engine.run(manager, instanceId, {
          correlationId,
          starterRoles: user.roles,
          afterCommit,
        });
        return { instanceId, status };
      },
      this.effectFailed,
    );
  }

  listInstances(user: CurrentUserInfo): Promise<InstanceSummaryDto[]> {
    return this.tx.run(async manager => {
      const rows = await manager.query<
        {
          id: string;
          key: string;
          name: string;
          status: string;
          startedBy: string;
          createdAt: Date;
        }[]
      >(
        `SELECT i.id, d.key, d.name, i.status, i.started_by AS "startedBy", i.created_at AS "createdAt"
           FROM workflow_instances i
           JOIN workflow_versions v ON v.id = i.version_id
           JOIN workflow_definitions d ON d.id = v.definition_id
          WHERE i.started_by = $1
             OR EXISTS (SELECT 1 FROM workflow_tasks t WHERE t.instance_id = i.id AND t.assignee_id = $1)
          ORDER BY i.created_at DESC, i.id LIMIT $2`,
        [user.userId, LIST_LIMIT],
      );
      return rows.map(row => ({
        id: row.id,
        workflowKey: row.key,
        workflowName: row.name,
        status: row.status,
        startedByMe: row.startedBy === user.userId,
        createdAt: row.createdAt.toISOString(),
      }));
    });
  }

  getInstance(user: CurrentUserInfo, id: string): Promise<InstanceDetailDto> {
    return this.tx.run(async manager => {
      const rows = await manager.query<
        {
          id: string;
          key: string;
          name: string;
          status: string;
          startedBy: string;
          input: Record<string, string>;
          errorCode: string | null;
          createdAt: Date;
          finishedAt: Date | null;
          graph: WorkflowGraph;
        }[]
      >(
        `SELECT i.id, d.key, d.name, i.status, i.started_by AS "startedBy", i.input,
                i.error_code AS "errorCode", i.created_at AS "createdAt", i.finished_at AS "finishedAt", v.graph
           FROM workflow_instances i
           JOIN workflow_versions v ON v.id = i.version_id
           JOIN workflow_definitions d ON d.id = v.definition_id
          WHERE i.id = $1 AND (i.started_by = $2
             OR EXISTS (SELECT 1 FROM workflow_tasks t WHERE t.instance_id = i.id AND t.assignee_id = $2))`,
        [id, user.userId],
      );
      const row = rows[0];
      if (!row) throw gone('Workflow instance not found');
      const labels = new Map(row.graph.nodes.map(node => [node.id, node.label]));
      const steps = await manager.query<
        { nodeId: string; nodeType: string; outcome: string; errorCode: string | null; at: Date }[]
      >(
        `SELECT node_id AS "nodeId", node_type AS "nodeType", outcome, error_code AS "errorCode", at
           FROM workflow_steps WHERE instance_id = $1 ORDER BY id`,
        [id],
      );
      const open = await manager.query<{ id: string; email: string }[]>(
        `SELECT t.id, s.email FROM workflow_tasks t JOIN staff_directory s ON s.user_id = t.assignee_id
          WHERE t.instance_id = $1 AND t.status = 'OPEN'`,
        [id],
      );
      return {
        id: row.id,
        workflowKey: row.key,
        workflowName: row.name,
        status: row.status,
        startedByMe: row.startedBy === user.userId,
        createdAt: row.createdAt.toISOString(),
        errorCode: row.errorCode,
        finishedAt: row.finishedAt?.toISOString() ?? null,
        fields: await this.describe(manager, row.graph, {
          ...row.input,
          ...(await this.taskInputs.values(manager, row.id, row.graph)),
        }),
        steps: steps.map(step => ({
          nodeId: step.nodeId,
          nodeLabel: labels.get(step.nodeId) ?? step.nodeId,
          nodeType: step.nodeType,
          outcome: step.outcome,
          errorCode: step.errorCode,
          at: step.at.toISOString(),
        })),
        openTask: open[0] ? { id: open[0].id, assigneeEmail: open[0].email } : null,
        progress: await this.progress(manager, id, row.graph),
      };
    });
  }

  listTasks(user: CurrentUserInfo, status: 'open' | 'done'): Promise<TaskSummaryDto[]> {
    return this.tx.run(async manager => {
      const rows = await manager.query<TaskRow[]>(
        `${TASK_SELECT} WHERE t.assignee_id = $1 AND t.status = $2
          ORDER BY t.created_at DESC, t.id LIMIT $3`,
        [user.userId, status === 'open' ? 'OPEN' : 'DONE', LIST_LIMIT],
      );
      return rows.map(toSummary);
    });
  }

  getTask(user: CurrentUserInfo, id: string, correlationId: string): Promise<TaskDetailDto> {
    return this.tx.run(async manager => {
      const rows = await manager.query<TaskRow[]>(
        `${TASK_SELECT} WHERE t.id = $1 AND (t.assignee_id = $2 OR i.started_by = $2)`,
        [id, user.userId],
      );
      const row = rows[0];
      if (!row) throw gone('Task not found');
      const human = row.graph.nodes.find(node => node.id === row.nodeId)?.config as HumanConfig;
      // Only the checker who still has to decide sees the citizen id and the account's money.
      const mine = row.assigneeId === user.userId && row.status === 'OPEN';
      const deciding = mine && (await this.staff.find(manager, user.userId))?.kind === 'checker';
      const values = {
        ...row.input,
        ...(await this.taskInputs.values(manager, row.instanceId, row.graph)),
      };
      const revealed = deciding
        ? {
            ...(await this.secrets.open(manager, row.instanceId)),
            ...(await this.taskInputs.reveal(manager, row.instanceId, row.graph)),
          }
        : {};
      const fields = await this.describe(manager, row.graph, { ...values, ...revealed });
      const accountField = formFields(row.graph).find(field => field.type === 'account_number');
      const accountNumber = accountField ? values[accountField.key] : undefined;
      let account: TaskDetailDto['account'] = null;
      if (accountNumber) {
        const accountId = await accountIdByNumber(manager, accountNumber);
        const holder = accountId
          ? (await this.holders.holdersOf(manager, [accountId])).get(accountId)
          : undefined;
        account = { accountNumber, ownerName: maskedOwner(holder?.ownerName) };
      }
      const transferField = formFields(row.graph).find(field => field.type === 'transfer_ref');
      const transferId = transferField ? values[transferField.key] : undefined;
      const transfer =
        transferId && row.assigneeId === user.userId
          ? await this.accountContexts.transfer(manager, transferId)
          : null;
      if (transfer) {
        // The look at a customer's transfer is recorded, like every look at a customer's account.
        await this.audit.record(manager, {
          actor: user.userId,
          role: actorRoleOf(user.roles),
          action: 'workflow.transfer.read',
          outcome: 'SUCCESS',
          target: { type: 'transfer', id: transfer.transferId },
          correlationId,
        });
      }
      return {
        ...toSummary(row),
        transfer,
        history: row.assigneeId === user.userId ? await this.history(manager, row, fields) : [],
        progress: await this.progress(manager, row.instanceId, row.graph),
        canReject: !cannotReject(row.graph, row.nodeId),
        requireNote: human?.requireNote ?? false,
        requireApproveNote: human?.requireApproveNote ?? false,
        review:
          deciding && accountNumber
            ? await this.accountContexts.review(manager, accountNumber)
            : null,
        approveLabel: human?.approveLabel ?? null,
        rejectLabel: human?.rejectLabel ?? null,
        note: row.note,
        fields,
        form: mine ? stepFields(row.graph, row.nodeId).map(field => this.withLimits(field)) : [],
        account,
      };
    });
  }

  /** Every step of a run: taken, being waited for, and ahead. */
  private async progress(
    manager: EntityManager,
    instanceId: string,
    graph: WorkflowGraph,
  ): Promise<ProgressStepDto[]> {
    const steps = await manager.query<{ nodeId: string; outcome: string; at: Date }[]>(
      `SELECT node_id AS "nodeId", outcome, at FROM workflow_steps
        WHERE instance_id = $1 ORDER BY id`,
      [instanceId],
    );
    const people = await manager.query<{ nodeId: string; by: string }[]>(
      `SELECT t.node_id AS "nodeId", s.email AS by
         FROM workflow_tasks t JOIN staff_directory s ON s.user_id = t.assignee_id
        WHERE t.instance_id = $1`,
      [instanceId],
    );
    const starter = await manager.query<{ email: string }[]>(
      `SELECT s.email FROM workflow_instances i JOIN staff_directory s ON s.user_id = i.started_by
        WHERE i.id = $1`,
      [instanceId],
    );
    return runProgress(graph, steps, people, starter[0]?.email ?? null);
  }

  /** The steps of the run already answered, so the next person knows what was concluded and why. */
  private async history(
    manager: EntityManager,
    task: TaskRow,
    fields: FieldValueDto[],
  ): Promise<TaskHistoryDto[]> {
    const rows = await manager.query<
      { nodeId: string; decision: string; note: string | null; by: string; at: Date }[]
    >(
      `SELECT t.node_id AS "nodeId", t.decision, t.note, s.email AS by, t.decided_at AS at
         FROM workflow_tasks t JOIN staff_directory s ON s.user_id = t.assignee_id
        WHERE t.instance_id = $1 AND t.status <> 'OPEN'
        ORDER BY t.decided_at, t.id`,
      [task.instanceId],
    );
    return rows.map(row => {
      const config = task.graph.nodes.find(node => node.id === row.nodeId)?.config as HumanConfig;
      const done = config?.fills?.length ? 'Hoàn tất' : 'Duyệt';
      return {
        title: config?.title ?? row.nodeId,
        answer:
          row.decision === 'approved'
            ? (config?.approveLabel ?? done)
            : (config?.rejectLabel ?? 'Từ chối'),
        note: row.note,
        by: row.by,
        at: row.at.toISOString(),
        fields: fields.filter(field =>
          stepFields(task.graph, row.nodeId).some(filled => filled.key === field.key),
        ),
      };
    });
  }

  decide(
    user: CurrentUserInfo,
    taskId: string,
    body: { decision: 'approved' | 'rejected'; note?: string; input?: Record<string, string> },
    correlationId: string,
  ): Promise<DecideResultDto> {
    return runWithAfterCommit(
      this.tx,
      async (manager, afterCommit) => {
        const rows = await manager.query<
          {
            instanceId: string;
            assigneeId: string;
            status: string;
            nodeId: string;
            startedBy: string;
            input: Record<string, string>;
            graph: WorkflowGraph;
          }[]
        >(
          `SELECT t.instance_id AS "instanceId", t.assignee_id AS "assigneeId", t.status, t.node_id AS "nodeId",
                  i.started_by AS "startedBy", i.input, v.graph
           FROM workflow_tasks t
           JOIN workflow_instances i ON i.id = t.instance_id
           JOIN workflow_versions v ON v.id = i.version_id
          WHERE t.id = $1 FOR UPDATE OF t`,
          [taskId],
        );
        const task = rows[0];
        if (!task) throw gone('Task not found');
        if (task.assigneeId !== user.userId) {
          throw new ForbiddenException({
            errorCode: ErrorCode.TASK_NOT_ASSIGNEE,
            message: 'This task was not given to you',
          });
        }
        if (task.status !== 'OPEN') {
          throw new HttpException(
            { errorCode: ErrorCode.TASK_ALREADY_DECIDED, message: 'This task was already decided' },
            HttpStatus.CONFLICT,
          );
        }
        const human = task.graph.nodes.find(node => node.id === task.nodeId)?.config as HumanConfig;
        const note = body.note?.trim() ?? '';
        const needsNote =
          human?.requireNote || (body.decision === 'approved' && human?.requireApproveNote);
        if (needsNote && note.length === 0) {
          throw new UnprocessableEntityException({
            errorCode: ErrorCode.WORKFLOW_INPUT_INVALID,
            message: 'A note is required',
            issues: [{ field: 'note', code: 'REQUIRED' }],
          });
        }
        if (body.decision === 'rejected' && cannotReject(task.graph, task.nodeId)) {
          throw new UnprocessableEntityException({
            errorCode: ErrorCode.WORKFLOW_INPUT_INVALID,
            message: 'This step can only be completed',
            issues: [{ field: 'decision', code: 'NO_REJECT' }],
          });
        }
        const form = stepFields(task.graph, task.nodeId);
        const filled = await this.checkStep(manager, user.userId, task, form, body);
        await manager.query(
          `UPDATE workflow_tasks SET status = 'DONE', decision = $2, note = $3, decided_at = clock_timestamp()
          WHERE id = $1`,
          [taskId, body.decision, note.length > 0 ? note : null],
        );
        await this.taskInputs.save(
          manager,
          { id: taskId, instanceId: task.instanceId },
          form,
          filled,
        );
        await this.files.bind(manager, task.instanceId, user.userId, form, filled);
        await this.audit.record(manager, {
          actor: user.userId,
          role: actorRoleOf(user.roles),
          action: 'workflow.task.decide',
          outcome: 'SUCCESS',
          target: { type: 'workflow_task', id: taskId },
          correlationId,
        });
        const instanceStatus = await this.engine.run(manager, task.instanceId, {
          correlationId,
          starterRoles: user.roles,
          afterCommit,
        });
        return { instanceStatus };
      },
      this.effectFailed,
    );
  }

  /**
   * What a person typed while doing a step, checked like the start form against the fields of that step
   * only. Required fields are asked of an approval, not of a rejection.
   */
  private async checkStep(
    manager: EntityManager,
    userId: string,
    task: {
      instanceId: string;
      startedBy: string;
      input: Record<string, string>;
      graph: WorkflowGraph;
    },
    form: StartField[],
    body: { decision: 'approved' | 'rejected'; input?: Record<string, string> },
  ): Promise<Record<string, string>> {
    const values = {
      ...task.input,
      ...(await this.taskInputs.values(manager, task.instanceId, task.graph)),
    };
    // Only a form with fields can ask about the day's allowance, and asking locks the accounts.
    const remaining =
      form.length > 0
        ? await this.allowance.remainingFor(manager, task.graph, values, task.instanceId)
        : undefined;
    const checked = await validateStartInput(
      body.decision === 'approved' ? form : optional(form),
      body.input ?? {},
      {
        starterId: task.startedBy,
        fillerId: userId,
        earlier: { fields: formFields(task.graph), values },
        limits: { ...this.limitsForForms(), depositApprovalRemaining: remaining?.toString() },
        staffLookup: async (id, filter) => {
          const row = await this.staff.find(manager, id);
          return row?.role === filter.role && row.kind === filter.kind;
        },
        referenceLookup: (kind, value, accountNumber) =>
          this.accountContexts.refersTo(manager, kind, value, accountNumber),
        fileLookup: fileId => this.files.attachable(manager, fileId, userId),
      },
    );
    if (!checked.ok) {
      throw new UnprocessableEntityException({
        errorCode: ErrorCode.WORKFLOW_INPUT_INVALID,
        message: 'The form has errors',
        issues: checked.issues,
      });
    }
    return checked.input;
  }

  staffForPicker(
    user: CurrentUserInfo,
    query: { role: 'operator'; kind: StaffKind },
  ): Promise<StaffMemberDto[]> {
    return this.tx.run(manager => this.staff.list(manager, query, user.userId));
  }

  me(user: CurrentUserInfo): Promise<StaffMeDto> {
    return this.tx.run(async manager => {
      const row = await this.staff.find(manager, user.userId);
      if (row) return { role: row.role, kind: row.kind };
      return { role: user.roles[0] ?? 'operator', kind: null };
    });
  }

  /** The start form as the person saw it: labels, and an email where the value is a staff id. */
  private async describe(
    manager: EntityManager,
    graph: WorkflowGraph,
    input: Record<string, string>,
  ): Promise<FieldValueDto[]> {
    const out: FieldValueDto[] = [];
    for (const field of formFields(graph)) {
      const raw = input[field.key];
      if (raw === undefined) continue;
      if (field.type === 'file') {
        const name = (await this.files.nameOf(manager, raw)) ?? '';
        out.push({
          key: field.key,
          label: field.label,
          type: field.type,
          value: name,
          fileId: raw,
          ...(field.section && { section: field.section }),
        });
        continue;
      }
      const value =
        field.type === 'staff' ? ((await this.staff.find(manager, raw))?.email ?? raw) : raw;
      out.push({
        key: field.key,
        label: field.label,
        type: field.type,
        value,
        ...(field.section && { section: field.section }),
      });
    }
    return out;
  }
}

interface TaskRow {
  id: string;
  instanceId: string;
  nodeId: string;
  assigneeId: string;
  title: string | null;
  workflowName: string;
  status: string;
  decision: string | null;
  note: string | null;
  startedBy: string | null;
  createdAt: Date;
  decidedAt: Date | null;
  input: Record<string, string>;
  graph: WorkflowGraph;
}

const TASK_SELECT = `SELECT t.id, t.instance_id AS "instanceId", t.node_id AS "nodeId", t.assignee_id AS "assigneeId",
       (SELECT n->'config'->>'title' FROM jsonb_array_elements(v.graph->'nodes') n WHERE n->>'id' = t.node_id) AS title,
       d.name AS "workflowName", t.status, t.decision, t.note, sd.email AS "startedBy",
       t.created_at AS "createdAt", t.decided_at AS "decidedAt", i.input, v.graph
  FROM workflow_tasks t
  JOIN workflow_instances i ON i.id = t.instance_id
  JOIN workflow_versions v ON v.id = i.version_id
  JOIN workflow_definitions d ON d.id = v.definition_id
  LEFT JOIN staff_directory sd ON sd.user_id = i.started_by`;

function toSummary(row: TaskRow): TaskSummaryDto {
  return {
    id: row.id,
    instanceId: row.instanceId,
    title: row.title ?? row.workflowName,
    workflowName: row.workflowName,
    status: row.status,
    decision: row.decision,
    startedBy: row.startedBy,
    createdAt: row.createdAt.toISOString(),
    decidedAt: row.decidedAt?.toISOString() ?? null,
    fillsFields: stepFields(row.graph, row.nodeId).length > 0,
  };
}
