import { refsIn } from './expression';
import {
  OUT_LABELS,
  type ApiConfig,
  type GraphEdge,
  type GraphNode,
  type GuardConfig,
  type HumanConfig,
  type NodeType,
  type StartConfig,
  type StartField,
  type WorkflowGraph,
} from './graph.types';

/** The actions a workflow may call (Task 5 implements it), as far as the graph needs to know them. */
export interface ActionCatalog {
  has(name: string): boolean;
  requiredParams(name: string): string[];
}

export interface GraphIssue {
  code: string;
  nodeId?: string;
  message: string;
}

const NODE_TYPES = new Set<string>(Object.keys(OUT_LABELS));
const SYSTEM_REFS = new Set(['actor', 'limits.depositApprovalThreshold']);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The checks run before a version is published (and by the builder's "Kiểm tra" button): one start, no
 * cycle, every node reaches an end, every outgoing edge present once, every `{{reference}}` names a field of
 * the start form (or a system value), the person of a Human step is a staff field, every action exists and
 * has its parameters. The graph comes from JSON a person edited, so nothing in it is trusted.
 */
export function validateGraph(graph: WorkflowGraph, catalog: ActionCatalog): GraphIssue[] {
  if (!isObject(graph) || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) {
    return [{ code: 'MALFORMED', message: 'A graph has nodes and edges' }];
  }
  const issues: GraphIssue[] = [];
  const nodes: GraphNode[] = [];
  for (const raw of graph.nodes as unknown[]) {
    if (!isObject(raw) || typeof raw.id !== 'string' || !NODE_TYPES.has(String(raw.type))) {
      issues.push({ code: 'MALFORMED', message: 'A node needs an id and a known type' });
      continue;
    }
    nodes.push(raw as unknown as GraphNode);
  }
  const edges: GraphEdge[] = [];
  for (const raw of graph.edges as unknown[]) {
    if (
      !isObject(raw) ||
      typeof raw.from !== 'string' ||
      typeof raw.to !== 'string' ||
      typeof raw.label !== 'string'
    ) {
      issues.push({ code: 'MALFORMED', message: 'An edge needs from, to and a label' });
      continue;
    }
    edges.push(raw as unknown as GraphEdge);
  }
  if (issues.length > 0) return issues;

  const byId = new Map<string, GraphNode>();
  for (const node of nodes) {
    if (byId.has(node.id)) {
      issues.push({
        code: 'MALFORMED',
        nodeId: node.id,
        message: `Two nodes share the id ${node.id}`,
      });
    }
    byId.set(node.id, node);
  }

  const starts = nodes.filter(node => node.type === 'start');
  if (starts.length === 0) issues.push({ code: 'NO_START', message: 'A workflow needs a Start' });
  if (starts.length > 1) {
    issues.push({ code: 'MANY_START', nodeId: starts[1].id, message: 'A workflow has one Start' });
  }

  // Edges: both ends exist, nothing leaves an End, no label is used twice by one node.
  const outgoing = new Map<string, GraphEdge[]>(nodes.map(node => [node.id, []]));
  for (const edge of edges) {
    const from = byId.get(edge.from);
    if (!from || !byId.has(edge.to)) {
      issues.push({
        code: 'DANGLING_EDGE',
        nodeId: from ? from.id : edge.from,
        message: `Edge ${edge.from} → ${edge.to} points at a node that does not exist`,
      });
      continue;
    }
    if (from.type === 'end') {
      issues.push({ code: 'EDGE_FROM_END', nodeId: from.id, message: 'Nothing leaves an End' });
      continue;
    }
    const list = outgoing.get(from.id) as GraphEdge[];
    if (list.some(other => other.label === edge.label)) {
      issues.push({
        code: 'DUPLICATE_EDGE',
        nodeId: from.id,
        message: `${from.id} has two edges labelled ${edge.label}`,
      });
      continue;
    }
    list.push(edge);
  }
  for (const node of nodes) {
    if (node.type === 'end') continue;
    const have = new Set((outgoing.get(node.id) as GraphEdge[]).map(edge => edge.label));
    for (const label of OUT_LABELS[node.type]) {
      if (!have.has(label)) {
        issues.push({
          code: 'MISSING_EDGE',
          nodeId: node.id,
          message: `${node.id} needs an edge labelled ${label}`,
        });
      }
    }
  }

  // Cycles: depth first with three colours, reporting the node where the loop closes.
  const colour = new Map<string, 0 | 1 | 2>();
  const visit = (id: string): void => {
    colour.set(id, 1);
    for (const edge of outgoing.get(id) ?? []) {
      const state = colour.get(edge.to) ?? 0;
      if (state === 1) {
        issues.push({
          code: 'CYCLE',
          nodeId: edge.to,
          message: `The path loops back to ${edge.to}`,
        });
      } else if (state === 0) visit(edge.to);
    }
    colour.set(id, 2);
  };
  for (const node of nodes) if ((colour.get(node.id) ?? 0) === 0) visit(node.id);

  // Every node must reach an End: walk the edges backwards from the Ends.
  const incoming = new Map<string, string[]>(nodes.map(node => [node.id, []]));
  for (const list of outgoing.values())
    for (const edge of list) incoming.get(edge.to)?.push(edge.from);
  const reaches = new Set<string>(nodes.filter(node => node.type === 'end').map(node => node.id));
  const queue = [...reaches];
  while (queue.length > 0) {
    for (const from of incoming.get(queue.shift() as string) ?? []) {
      if (!reaches.has(from)) {
        reaches.add(from);
        queue.push(from);
      }
    }
  }
  for (const node of nodes) {
    if (!reaches.has(node.id)) {
      issues.push({
        code: 'UNREACHABLE_END',
        nodeId: node.id,
        message: `${node.id} never reaches an End`,
      });
    }
  }

  // Fields of the start form: what a reference may name, and which of them are staff.
  const fields: StartField[] = starts.flatMap(node => {
    const config = node.config as Partial<StartConfig> | undefined;
    return Array.isArray(config?.fields) ? config.fields : [];
  });
  const fieldKeys = new Set(fields.map(field => field.key));
  const knownRef = (ref: string): boolean => SYSTEM_REFS.has(ref) || fieldKeys.has(ref);
  const checkRefs = (node: GraphNode, value: unknown): void => {
    if (typeof value !== 'string') return;
    for (const ref of refsIn(value)) {
      if (!knownRef(ref)) {
        issues.push({
          code: 'UNKNOWN_REF',
          nodeId: node.id,
          message: `${node.id} uses {{${ref}}}, which the Start does not have`,
        });
      }
    }
  };

  for (const node of nodes) {
    const type: NodeType = node.type;
    if (type === 'guard') {
      const config = node.config as Partial<GuardConfig>;
      checkRefs(node, config.left);
      checkRefs(node, config.right);
    } else if (type === 'api') {
      const config = node.config as Partial<ApiConfig>;
      if (typeof config.action !== 'string' || !catalog.has(config.action)) {
        issues.push({
          code: 'UNKNOWN_ACTION',
          nodeId: node.id,
          message: `${node.id} calls an action that does not exist`,
        });
        continue;
      }
      const params = isObject(config.params) ? config.params : {};
      for (const required of catalog.requiredParams(config.action)) {
        if (typeof params[required] !== 'string' || params[required] === '') {
          issues.push({
            code: 'MISSING_PARAM',
            nodeId: node.id,
            message: `${node.id} needs the parameter ${required}`,
          });
        }
      }
      for (const value of Object.values(params)) checkRefs(node, value);
    } else if (type === 'human') {
      const config = node.config as Partial<HumanConfig>;
      const field = fields.find(item => item.key === config.assignee);
      if (!field || field.type !== 'staff') {
        issues.push({
          code: 'ASSIGNEE_NOT_STAFF_FIELD',
          nodeId: node.id,
          message: `${node.id} must take its person from a staff field of the Start`,
        });
      }
    }
  }
  return issues;
}
