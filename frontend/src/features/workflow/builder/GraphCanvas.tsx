import {
  useEffect,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  NODE_HEAD,
  OUT_LABELS,
  ROW_H,
  connect,
  edgeLabelAt,
  edgePath,
  fitView,
  minimap,
  moveNode,
  nodeBox,
  portIn,
  portOut,
  type Graph,
  type GraphNode,
  type NodeType,
  type Point,
  type View,
} from '../../../lib/workflow-graph';
import { outcomeLabel } from '../../../lib/workflow';
import { TYPE_NAME, TypeIcon } from './icons';

export type Selection = { kind: 'node'; id: string } | { kind: 'edge'; id: string } | null;

/** What a palette item carries while it is dragged onto the canvas. */
export const DRAG_TYPE = 'application/x-workflow-node';

type Drag =
  | { kind: 'pan'; from: Point; view: View }
  | { kind: 'node'; id: string; offset: Point; tag: string }
  | { kind: 'link'; from: string; label: string; to: Point };

const short = (text: string) => (text.length > 23 ? `${text.slice(0, 22)}…` : text);

const MINIMAP = { w: 208, h: 128 };
let drags = 0;

function NodeCard({
  node,
  onPort,
}: {
  node: GraphNode;
  onPort: (event: ReactPointerEvent, label: string, at: Point) => void;
}) {
  const box = nodeBox(node);
  const labels = OUT_LABELS[node.type];
  return (
    <>
      <rect className="body" x={box.x} y={box.y} width={box.w} height={box.h} rx={12} />
      <g className="decor">
        <path
          className="head"
          d={`M ${box.x + 1} ${box.y + 12} a 11 11 0 0 1 11 -11 h ${box.w - 24} a 11 11 0 0 1 11 11 v 16 h ${2 - box.w} z`}
        />
        <rect className="chip-bg" x={box.x + 10} y={box.y + 6} width={19} height={19} rx={6} />
        <g className="chip-icon">
          <TypeIcon type={node.type} size={13} x={box.x + 13} y={box.y + 9} />
        </g>
        <text className="kind" x={box.x + 37} y={box.y + 19.5}>
          {TYPE_NAME[node.type].toUpperCase()}
        </text>
        <text className="title" x={box.x + 12} y={box.y + 49}>
          {short(node.label)}
        </text>
        {labels.length > 1 &&
          labels.map((label, index) => (
            <g key={label}>
              <line
                className="row-line"
                x1={box.x + 10}
                x2={box.x + box.w - 10}
                y1={box.y + NODE_HEAD + ROW_H * index}
                y2={box.y + NODE_HEAD + ROW_H * index}
              />
              <text
                className={index ? 'outcome quiet' : 'outcome'}
                x={box.x + 12}
                y={box.y + NODE_HEAD + ROW_H * index + 14.5}
              >
                {outcomeLabel(label)}
              </text>
            </g>
          ))}
      </g>
      {node.type !== 'start' && (
        <circle className="wf-port in" cx={portIn(node).x} cy={portIn(node).y} r={5} />
      )}
      {labels.map(label => {
        const at = portOut(node, label);
        return (
          <circle
            key={label}
            className="wf-port"
            data-testid="port"
            data-port={`${node.id}:${label}`}
            cx={at.x}
            cy={at.y}
            r={6}
            onPointerDown={event => onPort(event, label, at)}
          >
            <title>{outcomeLabel(label) || 'Tiếp'}</title>
          </circle>
        );
      })}
    </>
  );
}

/**
 * The SVG canvas of the builder. It only turns pointer events into calls of `lib/workflow-graph`: drag a
 * node to move it, drag from a port and drop on a node to connect, drag the background to pan, wheel to
 * zoom, drop a palette item to add a step.
 */
