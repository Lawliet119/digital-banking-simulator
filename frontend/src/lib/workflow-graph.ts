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
  guard: { label: 'Rule', config: () => ({ left: '', op: '>', right: '' }) },
  human: { label: 'Duyệt', config: () => ({ title: 'Duyệt', assignee: '', requireNote: false }) },
  api: { label: 'API', config: () => ({ action: '', params: {} }) },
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

const NODE_W = 180;
/** Height of the title part of a card: what a node with one outcome, or none, is made of. */
export const NODE_HEAD = 64;
/** A node with more than one outcome lists them under its title, one row and one port each. */
export const ROW_H = 22;
const ROWS_PAD = 6;
const heightOf = (type: NodeType): number => {
  const rows = OUT_LABELS[type].length;
  return rows > 1 ? NODE_HEAD + ROW_H * rows + ROWS_PAD : NODE_HEAD;
};
const MAX_NODE_H = Math.max(...(Object.keys(OUT_LABELS) as NodeType[]).map(heightOf));

export function nodeBox(node: GraphNode): { x: number; y: number; w: number; h: number } {
  return { x: node.position.x, y: node.position.y, w: NODE_W, h: heightOf(node.type) };
}

export function portOut(node: GraphNode, label: string): Point {
  const labels = OUT_LABELS[node.type];
  const x = node.position.x + NODE_W;
  if (labels.length < 2) return { x, y: node.position.y + NODE_HEAD / 2 };
  const index = Math.max(0, labels.indexOf(label));
  return { x, y: node.position.y + NODE_HEAD + ROW_H * index + ROW_H / 2 };
}

export function portIn(node: GraphNode): Point {
  return { x: node.position.x, y: node.position.y + NODE_HEAD / 2 };
}

const CORNER = 8;
/** How far an edge to a node behind its source goes out before it turns back. */
const DETOUR = 18;

function detourY(from: Point, to: Point): number {
  return Math.abs(to.y - from.y) > 80 ? (from.y + to.y) / 2 : Math.max(from.y, to.y) + 80;
}

function route(from: Point, to: Point): Point[] {
  if (to.x - from.x >= 24) {
    if (Math.abs(to.y - from.y) < 0.5) return [from, to];
    const x = (from.x + to.x) / 2;
    return [from, { x, y: from.y }, { x, y: to.y }, to];
  }
  const y = detourY(from, to);
  const out = from.x + DETOUR;
  const back = to.x - DETOUR;
  return [from, { x: out, y: from.y }, { x: out, y }, { x: back, y }, { x: back, y: to.y }, to];
}

/** An edge as right-angled segments with rounded corners. */
export function edgePath(from: Point, to: Point): string {
  const points = route(from, to);
  const at = (p: Point) => `${p.x} ${p.y}`;
  let d = `M ${at(points[0] as Point)}`;
  for (let i = 1; i < points.length - 1; i += 1) {
    const [a, p, b] = [points[i - 1], points[i], points[i + 1]] as [Point, Point, Point];
    const before = Math.abs(p.x - a.x) + Math.abs(p.y - a.y);
    const after = Math.abs(b.x - p.x) + Math.abs(b.y - p.y);
    const r = Math.min(CORNER, before / 2, after / 2);
    const enter = { x: p.x + Math.sign(a.x - p.x) * r, y: p.y + Math.sign(a.y - p.y) * r };
    const leave = { x: p.x + Math.sign(b.x - p.x) * r, y: p.y + Math.sign(b.y - p.y) * r };
    d += ` L ${at(enter)} Q ${at(p)} ${at(leave)}`;
  }
  return `${d} L ${at(points[points.length - 1] as Point)}`;
}

