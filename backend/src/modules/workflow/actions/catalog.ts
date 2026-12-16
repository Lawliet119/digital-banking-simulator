import { Injectable } from '@nestjs/common';
import type { ActionCatalog, Starters } from '../graph/graph.validator';
import type { WorkflowAction } from './action';
import { CreateStaffAction } from './create-staff.action';
import { ConfirmLockAction } from './confirm-lock.action';
import { DepositAction } from './deposit.action';
import { ReleaseLockAction } from './release-lock.action';
import { ReviewLockAction } from './review-lock.action';

/** The only things a workflow can do. A graph names one by `name`; there is no way to add one from the builder. */
@Injectable()
export class ActionCatalogService implements ActionCatalog {
  private readonly byName: Map<string, WorkflowAction>;

  constructor(
    createStaff: CreateStaffAction,
    deposit: DepositAction,
    reviewLock: ReviewLockAction,
    confirmLock: ConfirmLockAction,
    releaseLock: ReleaseLockAction,
  ) {
    const actions: WorkflowAction[] = [createStaff, deposit, reviewLock, confirmLock, releaseLock];
    this.byName = new Map(actions.map(action => [action.name, action]));
  }

  has(name: string): boolean {
    return this.byName.has(name);
  }

  requiredParams(name: string): string[] {
    return this.get(name).requiredParams;
  }

  allowedStart(name: string): Starters {
    return this.get(name).allowedStart;
  }

  /** What the builder offers for an API node, in a stable order. */
  list(): { name: string; requiredParams: string[] }[] {
    return [...this.byName.values()]
      .map(action => ({ name: action.name, requiredParams: action.requiredParams }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  get(name: string): WorkflowAction {
    const action = this.byName.get(name);
    if (!action) throw new Error(`Unknown workflow action ${name}`);
    return action;
  }
}
