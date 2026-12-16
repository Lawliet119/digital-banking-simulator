import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import type { EntityManager } from 'typeorm';
import { limitsConfig } from '@config/limits.config';
import { DepositService } from '@modules/ledger';
import { resolveRef, type Scope } from './graph/expression';
import type { ApiConfig, StartConfig, WorkflowGraph } from './graph/graph.types';

const ACCOUNT = /^[0-9]{12}$/;
const WHOLE = /^[0-9]+$/;

interface DepositTarget {
  accountNumber: string;
  amount: bigint;
}

/**
 * The accounts a run of this graph would deposit into, read from the `deposit` nodes themselves, so a
 * workflow an admin built with other field names counts the same. One entry per node whose account
 * resolves; an amount that does not resolve yet counts as zero.
 */
export function depositTargets(
  graph: WorkflowGraph,
  input: Record<string, string>,
): DepositTarget[] {
  const fields =
    (graph.nodes.find(node => node.type === 'start')?.config as StartConfig | undefined)?.fields ??
    [];
  const values: Record<string, string> = Object.fromEntries(fields.map(field => [field.key, '']));
  Object.assign(values, input);
  const scope: Scope = { input: values, limits: { depositApprovalThreshold: '0' }, actor: '' };
  const resolve = (value: string | undefined): string => {
    try {
      return value === undefined ? '' : resolveRef(value, scope);
    } catch {
      return '';
    }
  };
  const out: DepositTarget[] = [];
  for (const node of graph.nodes) {
    if (node.type !== 'api') continue;
    const config = node.config as ApiConfig;
    if (config.action !== 'deposit') continue;
    const accountNumber = resolve(config.params.accountNumber).replace(/\s+/g, '');
    if (!ACCOUNT.test(accountNumber)) continue;
    const amount = resolve(config.params.amount);
    out.push({ accountNumber, amount: WHOLE.test(amount) ? BigInt(amount) : 0n });
  }
  return out;
}

/**
 * How much may still go into an account today without a checker (ADR-25): the approval threshold, less
 * the counter deposits posted today in Vietnam time, less what other runs are waiting to deposit.
 *
 * Every transaction that decides something from this number takes `lock` first and keeps it until it
 * commits, including the start of a run that will only wait: otherwise a second run would not see the
 * first one's waiting task and would go through without a checker.
 */
@Injectable()
export class DepositAllowance {
  constructor(
    private readonly deposits: DepositService,
    @Inject(limitsConfig.KEY) private readonly limits: ConfigType<typeof limitsConfig>,
  ) {}

  /** An advisory lock and not the account row: the ledger locks its rows in id order, funding first. */
  async lock(manager: EntityManager, accountNumbers: readonly string[]): Promise<void> {
    for (const number of [...new Set(accountNumbers)].sort()) {
      await manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `deposit-allowance:${number}`,
      ]);
    }
  }

  async remaining(
    manager: EntityManager,
    accountNumber: string,
    excludeInstanceId: string | null = null,
  ): Promise<bigint> {
    // Waiting first, posted second: a run that commits between the two statements counts twice, never zero times.
    const waiting = await manager.query<{ input: Record<string, string>; graph: WorkflowGraph }[]>(
      `SELECT i.input, v.graph
         FROM workflow_instances i JOIN workflow_versions v ON v.id = i.version_id
        WHERE i.status IN ('WAITING', 'RUNNING')
          AND ($1::uuid IS NULL OR i.id <> $1::uuid)
          AND v.graph->'nodes' @> '[{"type":"api","config":{"action":"deposit"}}]'`,
      [excludeInstanceId],
    );
    let taken = 0n;
    for (const run of waiting) {
      // The two branches of a graph name the same deposit, so a run counts once, at its largest.
      let largest = 0n;
      for (const target of depositTargets(run.graph, run.input)) {
        if (target.accountNumber === accountNumber && target.amount > largest)
          largest = target.amount;
      }
      taken += largest;
    }
    taken += await this.deposits.postedToday(manager, accountNumber);
    const left = (this.limits.deposit.approvalThreshold as bigint) - taken;
    return left > 0n ? left : 0n;
  }

  /**
   * The allowance of the tightest account a run of this graph would deposit into, with those accounts
   * locked; the whole threshold when it deposits into none.
   */
  async remainingFor(
    manager: EntityManager,
    graph: WorkflowGraph,
    input: Record<string, string>,
    excludeInstanceId: string | null = null,
  ): Promise<bigint> {
    const accounts = [...new Set(depositTargets(graph, input).map(t => t.accountNumber))];
    await this.lock(manager, accounts);
    let tightest = this.limits.deposit.approvalThreshold as bigint;
    for (const number of accounts) {
      const left = await this.remaining(manager, number, excludeInstanceId);
      if (left < tightest) tightest = left;
    }
    return tightest;
  }
}
