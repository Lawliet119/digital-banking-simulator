import { Inject, Injectable, UnprocessableEntityException } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import type { EntityManager } from 'typeorm';
import { AccountReviewLockService } from '@modules/accounts';
import { limitsConfig } from '@config/limits.config';
import type { Role } from '@modules/identity';
import { ErrorCode } from '@common/errors/error-code.enum';
import { ActionCatalogService } from '../actions/catalog';
import { evaluateGuard, refsIn, REMAINING_REF, type Scope } from '../graph/expression';
import { DepositAllowance } from '../deposit-allowance';
import type {
  ApiConfig,
  EndConfig,
  GraphNode,
  GuardConfig,
  HumanConfig,
  WorkflowGraph,
} from '../graph/graph.types';
import { resolveRef } from '../graph/expression';
import { autoKind, formFields } from '../graph/form-fields';
import { StaffDirectoryService } from '../staff/staff-directory.service';
import { TaskInputs } from '../task-inputs';
import type { AfterCommit } from './after-commit';

/** A graph is acyclic when published, so this only stops a corrupted one. */
const MAX_STEPS = 100;

interface InstanceRow {
  id: string;
  status: string;
  currentNode: string | null;
  startedBy: string;
  input: Record<string, string>;
  graph: WorkflowGraph;
}

export interface RunContext {
  correlationId: string;
  starterRoles: Role[];
  afterCommit: AfterCommit;
}

export const noAssignee = (): UnprocessableEntityException =>
  new UnprocessableEntityException({
    errorCode: ErrorCode.WORKFLOW_NO_ASSIGNEE,
    message: 'Nobody can be given a step of this workflow',
  });

/**
 * Runs an instance from where it stands to the next place it must wait or to an End, inside the caller's
 * transaction (ADR-25). The graph read is the one of the version the instance was started on, so a version
 * published later never changes an instance in flight. Every node writes one `workflow_steps` row.
 */
@Injectable()
export class WorkflowEngine {
  constructor(
    private readonly catalog: ActionCatalogService,
    private readonly staff: StaffDirectoryService,
    private readonly reviewLocks: AccountReviewLockService,
    private readonly allowance: DepositAllowance,
    private readonly taskInputs: TaskInputs,
    @Inject(limitsConfig.KEY) private readonly limits: ConfigType<typeof limitsConfig>,
  ) {}

