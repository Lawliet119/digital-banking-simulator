import { DISPUTE_ONE_STEP_GRAPH } from '@database/seeds/workflow-seed.graphs';
import type { WorkflowGraph } from '../graph/graph.types';
import { runProgress } from './progress';

const graph = DISPUTE_ONE_STEP_GRAPH as unknown as WorkflowGraph;
const at = (minute: number): Date => new Date(Date.UTC(2026, 11, 18, 9, minute));
const row = (nodeId: string, outcome: string, minute: number) => ({
  nodeId,
  outcome,
  at: at(minute),
});
const brief = (steps: ReturnType<typeof runProgress>) =>
  steps.map(step => `${step.nodeId}:${step.state}`);

describe('runProgress', () => {
  const waiting = [
    row('start', 'next', 0),
    row('investigate', 'waiting', 0),
    row('investigate', 'approved', 5),
    row('conclude', 'waiting', 5),
  ];
  const tasks = [
    { nodeId: 'investigate', by: 'maker@dbs.local' },
    { nodeId: 'conclude', by: 'checker@dbs.local' },
  ];

  it('TC-PG-01 shows a step once, with who did it, and the way still ahead', () => {
    const steps = runProgress(graph, waiting, tasks, null);
    expect(brief(steps)).toEqual([
      'start:done',
      'investigate:done',
      'conclude:current',
      'reply:pending',
      'done:pending',
    ]);
    expect(steps[1]).toMatchObject({
      label: 'Xử lý tra soát',
      type: 'human',
      by: 'maker@dbs.local',
      at: at(5).toISOString(),
    });
    expect(steps[2]).toMatchObject({ by: 'checker@dbs.local', at: null });
    expect(steps[3]).toMatchObject({ by: null, at: null });
  });

  it('TC-PG-02 names who started the run when it was staff', () => {
    expect(runProgress(graph, waiting, tasks, 'maker@dbs.local')[0].by).toBe('maker@dbs.local');
  });

  it('TC-PG-03 a finished run has nothing ahead', () => {
    const steps = runProgress(
      graph,
      [row('start', 'next', 0), row('done', 'completed', 9)],
      [],
      null,
    );
    expect(brief(steps)).toEqual(['start:done', 'done:done']);
  });

  it('TC-PG-04 marks a step that failed', () => {
    const steps = runProgress(
      graph,
      [row('start', 'next', 0), row('reply', 'failure', 1)],
      [],
      null,
    );
    expect(brief(steps)).toEqual(['start:done', 'reply:failed']);
  });

  it('TC-PG-05 stops at a condition it cannot foresee', () => {
    const guarded: WorkflowGraph = {
      nodes: [
        { id: 'a', type: 'human', label: 'A', config: {} },
        { id: 'g', type: 'guard', label: 'G', config: {} },
        { id: 'e', type: 'end', label: 'E', config: {} },
      ] as unknown as WorkflowGraph['nodes'],
      edges: [
        { id: '1', from: 'a', to: 'g', label: 'approved' },
        { id: '2', from: 'g', to: 'e', label: 'true' },
      ] as unknown as WorkflowGraph['edges'],
    };
    expect(brief(runProgress(guarded, [row('a', 'waiting', 0)], [], null))).toEqual([
      'a:current',
      'g:pending',
    ]);
  });
});
