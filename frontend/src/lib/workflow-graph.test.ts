import { describe, expect, it } from 'vitest';
import {
  addNode,
  clampScale,
  connect,
  disconnect,
  edgePath,
  fieldKeyError,
  fitView,
  freeSpot,
  issueLabel,
  moveNode,
  nodeBox,
  portIn,
  portOut,
  removeNode,
  updateNode,
  zoomAt,
  type Graph,
  type Point,
  type GraphNode,
  type NodeType,
} from './workflow-graph';

const node = (id: string, type: NodeType, x = 0, y = 0): GraphNode => ({
  id,
  type,
  label: id,
  position: { x, y },
  config: {},
});
const base = (): Graph => ({
  nodes: [node('start', 'start'), node('guard_1', 'guard', 300), node('ok', 'end', 600)],
  edges: [
    { id: 'start:next', from: 'start', to: 'guard_1', label: 'next' },
    { id: 'guard_1:true', from: 'guard_1', to: 'ok', label: 'true' },
  ],
});

describe('addNode', () => {
  it('adds a node with a free id, a Vietnamese label and the configuration of its type', () => {
    const g = addNode(base(), 'guard', { x: 10, y: 20 });
    expect(g.nodes.at(-1)).toEqual({
      id: 'guard_2',
      type: 'guard',
      label: 'Điều kiện',
      position: { x: 10, y: 20 },
      config: { left: '', op: '>', right: '' },
    });
  });

  it.each<[NodeType, string, unknown]>([
    ['human', 'Duyệt', { title: 'Duyệt', assignee: '', requireNote: false }],
    ['api', 'Hành động', { action: '', params: {} }],
    ['end', 'Kết thúc', { result: 'completed' }],
  ])('starts a %s node as %s', (type, label, config) => {
    expect(addNode(base(), type, { x: 0, y: 0 }).nodes.at(-1)).toMatchObject({ label, config });
  });

  it('never makes a second Start, and makes one when there is none', () => {
    const g = base();
    expect(addNode(g, 'start', { x: 0, y: 0 })).toBe(g);
    const made = addNode({ nodes: [], edges: [] }, 'start', { x: 0, y: 0 });
    expect(made.nodes).toEqual([
      expect.objectContaining({ type: 'start', label: 'Bắt đầu', config: { fields: [] } }),
    ]);
  });

  it('does not change the graph it was given', () => {
    const g = base();
    addNode(g, 'end', { x: 0, y: 0 });
    expect(g).toEqual(base());
  });
});

describe('moveNode, updateNode, removeNode', () => {
  it('moves one node, to whole pixels', () => {
    const g = moveNode(base(), 'guard_1', { x: 12.6, y: -3.2 });
    expect(g.nodes[1]?.position).toEqual({ x: 13, y: -3 });
    expect(g.nodes[0]).toEqual(base().nodes[0]);
  });

  it('replaces the label or the configuration, and leaves the rest', () => {
    expect(updateNode(base(), 'ok', { label: 'Xong' }).nodes[2]).toEqual({
      ...node('ok', 'end', 600),
      label: 'Xong',
    });
    expect(updateNode(base(), 'ok', { config: { result: 'failed' } }).nodes[2]).toEqual({
      ...node('ok', 'end', 600),
      config: { result: 'failed' },
    });
  });

  it('removes a node with the edges into and out of it', () => {
    const g = removeNode(base(), 'guard_1');
    expect(g.nodes.map(n => n.id)).toEqual(['start', 'ok']);
    expect(g.edges).toEqual([]);
  });

  it('does not remove the Start', () => {
    const g = base();
    expect(removeNode(g, 'start')).toBe(g);
  });
});