export function GraphCanvas({
  graph,
  editable,
  selection,
  bad,
  onSelect,
  onChange,
  onDropType,
  view,
  onView,
  showMap,
}: {
  graph: Graph;
  editable: boolean;
  selection: Selection;
  /** Nodes the last check complained about. */
  bad: Set<string>;
  onSelect: (selection: Selection) => void;
  /** `tag` groups the changes of one gesture into one undo step. */
  onChange: (graph: Graph, tag?: string) => void;
  onDropType: (type: NodeType, at: Point) => void;
  /** `null` until the canvas knows its size and has fitted the graph. */
  view: View | null;
  onView: (view: View) => void;
  showMap: boolean;
}) {
  const svg = useRef<SVGSVGElement>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const shown = view ?? { scale: 1, tx: 0, ty: 0 };
  const latest = useRef({ view: shown, onView });
  useEffect(() => {
    latest.current = { view: shown, onView };
  });

  useEffect(() => {
    const element = svg.current;
    if (!element) return;
    const observer = new ResizeObserver(() => {
      const { width, height } = element.getBoundingClientRect();
      if (width > 0 && height > 0) setSize({ w: width, h: height });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const fitted = view !== null;
  useEffect(() => {
    if (!fitted && size) onView(fitView(graph, size));
  }, [fitted, size, graph, onView]);

  // React attaches `wheel` as a passive listener; zooming must keep the page from scrolling.
  useEffect(() => {
    const element = svg.current;
    if (!element) return;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      const box = element.getBoundingClientRect();
      const at = { x: event.clientX - box.left, y: event.clientY - box.top };
      const { view: now, onView: set } = latest.current;
      const scale = Math.min(1.5, Math.max(0.25, now.scale * (event.deltaY < 0 ? 1.1 : 1 / 1.1)));
      const ratio = scale / now.scale;
      set({ scale, tx: at.x - (at.x - now.tx) * ratio, ty: at.y - (at.y - now.ty) * ratio });
    };
    element.addEventListener('wheel', wheel, { passive: false });
    return () => element.removeEventListener('wheel', wheel);
  }, []);

  function screenOf(event: { clientX: number; clientY: number }): Point {
    const box = svg.current?.getBoundingClientRect();
    return { x: event.clientX - (box?.left ?? 0), y: event.clientY - (box?.top ?? 0) };
  }
  function worldOf(event: { clientX: number; clientY: number }): Point {
    const at = screenOf(event);
    return { x: (at.x - shown.tx) / shown.scale, y: (at.y - shown.ty) / shown.scale };
  }
  function begin(event: ReactPointerEvent, next: Drag) {
    event.stopPropagation();
    svg.current?.setPointerCapture(event.pointerId);
    setDrag(next);
  }

  function move(event: ReactPointerEvent) {
    if (!drag) return;
    if (drag.kind === 'pan') {
      const at = screenOf(event);
      onView({
        ...drag.view,
        tx: drag.view.tx + at.x - drag.from.x,
        ty: drag.view.ty + at.y - drag.from.y,
      });
    } else if (drag.kind === 'node') {
      const at = worldOf(event);
      const node = graph.nodes.find(item => item.id === drag.id);
      const next = { x: at.x - drag.offset.x, y: at.y - drag.offset.y };
      if (
        node &&
        (Math.round(next.x) !== node.position.x || Math.round(next.y) !== node.position.y)
      )
        onChange(moveNode(graph, drag.id, next), drag.tag);
    } else {
      setDrag({ ...drag, to: worldOf(event) });
    }
  }

  function end(event: ReactPointerEvent) {
    if (drag?.kind === 'link') {
      // The pointer is captured by the svg, so the node under it is found by its box.
      const at = worldOf(event);
      const target = [...graph.nodes].reverse().find(node => {
        const box = nodeBox(node);
        return (
          at.x >= box.x - 12 && at.x <= box.x + box.w && at.y >= box.y && at.y <= box.y + box.h
        );
      });
      if (target) {
        const next = connect(graph, drag.from, drag.label, target.id);
        if (next !== graph) onChange(next);
      }
    }
    setDrag(null);
  }

  function dragOver(event: ReactDragEvent) {
    if (!editable || !event.dataTransfer.types.includes(DRAG_TYPE)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  }
  function drop(event: ReactDragEvent) {
    const type = event.dataTransfer.getData(DRAG_TYPE);
    if (!editable || !Object.hasOwn(OUT_LABELS, type)) return;
    event.preventDefault();
    const at = worldOf(event);
    onDropType(type as NodeType, { x: at.x - 90, y: at.y - NODE_HEAD / 2 });
  }

  const byId = new Map<string, GraphNode>(graph.nodes.map(node => [node.id, node]));
  const source = drag?.kind === 'link' ? byId.get(drag.from) : undefined;
  const map = showMap && size && view ? minimap(graph, view, size, MINIMAP) : null;

  return (
    <>
      <svg
        ref={svg}
        className="wf-svg"
        data-testid="canvas"
        onPointerDown={event => {
          onSelect(null);
          begin(event, { kind: 'pan', from: screenOf(event), view: shown });
        }}
        onPointerMove={move}
        onPointerUp={end}
        onPointerCancel={() => setDrag(null)}
        onDragOver={dragOver}
        onDrop={drop}
      >
        <g transform={`translate(${shown.tx} ${shown.ty}) scale(${shown.scale})`}>
          {graph.edges.map(edge => {
            const from = byId.get(edge.from);
            const to = byId.get(edge.to);
            if (!from || !to) return null;
            const a = portOut(from, edge.label);
            const b = portIn(to);
            const path = edgePath(a, b);
            const name = edge.label === 'next' ? '' : outcomeLabel(edge.label);
            const at = edgeLabelAt(a, b);
            const width = name.length * 5.6 + 16;
            const selected = selection?.kind === 'edge' && selection.id === edge.id;
            return (
              <g key={edge.id} data-testid="edge" data-edge={edge.id}>
                <path className={selected ? 'wf-edge selected' : 'wf-edge'} d={path} />
                <path
                  className="wf-edge-hit"
                  d={path}
                  onPointerDown={event => {
                    event.stopPropagation();
                    onSelect({ kind: 'edge', id: edge.id });
                  }}
                />
                {name && (
                  <g className="wf-pill">
                    <rect x={at.x - width / 2} y={at.y - 9} width={width} height={18} rx={9} />
                    <text x={at.x} y={at.y + 3.4}>
                      {name}
                    </text>
                  </g>
                )}
              </g>
            );
          })}
          {drag?.kind === 'link' && source && (
            <path className="wf-edge draft" d={edgePath(portOut(source, drag.label), drag.to)} />
          )}
          {graph.nodes.map(node => {
            const selected = selection?.kind === 'node' && selection.id === node.id;
            const classes = ['wf-node', `wf-${node.type}`];
            if (selected) classes.push('selected');
            if (bad.has(node.id)) classes.push('bad');
            return (
              <g
                key={node.id}
                className={classes.join(' ')}
                data-testid="node"
                data-node={node.id}
                onPointerDown={event => {
                  onSelect({ kind: 'node', id: node.id });
                  if (!editable) return event.stopPropagation();
                  const at = worldOf(event);
                  drags += 1;
                  begin(event, {
                    kind: 'node',
                    id: node.id,
                    offset: { x: at.x - node.position.x, y: at.y - node.position.y },
                    tag: `move:${drags}`,
                  });
                }}
              >
                <NodeCard
                  node={node}
                  onPort={(event, label, at) => {
                    if (!editable) return event.stopPropagation();
                    begin(event, { kind: 'link', from: node.id, label, to: at });
                  }}
                />
              </g>
            );
          })}
        </g>
      </svg>
      {map && (
        <div className="wf-mini" aria-hidden="true">
          <svg width={MINIMAP.w} height={MINIMAP.h}>
            {map.nodes.map(item => (
              <rect
                key={item.id}
                className={`wf-mini-node wf-${item.type}`}
                x={item.x}
                y={item.y}
                width={item.w}
                height={item.h}
                rx={3}
              />
            ))}
            <rect
              className="wf-mini-frame"
              x={map.frame.x}
              y={map.frame.y}
              width={map.frame.w}
              height={map.frame.h}
              rx={4}
            />
          </svg>
        </div>
      )}
    </>
  );
}