export function edgeLabelAt(from: Point, to: Point): Point {
  const x = (from.x + to.x) / 2;
  return { x, y: to.x - from.x >= 24 ? (from.y + to.y) / 2 : detourY(from, to) };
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

/** What a Human step may fill: every field of the Start with a key; `taken` is filled by another step. */
export function fillChoices(
  g: Graph,
  nodeId: string,
): { key: string; label: string; taken: boolean }[] {
  const fields = g.nodes.find(node => node.type === 'start')?.config.fields;
  const taken = new Set(
    g.nodes
      .filter(node => node.type === 'human' && node.id !== nodeId)
      .flatMap(node => (Array.isArray(node.config.fills) ? (node.config.fills as unknown[]) : [])),
  );
  return (Array.isArray(fields) ? (fields as { key?: unknown; label?: unknown }[]) : [])
    .filter(field => typeof field.key === 'string' && field.key !== '')
    .map(field => ({
      key: field.key as string,
      label: typeof field.label === 'string' && field.label ? field.label : (field.key as string),
      taken: taken.has(field.key),
    }));
}

const ISSUE_LABEL: Record<string, string> = {
  MISSING_EDGE: 'Thiếu cạnh ra',
  UNREACHABLE_NODE: 'Không tới được từ Bắt đầu',
  UNREACHABLE_END: 'Không dẫn tới Kết thúc',
  CYCLE: 'Luồng bị lặp vòng',
  TRANSFER_REF_NOT_ALLOWED: 'Chỉ workflow của khách mới có ô Giao dịch',
  CUSTOMER_FORM:
    'Form không khớp với app khách (transferId, reason, description, attachment; một bước điền reply)',
  NO_START: 'Thiếu node Bắt đầu',
  MANY_START: 'Nhiều hơn một node Bắt đầu',
  BAD_CONFIG: 'Cấu hình chưa đủ hoặc sai',
  BAD_FIELD_KEY: 'Khóa trường không hợp lệ',
  MAKER_STEP_WITHOUT_FILLS: 'Bước của maker phải có ô điền',
  UNKNOWN_FILL: 'Ô điền không có trong form',
  FILL_TWICE: 'Ô đã được điền ở bước khác',
  FIELD_NOT_FILLED_YET: 'Dùng ô trước khi được điền',
  PARAM_FROM_STEP_FIELD: 'Tham số chỉ lấy ô điền lúc bắt đầu',
  UNKNOWN_REF: 'Tham chiếu tới trường không có',
  UNKNOWN_ACTION: 'Chưa chọn hành động hợp lệ',
  MISSING_PARAM: 'Thiếu tham số bắt buộc',
  ACTION_NOT_ALLOWED: 'Người được start không được gọi hành động này',
  ASSIGNEE_NOT_STAFF_FIELD: 'Người làm phải là trường nhân viên hoặc tự giao',
  DANGLING_EDGE: 'Cạnh nối tới node không tồn tại',
  DUPLICATE_EDGE: 'Hai cạnh cùng một cổng',
  EDGE_FROM_END: 'Cạnh đi ra từ Kết thúc',
  MALFORMED: 'Đồ thị sai định dạng',
  TOO_LARGE: 'Đồ thị quá lớn',
};

export function issueLabel(code: string): string {
  return ISSUE_LABEL[code] ?? code;
}

/** The place nearest to `at` where a new node, of any type, covers none of the existing ones. */
export function freeSpot(g: Graph, at: Point): Point {
  const stepX = NODE_W + 40;
  const stepY = MAX_NODE_H + 26;
  const free = (p: Point) =>
    g.nodes.every(node => {
      const box = nodeBox(node);
      return (
        Math.abs(p.x - box.x) >= box.w + 16 ||
        p.y + MAX_NODE_H + 16 <= box.y ||
        box.y + box.h + 16 <= p.y
      );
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

/** Undo and redo. Changes recorded one after another with the same `tag` (a drag, typing) are one step. */
export interface History<T> {
  past: T[];
  present: T;
  future: T[];
  tag: string | null;
}

const MAX_STEPS = 100;

export function startHistory<T>(present: T): History<T> {
  return { past: [], present, future: [], tag: null };
}

export function record<T>(h: History<T>, next: T, tag?: string): History<T> {
  if (tag !== undefined && tag === h.tag) return { ...h, present: next, future: [] };
  return {
    past: [...h.past, h.present].slice(-MAX_STEPS),
    present: next,
    future: [],
    tag: tag ?? null,
  };
}

export function undo<T>(h: History<T>): History<T> {
  if (h.past.length === 0) return h;
  return {
    past: h.past.slice(0, -1),
    present: h.past[h.past.length - 1] as T,
    future: [h.present, ...h.future],
    tag: null,
  };
}

export function redo<T>(h: History<T>): History<T> {
  if (h.future.length === 0) return h;
  return {
    past: [...h.past, h.present],
    present: h.future[0] as T,
    future: h.future.slice(1),
    tag: null,
  };
}

/** Columns from left to right: a node stands one column after the furthest node that leads to it. */
export function layout(g: Graph): Graph {
  if (g.nodes.length === 0) return g;
  const depth = new Map<string, number>(
    g.nodes.filter(node => node.type === 'start').map(node => [node.id, 0]),
  );
  // Longest path by relaxation; bounded by the number of nodes, so a draft that loops still ends.
  for (let pass = 0; pass < g.nodes.length; pass += 1) {
    let moved = false;
    for (const edge of g.edges) {
      const from = depth.get(edge.from);
      if (from === undefined) continue;
      const next = Math.min(from + 1, g.nodes.length - 1);
      if ((depth.get(edge.to) ?? -1) < next) {
        depth.set(edge.to, next);
        moved = true;
      }
    }
    if (!moved) break;
  }
  const last = Math.max(-1, ...depth.values());
  const columns = new Map<number, GraphNode[]>();
  for (const node of g.nodes) {
    const column = depth.get(node.id) ?? last + 1;
    columns.set(column, [...(columns.get(column) ?? []), node]);
  }
  const gap = 48;
  const heights = new Map(
    [...columns].map(([column, nodes]) => [
      column,
      nodes.reduce((sum, node) => sum + nodeBox(node).h + gap, -gap),
    ]),
  );
  const tallest = Math.max(...heights.values());
  const placed = new Map<string, Point>();
  for (const [column, nodes] of columns) {
    let y = 40 + Math.round((tallest - (heights.get(column) ?? 0)) / 2);
    const ordered = [...nodes].sort(
      (a, b) => a.position.y - b.position.y || a.id.localeCompare(b.id),
    );
    for (const node of ordered) {
      placed.set(node.id, { x: 40 + column * (NODE_W + 90), y });
      y += nodeBox(node).h + gap;
    }
  }
  return {
    ...g,
    nodes: g.nodes.map(node => ({ ...node, position: placed.get(node.id) ?? node.position })),
  };
}

type Rect = { x: number; y: number; w: number; h: number };

/** The whole graph and the part of it on screen, scaled into a box of `size`. */
export function minimap(
  g: Graph,
  view: View,
  stage: { w: number; h: number },
  size: { w: number; h: number },
): { nodes: (Rect & { id: string; type: NodeType })[]; frame: Rect } {
  const screen: Rect = {
    x: -view.tx / view.scale,
    y: -view.ty / view.scale,
    w: stage.w / view.scale,
    h: stage.h / view.scale,
  };
  const boxes = [...g.nodes.map(nodeBox), screen];
  const left = Math.min(...boxes.map(box => box.x));
  const top = Math.min(...boxes.map(box => box.y));
  const width = Math.max(1, Math.max(...boxes.map(box => box.x + box.w)) - left);
  const height = Math.max(1, Math.max(...boxes.map(box => box.y + box.h)) - top);
  const k = Math.min(size.w / width, size.h / height);
  const dx = (size.w - width * k) / 2;
  const dy = (size.h - height * k) / 2;
  const scaled = (box: Rect): Rect => ({
    x: (box.x - left) * k + dx,
    y: (box.y - top) * k + dy,
    w: box.w * k,
    h: box.h * k,
  });
  return {
    nodes: g.nodes.map(node => ({ id: node.id, type: node.type, ...scaled(nodeBox(node)) })),
    frame: scaled(screen),
  };
}