describe('connect', () => {
  it('adds an edge named after its port', () => {
    expect(connect(base(), 'guard_1', 'false', 'ok').edges.at(-1)).toEqual({
      id: 'guard_1:false',
      from: 'guard_1',
      to: 'ok',
      label: 'false',
    });
  });

  it('replaces the edge already leaving that port', () => {
    const two = addNode(base(), 'end', { x: 0, y: 0 });
    const g = connect(two, 'guard_1', 'true', 'end_1');
    expect(g.edges.filter(e => e.from === 'guard_1')).toEqual([
      { id: 'guard_1:true', from: 'guard_1', to: 'end_1', label: 'true' },
    ]);
  });

  it.each([
    ['into the Start', 'guard_1', 'false', 'start'],
    ['into itself', 'guard_1', 'false', 'guard_1'],
    ['out of an End', 'ok', 'next', 'guard_1'],
    ['a port the node does not have', 'guard_1', 'approved', 'ok'],
    ['to a node that is not there', 'guard_1', 'false', 'ghost'],
  ])('refuses %s', (_name, from, label, to) => {
    const g = base();
    expect(connect(g, from, label, to)).toBe(g);
  });

  it('disconnect takes one edge away', () => {
    expect(disconnect(base(), 'guard_1:true').edges.map(e => e.id)).toEqual(['start:next']);
  });
});

describe('geometry', () => {
  const guard = node('g', 'guard', 100, 200);

  it('a node is 168 by 60', () => {
    expect(nodeBox(guard)).toEqual({ x: 100, y: 200, w: 168, h: 60 });
  });

  it('puts the ports out on the right edge, in the order of the labels', () => {
    expect(portOut(guard, 'true')).toEqual({ x: 268, y: 220 });
    expect(portOut(guard, 'false')).toEqual({ x: 268, y: 240 });
    expect(portOut(node('s', 'start'), 'next')).toEqual({ x: 168, y: 30 });
  });

  it('puts the port in at the middle of the left edge', () => {
    expect(portIn(guard)).toEqual({ x: 100, y: 230 });
  });

  it('draws an edge as a bezier leaving and arriving horizontally', () => {
    expect(edgePath({ x: 0, y: 0 }, { x: 200, y: 100 })).toBe('M 0 0 C 100 0, 100 100, 200 100');
    expect(edgePath({ x: 0, y: 0 }, { x: 20, y: 0 })).toBe('M 0 0 C 40 0, -20 0, 20 0');
  });
});

describe('view', () => {
  it('clamps the zoom', () => {
    expect(clampScale(0.01)).toBe(0.25);
    expect(clampScale(9)).toBe(1.5);
    expect(clampScale(0.8)).toBe(0.8);
  });

  it('fits every node inside the canvas, centred', () => {
    const g: Graph = { nodes: [node('a', 'start'), node('b', 'end', 1832, 440)], edges: [] };
    const view = fitView(g, { w: 1020, h: 700 });
    expect(view.scale).toBeCloseTo(0.5);
    for (const item of g.nodes) {
      const box = nodeBox(item);
      expect(box.x * view.scale + view.tx).toBeGreaterThanOrEqual(0);
      expect((box.x + box.w) * view.scale + view.tx).toBeLessThanOrEqual(1020);
      expect(box.y * view.scale + view.ty).toBeGreaterThanOrEqual(0);
      expect((box.y + box.h) * view.scale + view.ty).toBeLessThanOrEqual(700);
    }
  });

  it('keeps the scale in its range for a tiny and for a huge graph', () => {
    expect(fitView(base(), { w: 10_000, h: 10_000 }).scale).toBe(1.5);
    const huge: Graph = { nodes: [node('a', 'start'), node('b', 'end', 90_000)], edges: [] };
    expect(fitView(huge, { w: 800, h: 600 }).scale).toBe(0.25);
  });

  it('leaves an empty graph where it is', () => {
    expect(fitView({ nodes: [], edges: [] }, { w: 800, h: 600 })).toEqual({
      scale: 1,
      tx: 0,
      ty: 0,
    });
  });

  it('zooms around a point, so what is under the pointer stays there', () => {
    const before = { scale: 1, tx: 30, ty: -10 };
    const after = zoomAt(before, { x: 230, y: 190 }, 0.5);
    expect(after).toEqual({ scale: 0.5, tx: 130, ty: 90 });
    expect(zoomAt(before, { x: 0, y: 0 }, 100).scale).toBe(1.5);
  });
});

