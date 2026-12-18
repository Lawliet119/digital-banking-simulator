import { DISPUTE_GRAPH, DISPUTE_ONE_STEP_GRAPH } from '@database/seeds/workflow-seed.graphs';
import { cannotReject } from './form-fields';
import type { StartConfig, StartField, WorkflowGraph } from './graph.types';
import { validateGraph, type ActionCatalog, type Starters } from './graph.validator';

const catalog: ActionCatalog = {
  has: () => false,
  requiredParams: () => [],
  allowedStart: () => ({ roles: [], kind: null }),
};
const CUSTOMER: Starters = { roles: ['customer'], kind: null };
const STAFF: Starters = { roles: ['operator'], kind: 'maker' };

const seeded = (): WorkflowGraph => JSON.parse(JSON.stringify(DISPUTE_GRAPH)) as WorkflowGraph;
const fieldsOf = (graph: WorkflowGraph): StartField[] =>
  (graph.nodes[0].config as StartConfig).fields;
const codes = (graph: WorkflowGraph, starters: Starters) =>
  validateGraph(graph, catalog, starters).map(issue => issue.code);

describe('the dispute workflow', () => {
  it('TC-DS-01 the planted graph publishes for a customer', () => {
    expect(validateGraph(seeded(), catalog, CUSTOMER)).toEqual([]);
  });

  it('TC-DS-02 a transfer field belongs only to a workflow a customer starts', () => {
    expect(codes(seeded(), STAFF)).toContain('TRANSFER_REF_NOT_ALLOWED');
  });

  it('TC-DS-03 refuses a version the customer app could not fill or be answered by', () => {
    const extra = seeded();
    fieldsOf(extra).push({ key: 'phone', label: 'Điện thoại', type: 'text', required: true });
    expect(codes(extra, CUSTOMER)).toContain('CUSTOMER_FORM');

    const mistyped = seeded();
    fieldsOf(mistyped).find(field => field.key === 'transferId')!.type = 'text';
    expect(codes(mistyped, CUSTOMER)).toContain('CUSTOMER_FORM');

    const mute = seeded();
    const reply = mute.nodes.find(node => node.id === 'reply')!;
    (reply.config as { fills: string[] }).fills = ['proposal2'];
    expect(codes(mute, CUSTOMER)).toContain('CUSTOMER_FORM');
  });

  it('TC-DS-04 only a maker step whose two ways meet cannot be turned down', () => {
    const graph = seeded();
    expect(cannotReject(graph, 'investigate')).toBe(true);
    expect(cannotReject(graph, 'reply')).toBe(true);
    expect(cannotReject(graph, 'conclude')).toBe(false);
    // A checker's decision is a statement of its own, even when both ways lead on.
    expect(cannotReject(graph, 'conclude2')).toBe(false);
  });

  it('TC-DS-05 the version with one maker step publishes and asks about the recipient only when there is one', () => {
    const graph = JSON.parse(JSON.stringify(DISPUTE_ONE_STEP_GRAPH)) as WorkflowGraph;
    expect(validateGraph(graph, catalog, CUSTOMER)).toEqual([]);
    expect(graph.nodes.map(node => node.id)).not.toEqual(expect.arrayContaining(['contact']));
    expect(cannotReject(graph, 'investigate')).toBe(true);
    expect(fieldsOf(graph).find(field => field.key === 'contactResult')).toMatchObject({
      required: false,
      requiredIf: { field: 'reason', op: '!=', value: 'NOT_RECEIVED' },
      section: 'Liên hệ người nhận',
    });
    // The planted first version stays as it was: its migration compares the graph.
    expect(DISPUTE_GRAPH.nodes.map(node => node.id)).toContain('contact');
  });
});
