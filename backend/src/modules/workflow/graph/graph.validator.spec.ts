import { COUNTER_DEPOSIT_GRAPH, CREATE_STAFF_GRAPH } from '@database/seeds/workflow-seed.graphs';
import type { WorkflowGraph } from './graph.types';
import { validateGraph, type ActionCatalog } from './graph.validator';

const catalog: ActionCatalog = {
  has: name => name === 'deposit' || name === 'create_staff_account',
  requiredParams: name => (name === 'deposit' ? ['accountNumber', 'amount'] : ['email', 'role']),
};
const edge = (from: string, label: string, to: string) => ({
  id: `${from}:${label}`,
  from,
  to,
  label,
});
/** start → deposit → ok / err, valid. */
const valid = (): WorkflowGraph =>
  JSON.parse(
    JSON.stringify({
      nodes: [
        {
          id: 's',
          type: 'start',
          label: 'S',
          position: { x: 0, y: 0 },
          config: {
            fields: [
              {
                key: 'accountNumber',
                label: 'Số tài khoản',
                type: 'account_number',
                required: true,
              },
              { key: 'amount', label: 'Số tiền', type: 'money', required: true },
              { key: 'who', label: 'Người duyệt', type: 'staff', required: false },
              { key: 'note', label: 'Ghi chú', type: 'text', required: false },
            ],
          },
        },
        {
          id: 'a',
          type: 'api',
          label: 'A',
          position: { x: 0, y: 0 },
          config: {
            action: 'deposit',
            params: { accountNumber: '{{accountNumber}}', amount: '{{amount}}' },
          },
        },
        {
          id: 'ok',
          type: 'end',
          label: 'OK',
          position: { x: 0, y: 0 },
          config: { result: 'completed' },
        },
        {
          id: 'err',
          type: 'end',
          label: 'Lỗi',
          position: { x: 0, y: 0 },
          config: { result: 'failed' },
        },
      ],
      edges: [edge('s', 'next', 'a'), edge('a', 'success', 'ok'), edge('a', 'failure', 'err')],
    }),
  ) as WorkflowGraph;
const codes = (graph: WorkflowGraph) => validateGraph(graph, catalog).map(i => i.code);

