import { REMAINING_REF, refsIn } from './expression';
import { autoKind } from './form-fields';
import {
  OUT_LABELS,
  type ApiConfig,
  type EndConfig,
  type GraphEdge,
  type GraphNode,
  type GuardConfig,
  type HumanConfig,
  type NodeType,
  type StartField,
  type WorkflowGraph,
} from './graph.types';
import { DISPUTE_REASONS } from './dispute-reasons';

/** Who starts a workflow: the roles and the operator kind of its definition. */
export interface Starters {
  roles: readonly string[];
  kind: 'maker' | 'checker' | null;
}

/** The actions a workflow may call, as far as the graph needs to know them. */
export interface ActionCatalog {
  has(name: string): boolean;
  requiredParams(name: string): string[];
  /** The roles that may be behind a run that calls this action, and the operator kind it asks for. */
  allowedStart(name: string): Starters;
}

export interface GraphIssue {
  code: string;
  nodeId?: string;
  message: string;
}

const NODE_TYPES = new Set<string>(Object.keys(OUT_LABELS));
const LIMIT_REF = 'limits.depositApprovalThreshold';
const SYSTEM_REFS = new Set(['actor', LIMIT_REF, REMAINING_REF]);

const FIELD_KEY = /^[a-zA-Z][a-zA-Z0-9]{0,39}$/;
/** Names the engine's scope uses: a field called one of them would hide, or be hidden by, a system value. */
const RESERVED_KEYS = new Set([
  'actor',
  'limits',
  'input',
  'context',
  // The forms and the engine read values with `values[key]`: on a plain object these already have one.
  ...Object.getOwnPropertyNames(Object.prototype),
]);
const FIELD_TYPES = new Set([
  'text',
  'email',
  'money',
  'account_number',
  'select',
  'staff',
  'id_number',
  'file',
  'fraud_flag',
  'graph_alert',
  'cash_count',
  'transfer_ref',
]);
/** The start fields the customer app sends, and their types. */
const CUSTOMER_FORM: Record<string, string> = {
  transferId: 'transfer_ref',
  reason: 'select',
  description: 'text',
  attachment: 'file',
};

const REQUIRED_IF_OPS = new Set(['==', '!=', '>']);
const GUARD_OPS = new Set(['>', '>=', '<', '<=', '==', '!=']);
const END_RESULTS = new Set(['completed', 'rejected', 'failed']);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';

