import type { EntityManager } from 'typeorm';
import type { Role } from '@modules/identity';
import type { AfterCommit } from '../engine/after-commit';
import type { Starters } from '../graph/graph.validator';

/** What a workflow action may use: the engine's transaction, who started the instance and who approved it. */
export interface ActionContext {
  manager: EntityManager;
  instanceId: string;
  nodeId: string;
  starterId: string;
  starterRoles: Role[];
  /** The assignee of the Human step that approved, or `null` when the path had none. */
  approverId: string | null;
  /** The assignee of the Human step that decided last, whichever way they decided. */
  deciderId: string | null;
  /** What that person decided. An action that carries out a decision checks it: the graph is not trusted to. */
  decision: 'approved' | 'rejected' | null;
  correlationId: string;
  /** Registers work that must only happen if this transaction commits. */
  afterCommit: AfterCommit;
}

export type ActionResult =
  { ok: true; output?: Record<string, string> } | { ok: false; errorCode: string };

export interface WorkflowAction {
  readonly name: string;
  readonly requiredParams: string[];
  /** Who may start a workflow that calls this action (spec §4): checked when a version is published. */
  readonly allowedStart: Starters;
  run(ctx: ActionContext, params: Record<string, string>): Promise<ActionResult>;
}