describe('fieldKeyError', () => {
  it.each([
    ['', 'Bắt buộc'],
    ['1x', 'Chỉ chữ và số, bắt đầu bằng chữ'],
    ['a.b', 'Chỉ chữ và số, bắt đầu bằng chữ'],
    ['số', 'Chỉ chữ và số, bắt đầu bằng chữ'],
    ['actor', 'Khóa dành riêng'],
    ['limits', 'Khóa dành riêng'],
    ['amount', 'Khóa bị trùng'],
  ])('%j is refused: %s', (key, message) => {
    expect(fieldKeyError([key, 'amount'], 0)).toBe(message);
  });

  it('accepts a key that is free', () => {
    expect(fieldKeyError(['cardType', 'amount'], 0)).toBeUndefined();
  });
});

describe('issueLabel', () => {
  it.each([
    ['MISSING_EDGE', 'Thiếu cạnh ra'],
    ['UNREACHABLE_NODE', 'Không tới được từ Bắt đầu'],
    ['UNREACHABLE_END', 'Không dẫn tới Kết thúc'],
    ['CYCLE', 'Luồng bị lặp vòng'],
    ['NO_START', 'Thiếu node Bắt đầu'],
    ['MANY_START', 'Nhiều hơn một node Bắt đầu'],
    ['BAD_CONFIG', 'Cấu hình chưa đủ hoặc sai'],
    ['BAD_FIELD_KEY', 'Khóa trường không hợp lệ'],
    ['UNKNOWN_REF', 'Tham chiếu tới trường không có'],
    ['UNKNOWN_ACTION', 'Chưa chọn hành động hợp lệ'],
    ['MISSING_PARAM', 'Thiếu tham số bắt buộc'],
    ['ACTION_NOT_ALLOWED', 'Người được start không được gọi hành động này'],
    ['ASSIGNEE_NOT_STAFF_FIELD', 'Người duyệt phải là trường kiểu nhân viên'],
    ['DANGLING_EDGE', 'Cạnh nối tới node không tồn tại'],
    ['DUPLICATE_EDGE', 'Hai cạnh cùng một cổng'],
    ['EDGE_FROM_END', 'Cạnh đi ra từ Kết thúc'],
    ['MALFORMED', 'Đồ thị sai định dạng'],
    ['TOO_LARGE', 'Đồ thị quá lớn'],
  ])('%s → %s', (code, label) => {
    expect(issueLabel(code)).toBe(label);
  });

  it('shows a code it does not know as it is', () => {
    expect(issueLabel('NEW_RULE')).toBe('NEW_RULE');
  });
});

describe('freeSpot', () => {
  const overlaps = (a: Point, b: Point) => Math.abs(a.x - b.x) < 168 && Math.abs(a.y - b.y) < 60;
  const at = (nodes: Point[]): Graph => ({
    nodes: nodes.map((position, i) => ({
      id: `n${i}`,
      type: 'end',
      label: '',
      position,
      config: {},
    })),
    edges: [],
  });

  it('keeps the wanted place when nothing is there', () => {
    expect(freeSpot(at([{ x: 0, y: 0 }]), { x: 400, y: 400 })).toEqual({ x: 400, y: 400 });
  });

  it('moves off a node that is already there', () => {
    const spot = freeSpot(at([{ x: 100, y: 100 }]), { x: 120, y: 110 });
    expect(overlaps(spot, { x: 100, y: 100 })).toBe(false);
  });

  it('never lands on any of many nodes added at the same place', () => {
    const placed: Point[] = [];
    for (let i = 0; i < 49; i += 1) {
      const spot = freeSpot(at(placed), { x: 300, y: 300 });
      expect(placed.some(other => overlaps(spot, other))).toBe(false);
      placed.push(spot);
    }
  });
});

describe('fieldKeyError on names of Object.prototype', () => {
  it.each(['constructor', 'toString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf'])(
    'refuses %s',
    key => {
      expect(fieldKeyError([key], 0)).toBe('Khóa dành riêng');
    },
  );
});
