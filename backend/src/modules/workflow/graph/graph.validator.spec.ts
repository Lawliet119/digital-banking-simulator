import * as seedGraphs from '@database/seeds/workflow-seed.graphs';
import { COUNTER_DEPOSIT_GRAPH, CREATE_STAFF_GRAPH } from '@database/seeds/workflow-seed.graphs';
import type { ApiConfig, StartConfig, WorkflowGraph } from './graph.types';
import { validateGraph, type ActionCatalog } from './graph.validator';

const catalog: ActionCatalog = {
  has: name => name === 'deposit' || name === 'create_staff_account',
  requiredParams: name => (name === 'deposit' ? ['accountNumber', 'amount'] : ['email', 'role']),
  allowedStart: name =>
    name === 'deposit' ? { roles: ['operator'], kind: 'maker' } : { roles: ['admin'], kind: null },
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
              {
                key: 'who',
                label: 'Người duyệt',
                type: 'staff',
                required: false,
                staffFilter: { role: 'operator', kind: 'checker' },
              },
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
  it('TC-WF-221 refuses a human step whose person is picked among makers, who cannot open My Tasks', () => {
    const graph = COUNTER_DEPOSIT_GRAPH as WorkflowGraph;
    const copy = JSON.parse(JSON.stringify(graph)) as WorkflowGraph;
    const start = copy.nodes.find(node => node.type === 'start') as { config: StartConfig };
    for (const field of start.config.fields) {
      if (field.type === 'staff') field.staffFilter = { role: 'operator', kind: 'maker' };
    }
    const human = copy.nodes.find(node => node.type === 'human');
    expect(validateGraph(copy, catalog)).toEqual([
      expect.objectContaining({ code: 'ASSIGNEE_NOT_CHECKER_FIELD', nodeId: human?.id }),
    ]);
  });

  it.each(['constructor', 'toString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf'])(
    'TC-WF-222 refuses the field key %s, which every object already answers to',
    key => {
      const graph = valid();
      const start = graph.nodes[0] as { config: StartConfig };
      start.config.fields.push({ key, label: 'X', type: 'text', required: false });
      expect(codes(graph)).toEqual(['BAD_FIELD_KEY']);
    },
  );

  it('TC-WF-40 accepts a valid graph and the two planted workflows', () => {
    expect(validateGraph(valid(), catalog)).toEqual([]);
    expect(validateGraph(CREATE_STAFF_GRAPH as WorkflowGraph, catalog)).toEqual([]);
    expect(validateGraph(COUNTER_DEPOSIT_GRAPH as WorkflowGraph, catalog)).toEqual([]);
  });

  // An admin edits a planted workflow from its published version, so every version must publish again.
  const planted = Object.entries(seedGraphs).filter(([name]) => name.endsWith('_GRAPH'));
  it.each(planted)('TC-WF-40b %s can be published from the builder', (_name, graph) => {
    const anyAction: ActionCatalog = {
      has: () => true,
      requiredParams: () => [],
      allowedStart: () => ({ roles: ['operator', 'admin'], kind: null }),
    };
    expect(validateGraph(graph as unknown as WorkflowGraph, anyAction)).toEqual([]);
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

  it('TC-WF-210 refuses a node the Start never leads to, even when that node reaches an End', () => {
    const graph = valid();
    graph.nodes.push({
      id: 'orphan',
      type: 'guard',
      label: 'O',
      position: { x: 0, y: 0 },
      config: { left: '1', op: '==', right: '1' },
    });
    graph.edges.push(
      edge('orphan', 'true', 'ok') as never,
      edge('orphan', 'false', 'err') as never,
    );
    expect(validateGraph(graph, catalog)).toEqual([
      expect.objectContaining({ code: 'UNREACHABLE_NODE', nodeId: 'orphan' }),
    ]);
  });

  it.each([
    'actor',
    'limits',
    'input',
    'context',
    'a.b',
    'limits.depositApprovalThreshold',
    '1x',
    '',
  ])(
    'TC-WF-211 refuses the field key %j, which would hide a system reference or cannot be one',
    key => {
      const graph = valid();
      (graph.nodes[0].config as StartConfig).fields.push({
        key,
        label: 'X',
        type: 'text',
        required: false,
      });
      expect(validateGraph(graph, catalog)).toContainEqual(
        expect.objectContaining({ code: 'BAD_FIELD_KEY', nodeId: 's' }),
      );
    },
  );

  it('TC-WF-212 refuses two fields with one key', () => {
    const graph = valid();
    (graph.nodes[0].config as StartConfig).fields.push({
      key: 'amount',
      label: 'Lần hai',
      type: 'text',
      required: false,
    });
    expect(validateGraph(graph, catalog)).toContainEqual(
      expect.objectContaining({ code: 'BAD_FIELD_KEY', nodeId: 's' }),
    );
  });

  // A published graph is run by the engine and read by `GET /startable`: a configuration they cannot
  // read must stop at publish, not answer 500 to whoever starts the workflow.
  it.each<[string, unknown]>([
    ['a type that does not exist', { key: 'f', label: 'F', type: 'hologram', required: false }],
    ['no label', { key: 'f', label: '', type: 'text', required: false }],
    ['required is not a boolean', { key: 'f', label: 'F', type: 'text' }],
    ['a select without options', { key: 'f', label: 'F', type: 'select', required: false }],
    ['a staff field without a filter', { key: 'f', label: 'F', type: 'staff', required: false }],
    [
      'requiredIf on a field that does not exist',
      {
        key: 'f',
        label: 'F',
        type: 'text',
        required: false,
        requiredIf: { field: 'none', op: '==', value: '1' },
      },
    ],
    [
      'requiredIf with an unknown operator',
      {
        key: 'f',
        label: 'F',
        type: 'text',
        required: false,
        requiredIf: { field: 'amount', op: '~', value: '1' },
      },
    ],
    [
      'requiredIf compared with a reference the form cannot resolve',
      {
        key: 'f',
        label: 'F',
        type: 'text',
        required: false,
        requiredIf: { field: 'amount', op: '>', value: '{{note}}' },
      },
    ],
  ])('TC-WF-213 refuses a start field with %s', (_name, field) => {
    const graph = valid();
    (graph.nodes[0].config as { fields: unknown[] }).fields.push(field);
    expect(validateGraph(graph, catalog)).toEqual([
      expect.objectContaining({ code: 'BAD_CONFIG', nodeId: 's' }),
    ]);
  });

  it('TC-WF-214 refuses a start whose fields are not a list', () => {
    const graph = valid();
    graph.nodes[0].config = {};
    (graph.nodes[1].config as ApiConfig).params = { accountNumber: '1', amount: '1' };
    expect(validateGraph(graph, catalog)).toEqual([
      expect.objectContaining({ code: 'BAD_CONFIG', nodeId: 's' }),
    ]);
  });

  const withGuard = (config: unknown): WorkflowGraph => {
    const graph = valid();
    graph.nodes.push({ id: 'g', type: 'guard', label: 'G', position: { x: 0, y: 0 }, config });
    graph.edges = graph.edges.filter(e => e.from !== 's');
    graph.edges.push(
      edge('s', 'next', 'g') as never,
      edge('g', 'true', 'a') as never,
      edge('g', 'false', 'err') as never,
    );
    return graph;
  };

  it.each<[string, unknown]>([
    ['nothing filled in', {}],
    ['an unknown operator', { left: '1', op: '=', right: '1' }],
    ['no right side', { left: '{{amount}}', op: '==' }],
    ['an empty left side', { left: '', op: '==', right: '1' }],
    ['an ordering on a text field', { left: '{{note}}', op: '>', right: '5' }],
    ['an ordering with a word', { left: '{{amount}}', op: '>', right: 'nhiều' }],
    ['an ordering with the actor', { left: '{{actor}}', op: '<', right: '5' }],
  ])('TC-WF-215 refuses a guard with %s', (_name, config) => {
    expect(validateGraph(withGuard(config), catalog)).toContainEqual(
      expect.objectContaining({ code: 'BAD_CONFIG', nodeId: 'g' }),
    );
  });

  it('TC-WF-216 accepts an ordering on a required money field, a limit or a whole number, and == on text', () => {
    for (const config of [
      { left: '{{amount}}', op: '>', right: '{{limits.depositApprovalThreshold}}' },
      { left: '{{amount}}', op: '<=', right: '5000000' },
      { left: '{{note}}', op: '==', right: '' },
    ]) {
      expect(validateGraph(withGuard(config), catalog)).toEqual([]);
    }
  });

  it('TC-WF-217 refuses an ordering on a money field that may be left empty', () => {
    const graph = withGuard({ left: '{{amount}}', op: '>', right: '5' });
    (graph.nodes[0].config as StartConfig).fields[1].required = false;
    expect(validateGraph(graph, catalog)).toContainEqual(
      expect.objectContaining({ code: 'BAD_CONFIG', nodeId: 'g' }),
    );
  });

  it.each<[string, unknown]>([
    ['no title', { assignee: 'who', requireNote: false }],
    ['requireNote is not a boolean', { title: 'Duyệt', assignee: 'who' }],
    [
      'an empty approve label',
      { title: 'Duyệt', assignee: 'who', requireNote: false, approveLabel: '' },
    ],
    [
      'a reject label of 41 characters',
      { title: 'Duyệt', assignee: 'who', requireNote: false, rejectLabel: 'x'.repeat(41) },
    ],
    [
      'a label that is not text',
      { title: 'Duyệt', assignee: 'who', requireNote: false, approveLabel: 7 },
    ],
  ])('TC-WF-218 refuses a human step with %s', (_name, config) => {
    const graph = valid();
    graph.nodes.push({ id: 'h', type: 'human', label: 'H', position: { x: 0, y: 0 }, config });
    graph.edges = graph.edges.filter(e => e.from !== 's');
    graph.edges.push(
      edge('s', 'next', 'h') as never,
      edge('h', 'approved', 'a') as never,
      edge('h', 'rejected', 'err') as never,
    );
    expect(validateGraph(graph, catalog)).toEqual([
      expect.objectContaining({ code: 'BAD_CONFIG', nodeId: 'h' }),
    ]);
  });

  it('TC-WF-218b accepts a human step that names its two buttons', () => {
    const graph = valid();
    graph.nodes.push({
      id: 'h',
      type: 'human',
      label: 'H',
      position: { x: 0, y: 0 },
      config: {
        title: 'Quyết định khóa',
        assignee: 'who',
        requireNote: false,
        approveLabel: 'Khóa thật',
        rejectLabel: 'Bỏ khóa',
      },
    });
    graph.edges = graph.edges.filter(e => e.from !== 's');
    graph.edges.push(
      edge('s', 'next', 'h') as never,
      edge('h', 'approved', 'a') as never,
      edge('h', 'rejected', 'err') as never,
    );
    expect(validateGraph(graph, catalog)).toEqual([]);
  });

  it('TC-WF-219 refuses an End with an unknown result and an action parameter that is not text', () => {
    const end = valid();
    end.nodes[2].config = { result: 'maybe' };
    expect(validateGraph(end, catalog)).toEqual([
      expect.objectContaining({ code: 'BAD_CONFIG', nodeId: 'ok' }),
    ]);
    const param = valid();
    (param.nodes[1].config as { params: Record<string, unknown> }).params.note = 7;
    expect(validateGraph(param, catalog)).toEqual([
      expect.objectContaining({ code: 'BAD_CONFIG', nodeId: 'a' }),
    ]);
  });

  it.each<[string, string[], 'maker' | 'checker' | null, boolean]>([
    ['a maker', ['operator'], 'maker', true],
    ['any operator', ['operator'], null, false],
    ['a checker', ['operator'], 'checker', false],
    ['an admin', ['admin'], null, false],
    ['an operator or an admin', ['operator', 'admin'], null, false],
  ])('TC-WF-220 a deposit started by %s', (_name, roles, kind, allowed) => {
    expect(validateGraph(valid(), catalog, { roles, kind })).toEqual(
      allowed ? [] : [expect.objectContaining({ code: 'ACTION_NOT_ALLOWED', nodeId: 'a' })],
    );
  });

  it.each<[string, Record<string, unknown>, boolean]>([
    ['the required amount', { matches: 'amount' }, true],
    ['nothing', {}, false],
    ['a field that does not exist', { matches: 'total' }, false],
    ['a field that is not money', { matches: 'accountNumber' }, false],
    ['itself', { matches: 'cashCount' }, false],
  ])('a cash count that matches %s', (_name, extra, allowed) => {
    const graph = valid();
    (graph.nodes[0].config as StartConfig).fields.push({
      key: 'cashCount',
      label: 'Bảng kê',
      type: 'cash_count',
      required: true,
      ...extra,
    });
    expect(validateGraph(graph, catalog)).toEqual(
      allowed ? [] : [expect.objectContaining({ code: 'BAD_CONFIG', nodeId: 's' })],
    );
  });

  it('a cash count cannot match an optional amount', () => {
    const graph = valid();
    const fields = (graph.nodes[0].config as StartConfig).fields;
    fields.push({ key: 'fee', label: 'Phí', type: 'money', required: false });
    fields.push({
      key: 'cashCount',
      label: 'Bảng kê',
      type: 'cash_count',
      required: true,
      matches: 'fee',
    });
    expect(validateGraph(graph, catalog)).toEqual([
      expect.objectContaining({ code: 'BAD_CONFIG', nodeId: 's' }),
    ]);
  });

  it('TC-WF-49 does not trust the shape of the JSON it is given', () => {
    expect(validateGraph({ nodes: 'x', edges: null } as never, catalog).length).toBeGreaterThan(0);
    expect(
      validateGraph({ nodes: [{ id: 's', type: 'weird' }], edges: [] } as never, catalog).length,
    ).toBeGreaterThan(0);
  });
});