/** What is wrong with one field of a start form, or `null`. The key has its own check. */
function fieldProblem(
  field: Record<string, unknown>,
  keys: Set<unknown>,
  all: unknown[],
): string | null {
  if (!isText(field.label)) return 'needs a label';
  if (typeof field.type !== 'string' || !FIELD_TYPES.has(field.type)) return 'has an unknown type';
  if (typeof field.required !== 'boolean') return 'must say whether it is required';
  if (
    field.type === 'select' &&
    !(Array.isArray(field.options) && field.options.length > 0 && field.options.every(isText))
  ) {
    return 'needs options';
  }
  if (
    field.type === 'cash_count' &&
    !all.some(
      other =>
        isObject(other) &&
        other.key === field.matches &&
        other.type === 'money' &&
        other.required === true,
    )
  ) {
    return 'needs a required money field to match';
  }
  if (field.type === 'staff') {
    const filter = field.staffFilter;
    if (
      !isObject(filter) ||
      filter.role !== 'operator' ||
      (filter.kind !== 'maker' && filter.kind !== 'checker')
    ) {
      return 'needs a staff filter';
    }
  }
  const rule = field.requiredIf;
  if (rule !== undefined) {
    if (
      !isObject(rule) ||
      !keys.has(rule.field) ||
      typeof rule.op !== 'string' ||
      !REQUIRED_IF_OPS.has(rule.op) ||
      typeof rule.value !== 'string'
    ) {
      return 'has a condition that names no field, operator or value';
    }
    // `GET /startable` resolves this value with nothing but the limits in hand.
    if (refsIn(rule.value).some(ref => ref !== LIMIT_REF && ref !== REMAINING_REF)) {
      return 'has a condition that compares with something the form cannot know';
    }
  }
  return null;
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

/** What must be filled before `field` can be asked for: what its condition, its count or its list reads. */
function dependsOn(field: StartField, fields: StartField[]): string[] {
  const out: string[] = [];
  const rule = field.requiredIf;
  if (isObject(rule)) {
    if (typeof rule.field === 'string') out.push(rule.field);
    if (typeof rule.value === 'string') out.push(...refsIn(rule.value));
  }
  if (field.type === 'cash_count' && field.matches) out.push(field.matches);
  if (field.type === 'fraud_flag' || field.type === 'graph_alert') {
    const account = fields.find(item => item.type === 'account_number');
    if (account) out.push(account.key);
  }
  return out;
}

/**
 * One form filled along the way. A field is filled by one step at most; whoever reads a field filled by a
 * step (a Guard, a condition, the person of a step) comes after that step was completed, on every path;
 * and an action only reads what was filled at the start, so an amount never changes under an approval.
 */
function fillIssues(
  nodes: GraphNode[],
  outgoing: Map<string, GraphEdge[]>,
  fields: StartField[],
  acyclic: boolean,
): GraphIssue[] {
  const issues: GraphIssue[] = [];
  const add = (code: string, node: GraphNode, message: string): void => {
    issues.push({ code, nodeId: node.id, message: `${node.id} ${message}` });
  };
  const known = new Set(fields.map(field => field.key));
  const fills = new Map<string, string[]>();
  const later = new Set<string>();
  for (const node of nodes) {
    if (node.type !== 'human' || !isObject(node.config) || node.config.fills === undefined)
      continue;
    const raw: unknown = node.config.fills;
    if (!Array.isArray(raw) || !raw.every(isText)) {
      add('BAD_CONFIG', node, 'has a list of fields to fill that is not a list of keys');
      continue;
    }
    for (const key of raw) {
      if (!known.has(key))
        add('UNKNOWN_FILL', node, `fills "${key}", which the Start does not have`);
      else if (later.has(key)) add('FILL_TWICE', node, `fills "${key}", which is already filled`);
      later.add(key);
    }
    fills.set(node.id, raw);
  }
  for (const node of nodes) {
    if (node.type !== 'human' || !isObject(node.config)) continue;
    const assignee = node.config.assignee;
    const chosen = fields.find(field => field.key === assignee);
    const byMaker = autoKind(assignee) === 'maker' || chosen?.staffFilter?.kind === 'maker';
    if (byMaker && (fills.get(node.id)?.length ?? 0) === 0) {
      add('MAKER_STEP_WITHOUT_FILLS', node, 'is done by a maker, so it must fill some fields');
    }
  }
  for (const node of nodes) {
    if (node.type !== 'api' || !isObject(node.config) || !isObject(node.config.params)) continue;
    for (const value of Object.values(node.config.params)) {
      if (typeof value !== 'string') continue;
      for (const ref of refsIn(value).filter(item => later.has(item))) {
        add('PARAM_FROM_STEP_FIELD', node, `uses {{${ref}}}, which is filled after the start`);
      }
    }
  }
  const starts = nodes.filter(node => node.type === 'start');
  if (!acyclic || starts.length !== 1) return issues;

  // The fields filled for certain on arrival at each node, walking the graph in topological order.
  const incoming = new Map<string, number>(nodes.map(node => [node.id, 0]));
  for (const list of outgoing.values()) {
    for (const edge of list) incoming.set(edge.to, (incoming.get(edge.to) ?? 0) + 1);
  }
  const atStart = new Set([...known].filter(key => !later.has(key)));
  const arrival = new Map<string, Set<string>>();
  const ready = nodes.filter(node => incoming.get(node.id) === 0).map(node => node.id);
  const byId = new Map(nodes.map(node => [node.id, node]));
  while (ready.length > 0) {
    const node = byId.get(ready.shift() as string) as GraphNode;
    const here = arrival.get(node.id) ?? atStart;
    for (const edge of outgoing.get(node.id) ?? []) {
      // A rejected step leaves its required fields empty, so only its approval counts as filled.
      const done = edge.label === 'approved' ? (fills.get(node.id) ?? []) : [];
      const through = new Set([...here, ...done]);
      const before = arrival.get(edge.to);
      arrival.set(edge.to, before ? new Set([...before].filter(key => through.has(key))) : through);
      incoming.set(edge.to, (incoming.get(edge.to) as number) - 1);
      if (incoming.get(edge.to) === 0) ready.push(edge.to);
    }
  }
  const need = (node: GraphNode, keys: string[], have: Set<string>): void => {
    for (const key of new Set(keys)) {
      if (!later.has(key) || have.has(key)) continue;
      add('FIELD_NOT_FILLED_YET', node, `reads "${key}" before the step that fills it is done`);
    }
  };
  for (const node of nodes) {
    if (!isObject(node.config)) continue;
    const have = arrival.get(node.id) ?? atStart;
    if (node.type === 'guard') {
      const sides = [node.config.left, node.config.right].filter(isText);
      need(node, sides.flatMap(refsIn), have);
    }
    if (node.type === 'human') {
      need(node, strings([node.config.assignee]), have);
      const form = new Set([...have, ...(fills.get(node.id) ?? [])]);
      for (const field of fields.filter(item => fills.get(node.id)?.includes(item.key))) {
        need(node, dependsOn(field, fields), form);
      }
    }
    if (node.type === 'start') {
      for (const field of fields.filter(item => !later.has(item.key))) {
        need(node, dependsOn(field, fields), atStart);
      }
    }
  }
  return issues;
}

/**
 * A workflow a customer starts (ADR-28) is filled by the customer app and answered to it, so its form has
 * to stay what the app sends and reads. Nobody else may hold a transfer field: it would show any
 * transfer to whoever types its id.
 */
function customerIssues(
  nodes: GraphNode[],
  fields: StartField[],
  starters: Starters | undefined,
): GraphIssue[] {
  if (!starters) return [];
  if (!starters.roles.includes('customer')) {
    return fields.some(field => field.type === 'transfer_ref')
      ? [
          {
            code: 'TRANSFER_REF_NOT_ALLOWED',
            message: 'Only a workflow a customer starts may name a transfer',
          },
        ]
      : [];
  }
  const filled = new Set<unknown>(
    nodes.flatMap(node => {
      const fills: unknown = isObject(node.config) ? node.config.fills : undefined;
      return node.type === 'human' && Array.isArray(fills) ? (fills as unknown[]) : [];
    }),
  );
  const atStart = new Map(
    fields.filter(field => !filled.has(field.key)).map(field => [field.key, field]),
  );
  const reasons = atStart.get('reason')?.options;
  const sendable =
    Object.entries(CUSTOMER_FORM).every(
      ([key, type]) => !atStart.has(key) || atStart.get(key)?.type === type,
    ) &&
    ['transferId', 'reason', 'description'].every(key => atStart.has(key)) &&
    [...atStart.values()].every(field => field.key in CUSTOMER_FORM) &&
    atStart.get('attachment')?.required !== true &&
    Array.isArray(reasons) &&
    DISPUTE_REASONS.every(reason => reasons.includes(reason));
  return sendable && filled.has('reply')
    ? []
    : [
        {
          code: 'CUSTOMER_FORM',
          message:
            'The Start must ask what the customer app sends (transferId, reason, description, attachment) and a step must fill "reply"',
        },
      ];
}

/**
 * The checks run before a version is published (and by the builder's "Kiểm tra" button): one start, no
 * cycle, every node reaches an end, every outgoing edge present once, every `{{reference}}` names a field of
 * the start form (or a system value), the person of a Human step is a staff field or an automatic kind, a
 * field is read only once it is filled, every action exists and has its parameters. The graph comes from JSON a person edited, so nothing in it is trusted.
 */
export function validateGraph(
  graph: WorkflowGraph,
  catalog: ActionCatalog,
  starters?: Starters,
): GraphIssue[] {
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

  // Every node must be on some path from the Start, or it is work that never runs.
  if (starts.length === 1) {
    const reached = new Set<string>([starts[0].id]);
    const frontier = [starts[0].id];
    while (frontier.length > 0) {
      for (const edge of outgoing.get(frontier.pop() as string) ?? []) {
        if (!reached.has(edge.to)) {
          reached.add(edge.to);
          frontier.push(edge.to);
        }
      }
    }
    for (const node of nodes) {
      if (!reached.has(node.id)) {
        issues.push({
          code: 'UNREACHABLE_NODE',
          nodeId: node.id,
          message: `The Start never leads to ${node.id}`,
        });
      }
    }
  }

  // Fields of the start form: what a reference may name, and which of them are staff.
  const fields: StartField[] = [];
  for (const node of starts) {
    const config = node.config;
    if (!isObject(config) || !Array.isArray(config.fields)) {
      issues.push({ code: 'BAD_CONFIG', nodeId: node.id, message: `${node.id} needs its fields` });
      continue;
    }
    const raws: unknown[] = config.fields;
    const keys = new Set<unknown>(raws.map(raw => (isObject(raw) ? raw.key : undefined)));
    const seen = new Set<string>();
    for (const raw of raws) {
      if (!isObject(raw)) {
        issues.push({ code: 'BAD_CONFIG', nodeId: node.id, message: 'A field is an object' });
        continue;
      }
      const key = typeof raw.key === 'string' ? raw.key : '';
      if (!FIELD_KEY.test(key) || RESERVED_KEYS.has(key) || seen.has(key)) {
        issues.push({
          code: 'BAD_FIELD_KEY',
          nodeId: node.id,
          message: `"${key}" cannot be the key of a field`,
        });
      }
      seen.add(key);
      const problem = fieldProblem(raw, keys, raws);
      if (problem) {
        issues.push({ code: 'BAD_CONFIG', nodeId: node.id, message: `Field "${key}" ${problem}` });
      }
      fields.push(raw as unknown as StartField);
    }
  }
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

  /** An ordering compares whole numbers: a number, the limit, or a money field that is always filled in. */
  const orderable = (operand: string): boolean => {
    if (/^-?[0-9]+$/.test(operand)) return true;
    const whole = /^\{\{\s*([A-Za-z0-9_.]+)\s*\}\}$/.exec(operand);
    if (!whole) return false;
    if (whole[1] === LIMIT_REF || whole[1] === REMAINING_REF) return true;
    const field = fields.find(item => item.key === whole[1]);
    return field?.type === 'money' && field.required === true;
  };
  const badConfig = (node: GraphNode, message: string): void => {
    issues.push({ code: 'BAD_CONFIG', nodeId: node.id, message: `${node.id} ${message}` });
  };

  for (const node of nodes) {
    const type: NodeType = node.type;
    if (!isObject(node.config)) {
      if (type !== 'start') badConfig(node, 'has no configuration');
      continue;
    }
    if (type === 'guard') {
      const config = node.config as Partial<GuardConfig>;
      checkRefs(node, config.left);
      checkRefs(node, config.right);
      const { left, op, right } = config;
      if (!isText(left) || typeof right !== 'string' || !op || !GUARD_OPS.has(op)) {
        badConfig(node, 'needs a left side, an operator and a right side');
      } else if (op !== '==' && op !== '!=' && !(orderable(left) && orderable(right))) {
        badConfig(node, 'orders values that are not always whole numbers');
      }
    } else if (type === 'end') {
      const config = node.config as Partial<EndConfig>;
      if (!config.result || !END_RESULTS.has(config.result)) badConfig(node, 'needs a result');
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
      if (starters) {
        const allowed = catalog.allowedStart(config.action);
        if (
          !starters.roles.every(role => allowed.roles.includes(role)) ||
          (allowed.kind !== null && starters.kind !== allowed.kind)
        ) {
          issues.push({
            code: 'ACTION_NOT_ALLOWED',
            nodeId: node.id,
            message: `${node.id} calls ${config.action}, which the people who start this workflow may not`,
          });
        }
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
      if (Object.values(params).some(value => typeof value !== 'string')) {
        badConfig(node, 'has a parameter that is not text');
      }
      for (const value of Object.values(params)) checkRefs(node, value);
    } else if (type === 'human') {
      const config = node.config as Partial<HumanConfig>;
      if (
        !isText(config.title) ||
        typeof config.requireNote !== 'boolean' ||
        (config.requireApproveNote !== undefined && typeof config.requireApproveNote !== 'boolean')
      ) {
        badConfig(node, 'needs a title, and whether a note is required');
      }
      const labels: unknown[] = [config.approveLabel, config.rejectLabel];
      if (labels.some(label => label !== undefined && (!isText(label) || label.length > 40))) {
        badConfig(node, 'has a button label that is not a text of 1 to 40 characters');
      }
      const field = fields.find(item => item.key === config.assignee);
      if (autoKind(config.assignee) === null && field?.type !== 'staff') {
        issues.push({
          code: 'ASSIGNEE_NOT_STAFF_FIELD',
          nodeId: node.id,
          message: `${node.id} must take its person from a staff field of the Start, or an automatic kind`,
        });
      }
    }
  }
  const looped = issues.some(issue => issue.code === 'CYCLE');
  issues.push(...fillIssues(nodes, outgoing, fields, !looped));
  issues.push(...customerIssues(nodes, fields, starters));
  return issues;
}