  async run(manager: EntityManager, instanceId: string, ctx: RunContext): Promise<string> {
    const rows = await manager.query<InstanceRow[]>(
      `SELECT i.id, i.status, i.current_node AS "currentNode", i.started_by AS "startedBy", i.input, v.graph
         FROM workflow_instances i JOIN workflow_versions v ON v.id = i.version_id
        WHERE i.id = $1 FOR UPDATE OF i`,
      [instanceId],
    );
    const instance = rows[0];
    if (!instance) throw new Error(`Workflow instance ${instanceId} does not exist`);
    if (['COMPLETED', 'REJECTED', 'FAILED'].includes(instance.status)) return instance.status;

    const { nodes, edges } = instance.graph;
    const byId = new Map<string, GraphNode>(nodes.map(node => [node.id, node]));
    // A field the form declares but nobody filled is an empty text, so `{{note}}` never fails.
    const values: Record<string, string> = Object.fromEntries(
      formFields(instance.graph).map(field => [field.key, '']),
    );
    Object.assign(
      values,
      instance.input,
      await this.taskInputs.values(manager, instanceId, instance.graph),
    );
    const scope: Scope = {
      input: values,
      limits: { depositApprovalThreshold: this.limits.deposit.approvalThreshold.toString() },
      actor: instance.startedBy,
    };
    const start = nodes.find(node => node.type === 'start');
    let current = instance.currentNode ?? start?.id;
    let approverId: string | null = null;
    let deciderId: string | null = null;
    let decision: 'approved' | 'rejected' | null = null;
    let lastError: string | null = null;
    const step = async (
      node: GraphNode,
      outcome: string,
      errorCode: string | null = null,
    ): Promise<void> => {
      await manager.query(
        `INSERT INTO workflow_steps (instance_id, node_id, node_type, outcome, error_code)
         VALUES ($1, $2, $3, $4, $5)`,
        [instanceId, node.id, node.type, outcome, errorCode],
      );
    };
    const follow = (node: GraphNode, label: string): string => {
      const edge = edges.find(e => e.from === node.id && e.label === label);
      if (!edge) throw new Error(`Node ${node.id} has no edge ${label}`);
      return edge.to;
    };

    for (let steps = 0; steps < MAX_STEPS; steps += 1) {
      const node = current ? byId.get(current) : undefined;
      if (!node) throw new Error('Workflow graph has no node to run');
      switch (node.type) {
        case 'start': {
          await step(node, 'next');
          current = follow(node, 'next');
          break;
        }
        case 'guard': {
          const guard = node.config as GuardConfig;
          if ([...refsIn(guard.left), ...refsIn(guard.right)].includes(REMAINING_REF)) {
            const left = await this.allowance.remainingFor(
              manager,
              instance.graph,
              scope.input,
              instanceId,
            );
            scope.limits.depositApprovalRemaining = left.toString();
          }
          const result = evaluateGuard(guard, scope);
          await step(node, String(result));
          current = follow(node, String(result));
          break;
        }
        case 'api': {
          const config = node.config as ApiConfig;
          const params = Object.fromEntries(
            Object.entries(config.params).map(([key, value]) => [key, resolveRef(value, scope)]),
          );
          const outcome = await this.catalog.get(config.action).run(
            {
              manager,
              instanceId,
              nodeId: node.id,
              starterId: instance.startedBy,
              starterRoles: ctx.starterRoles,
              approverId,
              deciderId,
              decision,
              correlationId: ctx.correlationId,
              afterCommit: ctx.afterCommit,
            },
            params,
          );
          if (outcome.ok) {
            await step(node, 'success');
            current = follow(node, 'success');
          } else {
            lastError = outcome.errorCode;
            await step(node, 'failure', outcome.errorCode);
            current = follow(node, 'failure');
          }
          break;
        }
        case 'human': {
          const config = node.config as HumanConfig;
          const tasks = await manager.query<
            { status: string; decision: string | null; assigneeId: string }[]
          >(
            `SELECT status, decision, assignee_id AS "assigneeId" FROM workflow_tasks
              WHERE instance_id = $1 AND node_id = $2`,
            [instanceId, node.id],
          );
          const task = tasks[0];
          if (!task) {
            const kind = autoKind(config.assignee);
            let assignee: string | undefined;
            if (kind) {
              assignee = await this.staff.pickAssignee(
                manager,
                { instanceId, starterId: instance.startedBy },
                kind,
              );
              // Rolls the start or the decision back: a run is never left waiting for nobody.
              if (!assignee) throw noAssignee();
            } else {
              assignee = scope.input[config.assignee] || undefined;
              const failure = await this.checkAssignee(manager, instance, config, assignee);
              if (failure) {
                lastError = failure;
                await step(node, 'failure', failure);
                await this.finish(manager, instanceId, 'FAILED', node.id, failure);
                return 'FAILED';
              }
            }
            await manager.query(
              `INSERT INTO workflow_tasks (instance_id, node_id, assignee_id, status)
               VALUES ($1, $2, $3, 'OPEN')`,
              [instanceId, node.id, assignee],
            );
            await step(node, 'waiting');
            await manager.query(
              `UPDATE workflow_instances SET status = 'WAITING', current_node = $2 WHERE id = $1`,
              [instanceId, node.id],
            );
            return 'WAITING';
          }
          if (task.status === 'OPEN') return 'WAITING';
          // Decided: follow the edge of the decision.
          await step(node, task.decision as string);
          // Only a checker who did not start the run approves anything: a maker's step is work, not a
          // decision, whatever the graph says. The approver pays, so the ledger names them.
          const by = await this.staff.find(manager, task.assigneeId);
          if (by?.kind === 'checker' && task.assigneeId !== instance.startedBy) {
            deciderId = task.assigneeId;
            decision = task.decision as 'approved' | 'rejected';
            if (task.decision === 'approved') approverId = task.assigneeId;
          }
          current = follow(node, task.decision as string);
          break;
        }
        case 'end': {
          const result = (node.config as EndConfig).result;
          const status =
            result === 'completed' ? 'COMPLETED' : result === 'rejected' ? 'REJECTED' : 'FAILED';
          const errorCode = status === 'FAILED' ? (lastError ?? 'WORKFLOW_FAILED') : null;
          await step(node, result, errorCode);
          await this.finish(manager, instanceId, status, node.id, errorCode);
          return status;
        }
      }
    }
    throw new Error(`Workflow instance ${instanceId} ran more than ${MAX_STEPS} steps`);
  }

  /** The person a Human step names must be an operator of the kind the form asked for. */
  private async checkAssignee(
    manager: EntityManager,
    instance: InstanceRow,
    config: HumanConfig,
    assignee: string | undefined,
  ): Promise<string | null> {
    if (!assignee) return ErrorCode.ASSIGNEE_NOT_CHECKER;
    const field = formFields(instance.graph).find(item => item.key === config.assignee);
    const wanted = field?.staffFilter;
    const row = await this.staff.find(manager, assignee);
    if (!row || !wanted || row.role !== wanted.role || row.kind !== wanted.kind) {
      return ErrorCode.ASSIGNEE_NOT_CHECKER;
    }
    return null;
  }

  /**
   * The one way a run ends. A graph is data an admin publishes, so this is checked here and not by shape: a run
   * that would end while an account is still locked for its review is refused, and its transaction rolls back.
   */
  private async finish(
    manager: EntityManager,
    instanceId: string,
    status: 'COMPLETED' | 'REJECTED' | 'FAILED',
    nodeId: string,
    errorCode: string | null,
  ): Promise<void> {
    if (await this.reviewLocks.holdsReviewLock(manager, instanceId)) {
      throw new UnprocessableEntityException({
        errorCode: ErrorCode.WORKFLOW_REVIEW_UNRESOLVED,
        message: 'The workflow would end while an account is still locked for review',
      });
    }
    await manager.query(
      `UPDATE workflow_instances
          SET status = $2, current_node = $3, error_code = $4, finished_at = clock_timestamp()
        WHERE id = $1`,
      [instanceId, status, nodeId, errorCode],
    );
  }
}
