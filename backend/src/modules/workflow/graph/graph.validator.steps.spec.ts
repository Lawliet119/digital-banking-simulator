import type { StartField, WorkflowGraph } from './graph.types';
import { validateGraph, type ActionCatalog } from './graph.validator';

const catalog: ActionCatalog = {
  has: name => name === 'deposit',
  requiredParams: () => ['accountNumber', 'amount'],
  allowedStart: () => ({ roles: ['operator'], kind: 'maker' }),
};

const edge = (from: string, label: string, to: string) => ({
  id: `${from}:${label}`,
  from,
  to,
  label,
});
const node = (id: string, type: string, config: Record<string, unknown>) => ({
  id,
  type,
  label: id,
  position: { x: 0, y: 0 },
  config,
});
const human = (assignee: string, fills?: string[]) => ({
  title: 'T',
  assignee,
  requireNote: false,
  ...(fills ? { fills } : {}),
});

const FIELDS: StartField[] = [
  { key: 'accountNumber', label: 'Số tài khoản', type: 'account_number', required: true },
  { key: 'amount', label: 'Số tiền', type: 'money', required: true },
  {
    key: 'clerk',
    label: 'Người lập',
    type: 'staff',
    required: true,
    staffFilter: { role: 'operator', kind: 'maker' },
  },
  { key: 'result', label: 'Kết quả', type: 'select', required: true, options: ['a', 'b'] },
  { key: 'extra', label: 'Thêm', type: 'text', required: false },
];

interface Shape {
  fields?: StartField[];
  fill?: Record<string, unknown>;
  approve?: Record<string, unknown>;
  params?: Record<string, string>;
}

/** start → fill (maker) → approve (checker) → deposit → ok; either rejection ends. */
const graph = (shape: Shape = {}): WorkflowGraph =>
  JSON.parse(
    JSON.stringify({
      nodes: [
        node('s', 'start', { fields: shape.fields ?? FIELDS }),
        node('fill', 'human', shape.fill ?? human('auto:maker', ['result', 'extra'])),
        node('approve', 'human', shape.approve ?? human('auto:checker')),
        node('pay', 'api', {
          action: 'deposit',
          params: shape.params ?? { accountNumber: '{{accountNumber}}', amount: '{{amount}}' },
        }),
        node('ok', 'end', { result: 'completed' }),
        node('no', 'end', { result: 'rejected' }),
        node('err', 'end', { result: 'failed' }),
      ],
      edges: [
        edge('s', 'next', 'fill'),
        edge('fill', 'approved', 'approve'),
        edge('fill', 'rejected', 'no'),
        edge('approve', 'approved', 'pay'),
        edge('approve', 'rejected', 'no'),
        edge('pay', 'success', 'ok'),
        edge('pay', 'failure', 'err'),
      ],
    }),
  ) as WorkflowGraph;

/** The same, with a Guard put on the edge `from:label`; both of its outcomes go on to the old target. */
const withGuard = (from: string, label: string, left: string): WorkflowGraph => {
  const g = graph();
  const cut = g.edges.find(e => e.from === from && e.label === label)!;
  const target = cut.to;
  cut.to = 'g';
  g.nodes.push(node('g', 'guard', { left, op: '==', right: 'a' }) as never);
  g.edges.push(edge('g', 'true', target) as never, edge('g', 'false', target) as never);
  return g;
};

const issues = (g: WorkflowGraph) => validateGraph(g, catalog);
const codes = (g: WorkflowGraph) => issues(g).map(i => i.code);

describe('validateGraph: one form filled along the way', () => {
  it('TC-SF-01 a maker step that fills fields, then a checker step, publishes', () => {
    expect(issues(graph())).toEqual([]);
  });

  it('TC-SF-02 a step done by a maker must fill something, whichever way the maker is named', () => {
    for (const assignee of ['auto:maker', 'clerk']) {
      for (const empty of [human(assignee), human(assignee, [])]) {
        expect(issues(graph({ fill: empty }))).toEqual([
          expect.objectContaining({ code: 'MAKER_STEP_WITHOUT_FILLS', nodeId: 'fill' }),
        ]);
      }
      expect(issues(graph({ fill: human(assignee, ['result']) }))).toEqual([]);
    }
  });

  it('TC-SF-03 a field is filled by one step at most, and only a field of the form', () => {
    expect(codes(graph({ approve: human('auto:checker', ['result']) }))).toContain('FILL_TWICE');
    expect(codes(graph({ fill: human('auto:maker', ['nope']) }))).toContain('UNKNOWN_FILL');
    expect(codes(graph({ fill: human('auto:maker', ['result', 'result']) }))).toContain(
      'FILL_TWICE',
    );
    expect(codes(graph({ fill: { ...human('auto:maker'), fills: 'result' } }))).toContain(
      'BAD_CONFIG',
    );
  });

  it('TC-SF-04 a Guard reads a step field only where the step is completed on every path', () => {
    expect(issues(withGuard('fill', 'approved', '{{result}}'))).toEqual([]);
    for (const [from, label] of [
      ['s', 'next'],
      ['fill', 'rejected'],
    ]) {
      expect(issues(withGuard(from, label, '{{result}}'))).toEqual([
        expect.objectContaining({ code: 'FIELD_NOT_FILLED_YET', nodeId: 'g' }),
      ]);
    }
  });

  it('TC-SF-05 a condition compares only with what is filled by then', () => {
    const rule = { field: 'result', op: '==' as const, value: 'a' };
    const on = (key: string) =>
      FIELDS.map(f => (f.key === key ? { ...f, required: false, requiredIf: rule } : f));
    // `extra` sits in the same step as `result`: one form, as at the start.
    expect(issues(graph({ fields: on('extra') }))).toEqual([]);
    // `amount` is asked at the start, before anyone has filled `result`.
    expect(codes(graph({ fields: on('amount') }))).toContain('FIELD_NOT_FILLED_YET');
  });

  it('TC-SF-06 the person of a step is chosen before the step', () => {
    const clerkLater = human('auto:maker', ['result', 'clerk']);
    expect(codes(graph({ fill: human('clerk', ['result', 'clerk']) }))).toContain(
      'FIELD_NOT_FILLED_YET',
    );
    expect(issues(graph({ fill: clerkLater }))).toEqual([]);
  });

  it('TC-SF-07 the parameters of an action come from the start of the run only', () => {
    const fields = FIELDS.concat({ key: 'paid', label: 'Đã thu', type: 'money', required: true });
    expect(
      issues(
        graph({
          fields,
          fill: human('auto:maker', ['result', 'paid']),
          params: { accountNumber: '{{accountNumber}}', amount: '{{paid}}' },
        }),
      ),
    ).toEqual([expect.objectContaining({ code: 'PARAM_FROM_STEP_FIELD', nodeId: 'pay' })]);
  });

  it('TC-SF-08 a person is a field of the form or one of the two automatic kinds', () => {
    expect(codes(graph({ approve: human('auto:admin') }))).toContain('ASSIGNEE_NOT_STAFF_FIELD');
  });
});