describe('validateGraph', () => {
  it('TC-WF-40 accepts a valid graph and the two planted workflows', () => {
    expect(validateGraph(valid(), catalog)).toEqual([]);
    expect(validateGraph(CREATE_STAFF_GRAPH as WorkflowGraph, catalog)).toEqual([]);
    expect(validateGraph(COUNTER_DEPOSIT_GRAPH as WorkflowGraph, catalog)).toEqual([]);
  });

  it('TC-WF-41 refuses no start and two starts', () => {
    const none = valid();
    none.nodes = none.nodes.filter(n => n.id !== 's');
    none.edges = none.edges.filter(e => e.from !== 's');
    expect(codes(none)).toContain('NO_START');
    const two = valid();
    two.nodes.push({
      id: 's2',
      type: 'start',
      label: 'S2',
      position: { x: 0, y: 0 },
      config: { fields: [] },
    });
    two.edges.push(edge('s2', 'next', 'a') as never);
    expect(codes(two)).toContain('MANY_START');
  });

  it('TC-WF-42 refuses a cycle and names a node on it', () => {
    const graph = valid();
    graph.nodes.push({
      id: 'g',
      type: 'guard',
      label: 'G',
      position: { x: 0, y: 0 },
      config: { left: '1', op: '==', right: '1' },
    });
    graph.edges = graph.edges.filter(e => e.from !== 'a');
    graph.edges.push(
      edge('a', 'success', 'g') as never,
      edge('a', 'failure', 'err') as never,
      edge('g', 'true', 'a') as never,
      edge('g', 'false', 'ok') as never,
    );
    const issues = validateGraph(graph, catalog);
    expect(issues.map(i => i.code)).toContain('CYCLE');
    expect(issues.find(i => i.code === 'CYCLE')?.nodeId).toMatch(/^(a|g)$/);
  });

  it('TC-WF-43 refuses a missing outgoing edge, naming the node', () => {
    const graph = valid();
    graph.edges = graph.edges.filter(e => e.label !== 'failure');
    const issue = validateGraph(graph, catalog).find(i => i.code === 'MISSING_EDGE');
    expect(issue).toMatchObject({ nodeId: 'a' });
    expect(issue?.message).toContain('failure');
  });

  it('TC-WF-44 refuses a doubled edge, an edge to nowhere and an edge out of an end', () => {
    const doubled = valid();
    doubled.edges.push(edge('a', 'success', 'err') as never);
    expect(codes(doubled)).toContain('DUPLICATE_EDGE');
    const dangling = valid();
    dangling.edges.push({ id: 'x', from: 'a', to: 'nowhere', label: 'success' });
    expect(codes(dangling)).toContain('DANGLING_EDGE');
    const fromEnd = valid();
    fromEnd.edges.push(edge('ok', 'next', 'a') as never);
    expect(codes(fromEnd)).toContain('EDGE_FROM_END');
  });

  it('TC-WF-45 refuses a node that cannot reach an end', () => {
    const graph = valid();
    graph.nodes.push({
      id: 'island',
      type: 'api',
      label: 'I',
      position: { x: 0, y: 0 },
      config: { action: 'deposit', params: { accountNumber: '1', amount: '1' } },
    });
    graph.edges.push(
      edge('island', 'success', 'island') as never,
      edge('island', 'failure', 'island') as never,
    );
    expect(codes(graph)).toEqual(expect.arrayContaining(['UNREACHABLE_END']));
  });

  it('TC-WF-46 refuses a reference to a field the start form does not have', () => {
    const graph = valid();
    (graph.nodes[1].config as { params: Record<string, string> }).params.amount = '{{khongco}}';
    expect(validateGraph(graph, catalog)).toContainEqual(
      expect.objectContaining({ code: 'UNKNOWN_REF', nodeId: 'a' }),
    );
  });

  it('TC-WF-47 accepts the system references and refuses an unknown action or a missing parameter', () => {
    const ok = valid();
    (ok.nodes[1].config as { params: Record<string, string> }).params.note = '{{actor}}';
    expect(validateGraph(ok, catalog)).toEqual([]);
    const unknown = valid();
    (unknown.nodes[1].config as { action: string }).action = 'drop_database';
    expect(codes(unknown)).toContain('UNKNOWN_ACTION');
    const missing = valid();
    delete (missing.nodes[1].config as { params: Record<string, string> }).params.amount;
    expect(codes(missing)).toContain('MISSING_PARAM');
  });

  it('TC-WF-48 needs the person of a Human step to come from a staff field', () => {
    const graph = valid();
    graph.nodes.push({
      id: 'h',
      type: 'human',
      label: 'H',
      position: { x: 0, y: 0 },
      config: { title: 'Duyệt', assignee: 'note', requireNote: false },
    });
    graph.edges = graph.edges.filter(e => e.from !== 'a');
    graph.edges.push(
      edge('a', 'success', 'h') as never,
      edge('a', 'failure', 'err') as never,
      edge('h', 'approved', 'ok') as never,
      edge('h', 'rejected', 'err') as never,
    );
    expect(validateGraph(graph, catalog)).toContainEqual(
      expect.objectContaining({ code: 'ASSIGNEE_NOT_STAFF_FIELD', nodeId: 'h' }),
    );
    (graph.nodes[graph.nodes.length - 1].config as { assignee: string }).assignee = 'who';
    expect(validateGraph(graph, catalog)).toEqual([]);
  });

  it('TC-WF-49 does not trust the shape of the JSON it is given', () => {
    expect(validateGraph({ nodes: 'x', edges: null } as never, catalog).length).toBeGreaterThan(0);
    expect(
      validateGraph({ nodes: [{ id: 's', type: 'weird' }], edges: [] } as never, catalog).length,
    ).toBeGreaterThan(0);
  });
});
