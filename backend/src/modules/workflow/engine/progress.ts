import type { GraphNode, WorkflowGraph } from '../graph/graph.types';

export interface ProgressStep {
  nodeId: string;
  label: string;
  type: GraphNode['type'];
  state: 'done' | 'current' | 'pending' | 'failed';
  /** The person of a Human step, or the staff member who started the run; `null` otherwise. */
  by: string | null;
  at: string | null;
}

interface StepRow {
  nodeId: string;
  outcome: string;
  at: Date;
}

/** The way out of a node that is taken when all goes well. A Guard has none: its answer is not known yet. */
const ONWARD: Partial<Record<GraphNode['type'], string>> = {
  start: 'next',
  human: 'approved',
  api: 'success',
};

/**
 * Where a run has been, where it stands and what is still ahead, one entry per node. What lies ahead is
 * the way with every step approved and every action done, up to the next condition.
 */
export function runProgress(
  graph: WorkflowGraph,
  steps: StepRow[],
  people: { nodeId: string; by: string }[],
  startedBy: string | null,
): ProgressStep[] {
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  // A Human step writes `waiting` and then its answer: the answer replaces the wait.
  const taken: StepRow[] = [];
  for (const step of steps) {
    if (taken.at(-1)?.nodeId === step.nodeId) taken.pop();
    taken.push(step);
  }
  const entry = (node: GraphNode, state: ProgressStep['state'], at: Date | null): ProgressStep => ({
    nodeId: node.id,
    label: node.label,
    type: node.type,
    state,
    by:
      state === 'pending'
        ? null
        : node.type === 'start'
          ? startedBy
          : (people.find(person => person.nodeId === node.id)?.by ?? null),
    at: at?.toISOString() ?? null,
  });
  const out: ProgressStep[] = [];
  for (const step of taken) {
    const node = nodes.get(step.nodeId);
    if (!node) continue;
    if (step.outcome === 'waiting') out.push(entry(node, 'current', null));
    else out.push(entry(node, step.outcome === 'failure' ? 'failed' : 'done', step.at));
  }

  const last = out.at(-1);
  let node = last?.state === 'current' ? nodes.get(last.nodeId) : undefined;
  const seen = new Set(out.map(step => step.nodeId));
  while (node) {
    const from: GraphNode = node;
    const label = ONWARD[from.type];
    const to = graph.edges.find(edge => edge.from === from.id && edge.label === label)?.to;
    node = to === undefined || seen.has(to) ? undefined : nodes.get(to);
    if (node) {
      seen.add(node.id);
      out.push(entry(node, 'pending', null));
    }
  }
  return out;
}
