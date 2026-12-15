import { Injectable } from '@nestjs/common';
import type { ActionCatalog } from '../graph/graph.validator';
import type { WorkflowAction } from './action';
import { CreateStaffAction } from './create-staff.action';
import { DepositAction } from './deposit.action';

/** The only two things a workflow can do. A graph names one by `name`; there is no way to add one from the builder. */
@Injectable()
export class ActionCatalogService implements ActionCatalog {
  private readonly byName: Map<string, WorkflowAction>;

  constructor(createStaff: CreateStaffAction, deposit: DepositAction) {
    this.byName = new Map([createStaff, deposit].map(action => [action.name, action]));
  }

  has(name: string): boolean {
    return this.byName.has(name);
  }

  requiredParams(name: string): string[] {
    return this.get(name).requiredParams;
  }

  get(name: string): WorkflowAction {
    const action = this.byName.get(name);
    if (!action) throw new Error(`Unknown workflow action ${name}`);
    return action;
  }
}
