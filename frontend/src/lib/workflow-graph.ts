/**
 * The workflow graph as the builder edits it: pure functions, every change returns a new graph. The canvas
 * only wires pointer events to these. Types mirror `backend/src/modules/workflow/graph/graph.types.ts`.
 */
export type NodeType = 'start' | 'guard' | 'human' | 'api' | 'end';

export interface Point {
  x: number;
  y: number;
}
export interface GraphNode {
  id: string;
  type: NodeType;
  label: string;
  position: Point;
  config: Record<string, unknown>;
}
export interface GraphEdge {
  id: string;
  from: string;
  to: string;
  label: string;
}
export interface Graph {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export const OUT_LABELS: Record<NodeType, string[]> = {
  start: ['next'],
  guard: ['true', 'false'],
  human: ['approved', 'rejected'],
  api: ['success', 'failure'],
  end: [],
};

const NEW_NODE: Record<NodeType, { label: string; config: () => Record<string, unknown> }> = {
  start: { label: 'Bắt đầu', config: () => ({ fields: [] }) },
  guard: { label: 'Điều kiện', config: () => ({ left: '', op: '>', right: '' }) },
  human: { label: 'Duyệt', config: () => ({ title: 'Duyệt', assignee: '', requireNote: false }) },
  api: { label: 'Hành động', config: () => ({ action: '', params: {} }) },
  end: { label: 'Kết thúc', config: () => ({ result: 'completed' }) },
};

export function addNode(g: Graph, type: NodeType, at: Point): Graph {
  if (type === 'start' && g.nodes.some(node => node.type === 'start')) return g;
  const taken = new Set(g.nodes.map(node => node.id));
  let n = 1;
  while (taken.has(`${type}_${n}`)) n += 1;
  const node: GraphNode = {
    id: `${type}_${n}`,
    type,
    label: NEW_NODE[type].label,
    position: { x: Math.round(at.x), y: Math.round(at.y) },
    config: NEW_NODE[type].config(),
  };
  return { ...g, nodes: [...g.nodes, node] };
}

export function moveNode(g: Graph, id: string, at: Point): Graph {
  const position = { x: Math.round(at.x), y: Math.round(at.y) };
  return { ...g, nodes: g.nodes.map(node => (node.id === id ? { ...node, position } : node)) };
}

export function updateNode(
  g: Graph,
  id: string,
  patch: { label?: string; config?: Record<string, unknown> },
): Graph {
  return { ...g, nodes: g.nodes.map(node => (node.id === id ? { ...node, ...patch } : node)) };
}

export function removeNode(g: Graph, id: string): Graph {
  if (g.nodes.some(node => node.id === id && node.type === 'start')) return g;
  return {
    nodes: g.nodes.filter(node => node.id !== id),
    edges: g.edges.filter(edge => edge.from !== id && edge.to !== id),
  };
}

/** One edge per port: connecting a port that already has one moves it. A refused edge returns `g` itself. */
export function connect(g: Graph, from: string, label: string, to: string): Graph {
  const source = g.nodes.find(node => node.id === from);
  const target = g.nodes.find(node => node.id === to);
  if (!source || !target || from === to || target.type === 'start') return g;
  if (!OUT_LABELS[source.type].includes(label)) return g;
  const id = `${from}:${label}`;
  const kept = g.edges.filter(
    edge => edge.id !== id && (edge.from !== from || edge.label !== label),
  );
  return { ...g, edges: [...kept, { id, from, to, label }] };
}

export function disconnect(g: Graph, edgeId: string): Graph {
  return { ...g, edges: g.edges.filter(edge => edge.id !== edgeId) };
}

const NODE_W = 168;
const NODE_H = 60;

export function nodeBox(node: GraphNode): { x: number; y: number; w: number; h: number } {
  return { x: node.position.x, y: node.position.y, w: NODE_W, h: NODE_H };
}

export function portOut(node: GraphNode, label: string): Point {
  const labels = OUT_LABELS[node.type];
  const index = Math.max(0, labels.indexOf(label));
  return {
    x: node.position.x + NODE_W,
    y: node.position.y + (NODE_H * (index + 1)) / (labels.length + 1),
  };
}

export function portIn(node: GraphNode): Point {
  return { x: node.position.x, y: node.position.y + NODE_H / 2 };
}

export function edgePath(from: Point, to: Point): string {
  const reach = Math.max(40, Math.abs(to.x - from.x) / 2);
  return `M ${from.x} ${from.y} C ${from.x + reach} ${from.y}, ${to.x - reach} ${to.y}, ${to.x} ${to.y}`;
}

/** Screen = world × scale + (tx, ty). */
export interface View {
  scale: number;
  tx: number;
  ty: number;
}

export function clampScale(scale: number): number {
  return Math.min(1.5, Math.max(0.25, scale));
}

const FIT_PADDING = 20;

export function fitView(g: Graph, size: { w: number; h: number }): View {
  if (g.nodes.length === 0) return { scale: 1, tx: 0, ty: 0 };
  const boxes = g.nodes.map(nodeBox);
  const left = Math.min(...boxes.map(box => box.x)) - FIT_PADDING;
  const top = Math.min(...boxes.map(box => box.y)) - FIT_PADDING;
  const width = Math.max(...boxes.map(box => box.x + box.w)) + FIT_PADDING - left;
  const height = Math.max(...boxes.map(box => box.y + box.h)) + FIT_PADDING - top;
  const scale = clampScale(Math.min(size.w / width, size.h / height));
  return {
    scale,
    tx: (size.w - width * scale) / 2 - left * scale,
    ty: (size.h - height * scale) / 2 - top * scale,
  };
}

/** The view after zooming by `factor` around a point of the screen. */
export function zoomAt(view: View, at: Point, factor: number): View {
  const scale = clampScale(view.scale * factor);
  const ratio = scale / view.scale;
  return { scale, tx: at.x - (at.x - view.tx) * ratio, ty: at.y - (at.y - view.ty) * ratio };
}

const FIELD_KEY = /^[a-zA-Z][a-zA-Z0-9]{0,39}$/;
const RESERVED_KEYS = new Set([
  'actor',
  'limits',
  'input',
  'context',
  // The forms read values with `values[key]`: on a plain object these already have one.
  ...Object.getOwnPropertyNames(Object.prototype),
]);

/** What is wrong with the key at `index`, in words for the input under it; the rules of the server. */
export function fieldKeyError(keys: string[], index: number): string | undefined {
  const key = keys[index] ?? '';
  if (key === '') return 'Bắt buộc';
  if (!FIELD_KEY.test(key)) return 'Chỉ chữ và số, bắt đầu bằng chữ';
  if (RESERVED_KEYS.has(key)) return 'Khóa dành riêng';
  if (keys.some((other, i) => i !== index && other === key)) return 'Khóa bị trùng';
  return undefined;
}

const ISSUE_LABEL: Record<string, string> = {
  MISSING_EDGE: 'Thiếu cạnh ra',
  UNREACHABLE_NODE: 'Không tới được từ Bắt đầu',
  UNREACHABLE_END: 'Không dẫn tới Kết thúc',
  CYCLE: 'Luồng bị lặp vòng',
  NO_START: 'Thiếu node Bắt đầu',
  MANY_START: 'Nhiều hơn một node Bắt đầu',
  BAD_CONFIG: 'Cấu hình chưa đủ hoặc sai',
  BAD_FIELD_KEY: 'Khóa trường không hợp lệ',
  ASSIGNEE_NOT_CHECKER_FIELD: 'Người duyệt phải chọn từ trường checker',
  UNKNOWN_REF: 'Tham chiếu tới trường không có',
  UNKNOWN_ACTION: 'Chưa chọn hành động hợp lệ',
  MISSING_PARAM: 'Thiếu tham số bắt buộc',
  ACTION_NOT_ALLOWED: 'Người được start không được gọi hành động này',
  ASSIGNEE_NOT_STAFF_FIELD: 'Người duyệt phải là trường kiểu nhân viên',
  DANGLING_EDGE: 'Cạnh nối tới node không tồn tại',
  DUPLICATE_EDGE: 'Hai cạnh cùng một cổng',
  EDGE_FROM_END: 'Cạnh đi ra từ Kết thúc',
  MALFORMED: 'Đồ thị sai định dạng',
  TOO_LARGE: 'Đồ thị quá lớn',
};

export function issueLabel(code: string): string {
  return ISSUE_LABEL[code] ?? code;
}

/** The place nearest to `at` where a new node covers none of the existing ones. */
export function freeSpot(g: Graph, at: Point): Point {
  const stepX = 200;
  const stepY = 90;
  const free = (p: Point) =>
    g.nodes.every(node => {
      const box = nodeBox(node);
      return Math.abs(p.x - box.x) >= box.w + 16 || Math.abs(p.y - box.y) >= box.h + 16;
    });
  // Rings of cells around `at`; a graph has at most 50 nodes, so a free cell is never far.
  for (let ring = 0; ; ring += 1) {
    for (let row = -ring; row <= ring; row += 1) {
      for (let col = -ring; col <= ring; col += 1) {
        if (Math.max(Math.abs(row), Math.abs(col)) !== ring) continue;
        const spot = { x: at.x + col * stepX, y: at.y + row * stepY };
        if (free(spot)) return spot;
      }
    }
  }
}
