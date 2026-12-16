import {
  OUT_LABELS,
  type GraphEdge,
  type GraphNode,
  type NodeType,
  type WorkflowGraph,
} from './graph.types';

export type ShapeResult =
  | { ok: true; graph: WorkflowGraph }
  | { ok: false; code: 'MALFORMED' | 'TOO_LARGE'; detail: string };

const MAX_NODES = 50;
const MAX_EDGES = 200;
const MAX_BYTES = 256 * 1024;
const MAX_DEPTH = 8;
const MAX_POSITION = 100_000;
const NODE_ID = /^[a-z0-9_]{1,40}$/;
const NODE_TYPES = new Set<string>(Object.keys(OUT_LABELS));
const EDGE_LABELS = new Set<string>(Object.values(OUT_LABELS).flat());

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** jsonb refuses a NUL and an unpaired surrogate: caught here they are a 422, caught there a 500. */
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?:^|[^\ud800-\udbff])[\udc00-\udfff]/;
const storableText = (text: string): boolean =>
  !text.includes('\u0000') && !LONE_SURROGATE.test(text);

function storable(value: unknown, depth: number): boolean {
  if (depth > MAX_DEPTH) return false;
  if (typeof value === 'string') return storableText(value);
  if (Array.isArray(value)) return value.every(item => storable(item, depth + 1));
  if (!isObject(value)) return true;
  return Object.getOwnPropertyNames(value).every(
    key => key !== '__proto__' && storableText(key) && storable(value[key], depth + 1),
  );
}

const coordinate = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= MAX_POSITION;

const bad = (detail: string): ShapeResult => ({ ok: false, code: 'MALFORMED', detail });

/**
 * What a draft must look like to be stored: nodes and edges of the known shape, within the size a canvas
 * needs, holding nothing jsonb refuses. It does not ask whether the workflow is finished (`validateGraph`
 * does, at publish). The graph returned has the known properties only.
 */
export function parseGraphShape(raw: unknown): ShapeResult {
  if (!isObject(raw) || !Array.isArray(raw.nodes) || !Array.isArray(raw.edges)) {
    return bad('A graph has nodes and edges');
  }
  const rawNodes: unknown[] = raw.nodes;
  const rawEdges: unknown[] = raw.edges;
  if (rawNodes.length > MAX_NODES || rawEdges.length > MAX_EDGES) {
    return {
      ok: false,
      code: 'TOO_LARGE',
      detail: `At most ${MAX_NODES} nodes, ${MAX_EDGES} edges`,
    };
  }

  const nodes: GraphNode[] = [];
  const nodeIds = new Set<string>();
  for (const node of rawNodes) {
    if (!isObject(node) || typeof node.id !== 'string' || !NODE_ID.test(node.id)) {
      return bad('A node needs an id of lower-case letters, digits or _');
    }
    if (nodeIds.has(node.id)) return bad(`Two nodes share the id ${node.id}`);
    nodeIds.add(node.id);
    if (typeof node.type !== 'string' || !NODE_TYPES.has(node.type)) {
      return bad(`${node.id} has an unknown type`);
    }
    if (typeof node.label !== 'string' || node.label.length > 80 || !storableText(node.label)) {
      return bad(`${node.id} needs a label of at most 80 characters`);
    }
    const position = node.position;
    if (!isObject(position) || !coordinate(position.x) || !coordinate(position.y)) {
      return bad(`${node.id} needs a position`);
    }
    if (!isObject(node.config) || !storable(node.config, 0)) {
      return bad(`${node.id} needs a config object`);
    }
    nodes.push({
      id: node.id,
      type: node.type as NodeType,
      label: node.label,
      position: { x: position.x, y: position.y },
      config: node.config,
    });
  }

  const edges: GraphEdge[] = [];
  const edgeIds = new Set<string>();
  for (const edge of rawEdges) {
    if (!isObject(edge)) return bad('An edge is an object');
    const { id, from, to, label } = edge;
    if (
      typeof id !== 'string' ||
      typeof from !== 'string' ||
      typeof to !== 'string' ||
      typeof label !== 'string' ||
      !EDGE_LABELS.has(label) ||
      [id, from, to].some(text => text.length < 1 || text.length > 120 || !storableText(text))
    ) {
      return bad('An edge needs an id, from, to and a known label');
    }
    if (edgeIds.has(id)) return bad(`Two edges share the id ${id}`);
    edgeIds.add(id);
    edges.push({ id, from, to, label: label as GraphEdge['label'] });
  }

  const graph: WorkflowGraph = { nodes, edges };
  if (Buffer.byteLength(JSON.stringify(graph), 'utf8') > MAX_BYTES) {
    return { ok: false, code: 'TOO_LARGE', detail: 'At most 256 KiB' };
  }
  return { ok: true, graph };
}
