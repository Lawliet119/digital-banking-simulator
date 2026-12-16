import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import {
  OUT_LABELS,
  connect,
  edgePath,
  fitView,
  moveNode,
  nodeBox,
  portIn,
  portOut,
  zoomAt,
  type Graph,
  type GraphNode,
  type NodeType,
  type Point,
  type View,
} from '../../../lib/workflow-graph';
import { outcomeLabel } from '../../../lib/workflow';

export type Selection = { kind: 'node'; id: string } | { kind: 'edge'; id: string } | null;

const KIND: Record<NodeType, string> = {
  start: 'BẮT ĐẦU',
  guard: 'ĐIỀU KIỆN',
  human: 'DUYỆT',
  api: 'HÀNH ĐỘNG',
  end: 'KẾT THÚC',
};

type Drag =
  | { kind: 'pan'; from: Point; view: View }
  | { kind: 'node'; id: string; offset: Point }
  | { kind: 'link'; from: string; label: string; to: Point };

const short = (text: string) => (text.length > 22 ? `${text.slice(0, 21)}…` : text);

/**
 * The SVG canvas of the builder. It only turns pointer events into calls of `lib/workflow-graph`: drag a
 * node to move it, drag from a port and drop on a node to connect, drag the background to pan, wheel to zoom.
 */
export function GraphCanvas({
  graph,
  editable,
  selection,
  bad,
  onSelect,
  onChange,
  view,
  onView,
}: {
  graph: Graph;
  editable: boolean;
  selection: Selection;
  /** Nodes the last check complained about. */
  bad: Set<string>;
  onSelect: (selection: Selection) => void;
  onChange: (graph: Graph) => void;
  /** `null` until the canvas knows its size and has fitted the graph. */
  view: View | null;
  onView: (view: View) => void;
}) {
  const svg = useRef<SVGSVGElement>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const shown = view ?? { scale: 1, tx: 0, ty: 0 };
  const latest = useRef({ view: shown, onView });
  useEffect(() => {
    latest.current = { view: shown, onView };
  });

  const fitted = view !== null;
  useEffect(() => {
    if (fitted || !svg.current) return;
    const { width, height } = svg.current.getBoundingClientRect();
    if (width > 0 && height > 0) onView(fitView(graph, { w: width, h: height }));
  }, [fitted, graph, onView]);

  // React attaches `wheel` as a passive listener; zooming must keep the page from scrolling.
  useEffect(() => {
    const element = svg.current;
    if (!element) return;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      const box = element.getBoundingClientRect();
      const at = { x: event.clientX - box.left, y: event.clientY - box.top };
      latest.current.onView(zoomAt(latest.current.view, at, event.deltaY < 0 ? 1.1 : 1 / 1.1));
    };
    element.addEventListener('wheel', wheel, { passive: false });
    return () => element.removeEventListener('wheel', wheel);
  }, []);

  function screenOf(event: ReactPointerEvent): Point {
    const box = svg.current?.getBoundingClientRect();
    return { x: event.clientX - (box?.left ?? 0), y: event.clientY - (box?.top ?? 0) };
  }
  function worldOf(event: ReactPointerEvent): Point {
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
        onChange(moveNode(graph, drag.id, next));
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

  const byId = new Map<string, GraphNode>(graph.nodes.map(node => [node.id, node]));
  const source = drag?.kind === 'link' ? byId.get(drag.from) : undefined;

  return (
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
    >
      <g transform={`translate(${shown.tx} ${shown.ty}) scale(${shown.scale})`}>
        {graph.edges.map(edge => {
          const from = byId.get(edge.from);
          const to = byId.get(edge.to);
          if (!from || !to) return null;
          const a = portOut(from, edge.label);
          const path = edgePath(a, portIn(to));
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
              {edge.label !== 'next' && (
                <text className="wf-edge-label" x={a.x + 10} y={a.y - 5}>
                  {outcomeLabel(edge.label)}
                </text>
              )}
            </g>
          );
        })}
        {drag?.kind === 'link' && source && (
          <path className="wf-edge draft" d={edgePath(portOut(source, drag.label), drag.to)} />
        )}
        {graph.nodes.map(node => {
          const box = nodeBox(node);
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
                begin(event, {
                  kind: 'node',
                  id: node.id,
                  offset: { x: at.x - node.position.x, y: at.y - node.position.y },
                });
              }}
            >
              <rect className="body" x={box.x} y={box.y} width={box.w} height={box.h} rx={12} />
              <text className="kind" x={box.x + 14} y={box.y + 22}>
                {KIND[node.type]}
              </text>
              <text x={box.x + 14} y={box.y + 41}>
                {short(node.label)}
              </text>
              {node.type !== 'start' && (
                <circle className="wf-port in" cx={portIn(node).x} cy={portIn(node).y} r={6} />
              )}
              {OUT_LABELS[node.type].map(label => {
                const at = portOut(node, label);
                return (
                  <circle
                    key={label}
                    className="wf-port"
                    data-testid="port"
                    data-port={`${node.id}:${label}`}
                    cx={at.x}
                    cy={at.y}
                    r={7}
                    onPointerDown={event => {
                      if (!editable) return event.stopPropagation();
                      begin(event, { kind: 'link', from: node.id, label, to: at });
                    }}
                  >
                    <title>{outcomeLabel(label) || 'Tiếp'}</title>
                  </circle>
                );
              })}
            </g>
          );
        })}
      </g>
    </svg>
  );
}
