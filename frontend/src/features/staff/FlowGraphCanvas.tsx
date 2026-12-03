import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router';
import { Tag } from '../../components/ui';
import { formatDateTime } from '../../lib/dates';
import { formatVnd } from '../../lib/money';

export type GraphPattern = 'LAYERING_CYCLE' | 'SMURF_GATHER' | 'PASS_THROUGH';
export type GraphNodeRole = 'SOURCE' | 'INTERMEDIARY' | 'DESTINATION' | 'CYCLE_MEMBER';

export interface FlowGraphNode {
  readonly accountId: string;
  readonly accountNumber: string | null;
  readonly ownerName: string | null;
  readonly role: GraphNodeRole;
  readonly inDegree: number;
  readonly outDegree: number;
  readonly hasOpenFlag: boolean;
}

export interface FlowGraphEdge {
  readonly transferId: string;
  readonly fromAccountId: string;
  readonly toAccountId: string;
  readonly amount: string;
  readonly occurredAt: string;
  readonly stepIndex: number;
  readonly hasFraudFlag: boolean;
  readonly fraudScore: number | null;
  readonly riskLevel: 'MEDIUM' | 'HIGH' | null;
}

interface PositionedNode {
  readonly node: FlowGraphNode;
  readonly x: number;
  readonly y: number;
}

interface ComputedLayout {
  readonly placed: readonly PositionedNode[];
  readonly width: number;
  readonly height: number;
  readonly centerX: number;
  readonly centerY: number;
}

interface EdgeGeometry {
  readonly edge: FlowGraphEdge;
  readonly pathD: string;
  readonly labelX: number;
  readonly labelY: number;
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
}

const ROLE_META: Record<
  GraphNodeRole,
  { label: string; accent: string; softBg: string; softInk: string }
> = {
  SOURCE: {
    label: 'Nguồn',
    accent: '#0e7490',
    softBg: '#ecfeff',
    softInk: '#0e7490',
  },
  INTERMEDIARY: {
    label: 'Trung gian',
    accent: '#b45309',
    softBg: '#fef3c7',
    softInk: '#92400e',
  },
  DESTINATION: {
    label: 'Đích gom',
    accent: '#be123c',
    softBg: '#ffe4e6',
    softInk: '#9f1239',
  },
  CYCLE_MEMBER: {
    label: 'Chu trình',
    accent: '#334155',
    softBg: '#f1f5f9',
    softInk: '#334155',
  },
};

const NODE_W = 186;
const NODE_H = 66;
const BASE_VIEW_W = 740;
const BUTTON_ZOOM_FACTOR = 1.25;

interface ViewBoxBounds {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

interface CameraState {
  readonly scale: number;
  readonly tx: number;
  readonly ty: number;
}

function computeFitCamera(stageW: number, stageH: number, vb: ViewBoxBounds): CameraState {
  const pad = 28;
  const availW = Math.max(80, stageW - pad * 2);
  const availH = Math.max(80, stageH - pad * 2);
  const scale = Math.min(availW / Math.max(vb.w, 1), availH / Math.max(vb.h, 1), 1.3);
  const tx = (stageW - vb.w * scale) / 2 - vb.x * scale;
  const ty = (stageH - vb.h * scale) / 2 - vb.y * scale;
  return { scale, tx, ty };
}

function zoomCameraAt(
  prev: CameraState,
  factor: number,
  mx: number,
  my: number,
  minScale: number,
  maxScale: number,
): CameraState {
  const nextScale = Math.min(maxScale, Math.max(minScale, prev.scale * factor));
  if (Math.abs(nextScale - prev.scale) < 1e-6) return prev;
  const ratio = nextScale / prev.scale;
  return {
    scale: nextScale,
    tx: mx - (mx - prev.tx) * ratio,
    ty: my - (my - prev.ty) * ratio,
  };
}

function gridStepForScale(scale: number): number {
  let step = 24 * scale;
  if (!Number.isFinite(step) || step <= 0) return 24;
  while (step < 14) step *= 2;
  while (step > 44) step /= 2;
  return step;
}

function useDrawioCamera(
  stageRef: React.RefObject<HTMLDivElement | null>,
  viewBox: ViewBoxBounds,
  active: boolean,
) {
  const [camera, setCamera] = useState<CameraState>({ scale: 1, tx: 0, ty: 0 });
  const [fitScale, setFitScale] = useState(1);
  const [scaleBounds, setScaleBounds] = useState({ minScale: 0.2, maxScale: 4 });
  const [isDragging, setIsDragging] = useState(false);

  const boundsRef = useRef({ minScale: 0.2, maxScale: 4 });
  const hasUserAdjustedRef = useRef(false);
  const cameraRef = useRef(camera);
  useEffect(() => {
    cameraRef.current = camera;
  }, [camera]);

  const dragRef = useRef<{
    active: boolean;
    pointerId: number;
    startX: number;
    startY: number;
    originTx: number;
    originTy: number;
    moved: boolean;
  }>({
    active: false,
    pointerId: -1,
    startX: 0,
    startY: 0,
    originTx: 0,
    originTy: 0,
    moved: false,
  });
  const suppressClickRef = useRef(false);

  const fitToStage = useCallback(() => {
    const stageEl = stageRef.current;
    if (!stageEl) return;
    const rect = stageEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const fitted = computeFitCamera(rect.width, rect.height, viewBox);
    setFitScale(fitted.scale);
    const nextBounds = {
      minScale: Math.max(0.15, fitted.scale * 0.35),
      maxScale: Math.max(3.5, fitted.scale * 6),
    };
    boundsRef.current = nextBounds;
    setScaleBounds(nextBounds);
    setCamera(fitted);
  }, [stageRef, viewBox]);

  useLayoutEffect(() => {
    if (!active) return;
    hasUserAdjustedRef.current = false;
    fitToStage();
  }, [active, fitToStage]);

  useEffect(() => {
    if (!active) return;
    const stageEl = stageRef.current;
    if (!stageEl || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (!hasUserAdjustedRef.current) {
        fitToStage();
      }
    });
    observer.observe(stageEl);
    return () => observer.disconnect();
  }, [active, fitToStage, stageRef]);

  useEffect(() => {
    if (!active) return;
    const stageEl = stageRef.current;
    if (!stageEl) return;

    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = stageEl.getBoundingClientRect();
      const mx = event.clientX - rect.left;
      const my = event.clientY - rect.top;
      const unit = event.deltaMode === 1 ? 18 : event.deltaMode === 2 ? rect.height : 1;
      const dy = Math.max(-180, Math.min(180, event.deltaY * unit));
      const factor = Math.exp(-dy * 0.0024);
      hasUserAdjustedRef.current = true;
      setCamera(prev =>
        zoomCameraAt(prev, factor, mx, my, boundsRef.current.minScale, boundsRef.current.maxScale),
      );
    };

    stageEl.addEventListener('wheel', onWheel, { passive: false });
    return () => stageEl.removeEventListener('wheel', onWheel);
  }, [active, stageRef]);

  const zoomAtCenter = useCallback(
    (factor: number) => {
      const stageEl = stageRef.current;
      const rect = stageEl?.getBoundingClientRect();
      const cx = rect ? rect.width / 2 : 0;
      const cy = rect ? rect.height / 2 : 0;
      hasUserAdjustedRef.current = true;
      setCamera(prev =>
        zoomCameraAt(prev, factor, cx, cy, boundsRef.current.minScale, boundsRef.current.maxScale),
      );
    },
    [stageRef],
  );

  const zoomIn = useCallback(() => zoomAtCenter(BUTTON_ZOOM_FACTOR), [zoomAtCenter]);
  const zoomOut = useCallback(() => zoomAtCenter(1 / BUTTON_ZOOM_FACTOR), [zoomAtCenter]);

  const resetFit = useCallback(() => {
    hasUserAdjustedRef.current = false;
    fitToStage();
  }, [fitToStage]);

  const onPointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    dragRef.current = {
      active: true,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originTx: cameraRef.current.tx,
      originTy: cameraRef.current.ty,
      moved: false,
    };
    suppressClickRef.current = false;
  }, []);

  const onPointerMove = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag.active) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) > 4) {
      drag.moved = true;
      suppressClickRef.current = true;
      setIsDragging(true);
      event.currentTarget.setPointerCapture(drag.pointerId);
    }
    if (drag.moved) {
      hasUserAdjustedRef.current = true;
      setCamera(prev => ({
        ...prev,
        tx: drag.originTx + dx,
        ty: drag.originTy + dy,
      }));
    }
  }, []);

  const onPointerEnd = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag.active) return;
    if (drag.moved && event.currentTarget.hasPointerCapture(drag.pointerId)) {
      event.currentTarget.releasePointerCapture(drag.pointerId);
    }
    drag.active = false;
    setIsDragging(false);
    if (suppressClickRef.current) {
      window.setTimeout(() => {
        suppressClickRef.current = false;
      }, 0);
    }
  }, []);

  const onDoubleClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      const target = event.target as Element | null;
      if (target?.closest('[data-graph-interactive="true"]')) return;
      const stageEl = stageRef.current;
      if (!stageEl) return;
      const rect = stageEl.getBoundingClientRect();
      const mx = event.clientX - rect.left;
      const my = event.clientY - rect.top;
      hasUserAdjustedRef.current = true;
      setCamera(prev =>
        zoomCameraAt(prev, 1.35, mx, my, boundsRef.current.minScale, boundsRef.current.maxScale),
      );
    },
    [stageRef],
  );

  const shouldSuppressClick = useCallback(() => suppressClickRef.current, []);

  const zoomPercent = Math.round((camera.scale / Math.max(fitScale, 1e-4)) * 100);
  const canZoomOut = camera.scale > scaleBounds.minScale + 1e-4;
  const canZoomIn = camera.scale < scaleBounds.maxScale - 1e-4;
  const gridStep = gridStepForScale(camera.scale);

  return {
    camera,
    zoomPercent,
    canZoomIn,
    canZoomOut,
    isDragging,
    shouldSuppressClick,
    gridStyle: {
      backgroundSize: `${gridStep}px ${gridStep}px`,
      backgroundPosition: `${camera.tx}px ${camera.ty}px`,
    },
    zoomIn,
    zoomOut,
    resetFit,
    pointerHandlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp: onPointerEnd,
      onPointerCancel: onPointerEnd,
      onDoubleClick,
    },
  };
}

function shortVnd(raw: string): string {
  const n = Number(raw);
  if (!Number.isFinite(n)) return `${raw} ₫`;
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return `${m % 1 === 0 ? m.toFixed(0) : m.toFixed(1).replace('.', ',')} Tr ₫`;
  }
  if (n >= 1_000) return `${Math.round(n / 1_000)}k ₫`;
  return `${n} ₫`;
}

function shortAcc(node: FlowGraphNode): string {
  if (node.accountNumber) {
    const digits = node.accountNumber.replace(/\s+/g, '');
    if (digits.length === 12)
      return `${digits.slice(0, 4)} ${digits.slice(4, 8)} ${digits.slice(8)}`;
    return node.accountNumber;
  }
  return `${node.accountId.slice(0, 8)}…`;
}

function initialsOf(name: string | null): string {
  if (!name) return 'TK';
  const parts = name.trim().split(/\s+/);
  const last = parts[parts.length - 1] ?? '';
  const first = parts[0] ?? '';
  return `${first.charAt(0)}${last.charAt(0)}`.toUpperCase() || 'TK';
}

function pairKeyOf(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

/**
 * Computes a point flush on (pad=0) or 1px outside (pad=1) a node card perimeter along the ray
 * from the node center toward `(toX, toY)`.
 */
function borderPoint(
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
  pad = 1,
): [number, number] {
  const dx = toX - fromX;
  const dy = toY - fromY;
  if (dx === 0 && dy === 0) return [fromX, fromY];
  const hw = NODE_W / 2 + pad;
  const hh = NODE_H / 2 + pad;
  const scaleX = dx !== 0 ? hw / Math.abs(dx) : Infinity;
  const scaleY = dy !== 0 ? hh / Math.abs(dy) : Infinity;
  const t = Math.min(scaleX, scaleY, 0.49);
  return [fromX + dx * t, fromY + dy * t];
}

function computeLayout(
  pattern: GraphPattern,
  nodes: readonly FlowGraphNode[],
  edges: readonly FlowGraphEdge[],
): ComputedLayout {
  if (nodes.length === 0) {
    return { placed: [], width: BASE_VIEW_W, height: 280, centerX: BASE_VIEW_W / 2, centerY: 140 };
  }

  if (pattern === 'LAYERING_CYCLE') {
    const rx = nodes.length <= 3 ? 218 : nodes.length <= 5 ? 240 : Math.round(nodes.length * 46);
    const ry = nodes.length <= 3 ? 124 : nodes.length <= 5 ? 140 : Math.round(nodes.length * 30);
    const width = Math.max(BASE_VIEW_W, rx * 2 + NODE_W + 130);
    const height = Math.max(390, ry * 2 + NODE_H + 116);
    const cx = width / 2;
    const cy = height / 2 + 4;
    const placed = nodes.map((node, i) => {
      const angle = -Math.PI / 2 + (i / nodes.length) * Math.PI * 2;
      return {
        node,
        x: cx + Math.cos(angle) * rx,
        y: cy + Math.sin(angle) * ry,
      };
    });
    return { placed, width, height, centerX: cx, centerY: cy };
  }

  const sources = nodes.filter(n => n.role === 'SOURCE');
  const mids = nodes.filter(n => n.role === 'INTERMEDIARY' || n.role === 'CYCLE_MEMBER');
  const dests = nodes.filter(n => n.role === 'DESTINATION');
  const midIdSet = new Set(mids.map(n => n.accountId));
  const hasMidCrossEdges = edges.some(
    e =>
      e.fromAccountId !== e.toAccountId &&
      midIdSet.has(e.fromAccountId) &&
      midIdSet.has(e.toAccountId),
  );

  if (pattern === 'PASS_THROUGH' && nodes.length <= 4 && !hasMidCrossEdges) {
    const height = 270;
    const xs =
      nodes.length === 2 ? [195, 545] : nodes.length === 3 ? [125, 370, 615] : [105, 282, 458, 635];
    const placed = nodes.map((node, i) => ({
      node,
      x: xs[i] ?? 370,
      y: height / 2 + 8,
    }));
    return {
      placed,
      width: BASE_VIEW_W,
      height,
      centerX: BASE_VIEW_W / 2,
      centerY: height / 2 + 8,
    };
  }

  // Build ordered columns: Source -> (1..3 Intermediary tiers when cross-linked) -> Destination.
  const columns: FlowGraphNode[][] = [];
  if (sources.length > 0) columns.push(sources);

  if (mids.length > 0) {
    if (!hasMidCrossEdges) {
      columns.push(mids);
    } else {
      const sourceIds = new Set(sources.map(n => n.accountId));
      const destIds = new Set(dests.map(n => n.accountId));
      const firstInStep = new Map<string, number>();
      const fromSource = new Set<string>();
      const toDest = new Set<string>();
      const midOutCount = new Map<string, number>();
      const midInCount = new Map<string, number>();

      for (const s of sources) firstInStep.set(s.accountId, 0);
      for (const e of edges) {
        const prev = firstInStep.get(e.toAccountId);
        if (prev === undefined || e.stepIndex < prev) {
          firstInStep.set(e.toAccountId, e.stepIndex);
        }
        if (sourceIds.has(e.fromAccountId) && midIdSet.has(e.toAccountId)) {
          fromSource.add(e.toAccountId);
        }
        if (midIdSet.has(e.fromAccountId) && destIds.has(e.toAccountId)) {
          toDest.add(e.fromAccountId);
        }
        if (
          e.fromAccountId !== e.toAccountId &&
          midIdSet.has(e.fromAccountId) &&
          midIdSet.has(e.toAccountId)
        ) {
          midOutCount.set(e.fromAccountId, (midOutCount.get(e.fromAccountId) ?? 0) + 1);
          midInCount.set(e.toAccountId, (midInCount.get(e.toAccountId) ?? 0) + 1);
        }
      }

      // Compute acyclic tier depth (1..3) using chronological forward mid->mid edges.
      const tierOf = new Map<string, number>();
      for (const m of mids) {
        const directFromSrc = fromSource.has(m.accountId);
        const onlyReceivesFromMids = !directFromSrc && (midInCount.get(m.accountId) ?? 0) > 0;
        tierOf.set(m.accountId, onlyReceivesFromMids ? 2 : 1);
      }

      const forwardMidEdges = edges.filter(e => {
        if (e.fromAccountId === e.toAccountId) return false;
        if (!midIdSet.has(e.fromAccountId) || !midIdSet.has(e.toAccountId)) return false;
        const stepU = firstInStep.get(e.fromAccountId) ?? Number.MAX_SAFE_INTEGER;
        const stepV = firstInStep.get(e.toAccountId) ?? Number.MAX_SAFE_INTEGER;
        if (stepU !== stepV) return stepU < stepV;
        return fromSource.has(e.fromAccountId) && !fromSource.has(e.toAccountId);
      });

      const maxMidTiers = mids.length >= 6 ? 3 : 2;
      for (let pass = 0; pass < mids.length; pass++) {
        let changed = false;
        for (const e of forwardMidEdges) {
          const uTier = tierOf.get(e.fromAccountId) ?? 1;
          const vTier = tierOf.get(e.toAccountId) ?? 1;
          const nextTier = Math.min(maxMidTiers, uTier + 1);
          if (nextTier > vTier) {
            tierOf.set(e.toAccountId, nextTier);
            changed = true;
          }
        }
        if (!changed) break;
      }

      // Keep nodes that only forward to destination (and receive from mids) near the right tier.
      for (const m of mids) {
        const id = m.accountId;
        if (
          toDest.has(id) &&
          !fromSource.has(id) &&
          (midOutCount.get(id) ?? 0) === 0 &&
          (midInCount.get(id) ?? 0) > 0
        ) {
          tierOf.set(id, maxMidTiers);
        }
      }

      const byTier = new Map<number, FlowGraphNode[]>();
      for (const m of mids) {
        const t = tierOf.get(m.accountId) ?? 1;
        const bucket = byTier.get(t) ?? [];
        bucket.push(m);
        byTier.set(t, bucket);
      }

      const tierKeys = [...byTier.keys()].sort((a, b) => a - b);
      for (const key of tierKeys) {
        const bucket = byTier.get(key) ?? [];
        bucket.sort((a, b) => {
          const sa = firstInStep.get(a.accountId) ?? Number.MAX_SAFE_INTEGER;
          const sb = firstInStep.get(b.accountId) ?? Number.MAX_SAFE_INTEGER;
          if (sa !== sb) return sa - sb;
          return a.accountId.localeCompare(b.accountId);
        });
        if (bucket.length > 0) columns.push(bucket);
      }
    }
  }

  if (dests.length > 0) columns.push(dests);

  const numCols = Math.max(columns.length, 1);
  const maxCol = Math.max(...columns.map(c => c.length), 1);
  const colStep = hasMidCrossEdges ? 290 : 252;
  const padX = 122;
  const width =
    numCols <= 3 && !hasMidCrossEdges
      ? BASE_VIEW_W
      : Math.max(BASE_VIEW_W, padX * 2 + (numCols - 1) * colStep);
  const rowGap = hasMidCrossEdges ? 96 : 86;
  const padY = hasMidCrossEdges ? 84 : 58;
  const height = Math.max(330, (maxCol - 1) * rowGap + NODE_H + padY * 2);

  // Compute column X positions evenly spaced inside [padX, width - padX].
  const colXs: number[] =
    numCols === 1
      ? [width / 2]
      : Array.from({ length: numCols }, (_, i) => {
          const span = width - padX * 2;
          return padX + (i / (numCols - 1)) * span;
        });

  // Sort subsequent columns by neighbor barycenter to reduce edge crossings.
  const yByNode = new Map<string, number>();
  const placed: PositionedNode[] = [];

  for (let colIdx = 0; colIdx < columns.length; colIdx++) {
    const col = [...(columns[colIdx] ?? [])];
    if (colIdx > 0 && hasMidCrossEdges && col.length > 1) {
      col.sort((a, b) => {
        const scoreOf = (id: string) => {
          const ys: number[] = [];
          for (const e of edges) {
            if (e.toAccountId === id) {
              const py = yByNode.get(e.fromAccountId);
              if (py !== undefined) ys.push(py);
            }
          }
          if (ys.length === 0) return height / 2;
          return ys.reduce((sum, v) => sum + v, 0) / ys.length;
        };
        return scoreOf(a.accountId) - scoreOf(b.accountId);
      });
    }

    const totalH = (col.length - 1) * rowGap;
    const startY = height / 2 - totalH / 2;
    const x = colXs[colIdx] ?? width / 2;
    for (let rowIdx = 0; rowIdx < col.length; rowIdx++) {
      const node = col[rowIdx];
      if (!node) continue;
      const y = startY + rowIdx * rowGap;
      yByNode.set(node.accountId, y);
      placed.push({ node, x, y });
    }
  }

  return { placed, width, height, centerX: width / 2, centerY: height / 2 };
}

function buildEdgesGeometry(
  pattern: GraphPattern,
  layout: ComputedLayout,
  byId: ReadonlyMap<string, PositionedNode>,
  edges: readonly FlowGraphEdge[],
): EdgeGeometry[] {
  // Group edges by undirected node pair to offset parallel or bidirectional arrows cleanly.
  const pairGroups = new Map<string, string[]>();
  const directedSet = new Set<string>();
  for (const edge of edges) {
    const key = pairKeyOf(edge.fromAccountId, edge.toAccountId);
    const list = pairGroups.get(key) ?? [];
    list.push(edge.transferId);
    pairGroups.set(key, list);
    directedSet.add(`${edge.fromAccountId}->${edge.toAccountId}`);
  }

  // Spread attachment ports along left/right card borders for left-to-right edges so hubs fan out cleanly.
  const rightOutMap = new Map<string, { transferId: string; otherY: number }[]>();
  const leftInMap = new Map<string, { transferId: string; otherY: number }[]>();
  if (pattern !== 'LAYERING_CYCLE') {
    for (const edge of edges) {
      const src = byId.get(edge.fromAccountId);
      const dst = byId.get(edge.toAccountId);
      if (!src || !dst) continue;
      if (src.x < dst.x - 1) {
        const outList = rightOutMap.get(edge.fromAccountId) ?? [];
        outList.push({ transferId: edge.transferId, otherY: dst.y });
        rightOutMap.set(edge.fromAccountId, outList);

        const inList = leftInMap.get(edge.toAccountId) ?? [];
        inList.push({ transferId: edge.transferId, otherY: src.y });
        leftInMap.set(edge.toAccountId, inList);
      }
    }
  }

  const portYOffset = (
    map: ReadonlyMap<string, { transferId: string; otherY: number }[]>,
    accountId: string,
    transferId: string,
  ): number => {
    const list = map.get(accountId);
    if (!list || list.length <= 1) return 0;
    const sorted = [...list].sort((a, b) =>
      a.otherY !== b.otherY ? a.otherY - b.otherY : a.transferId.localeCompare(b.transferId),
    );
    const idx = sorted.findIndex(item => item.transferId === transferId);
    if (idx < 0) return 0;
    const maxSpread = Math.min(18, (sorted.length - 1) * 4);
    const norm = sorted.length === 1 ? 0 : (idx / (sorted.length - 1)) * 2 - 1;
    return norm * maxSpread;
  };

  const result: EdgeGeometry[] = [];

  for (const edge of edges) {
    const src = byId.get(edge.fromAccountId);
    const dst = byId.get(edge.toAccountId);
    if (!src || !dst) continue;

    const pKey = pairKeyOf(edge.fromAccountId, edge.toAccountId);
    const group = pairGroups.get(pKey) ?? [edge.transferId];
    const pairTotal = group.length;
    const pairIdx = Math.max(0, group.indexOf(edge.transferId));
    const centeredSlot = pairIdx - (pairTotal - 1) / 2;
    const hasReverse = directedSet.has(`${edge.toAccountId}->${edge.fromAccountId}`);

    let pathD: string;
    let labelX: number;
    let labelY: number;
    let minX: number;
    let maxX: number;
    let minY: number;
    let maxY: number;

    if (pattern === 'LAYERING_CYCLE') {
      const midX = (src.x + dst.x) / 2;
      const midY = (src.y + dst.y) / 2;
      const dx = dst.x - src.x;
      const dy = dst.y - src.y;
      const edgeLen = Math.hypot(dx, dy) || 1;

      // Normal vector perpendicular to src->dst; opposite directions naturally bow opposite ways.
      let nx: number;
      let ny: number;
      let bend: number;
      if (pairTotal > 1) {
        nx = -dy / edgeLen;
        ny = dx / edgeLen;
        const sameDirPeers = group.filter(tid => {
          const other = edges.find(e => e.transferId === tid);
          return other && other.fromAccountId === edge.fromAccountId;
        });
        const dirSlot = Math.max(0, sameDirPeers.indexOf(edge.transferId));
        bend = hasReverse ? 28 + dirSlot * 28 : centeredSlot * 34;
      } else {
        const vx = midX - layout.centerX;
        const vy = midY - layout.centerY;
        const vlen = Math.hypot(vx, vy) || 1;
        nx = vx / vlen;
        ny = vy / vlen;
        bend = 34;
      }

      const cx = midX + nx * bend;
      const cy = midY + ny * bend;
      const [sx, sy] = borderPoint(src.x, src.y, cx, cy, 0);
      const [tx, ty] = borderPoint(dst.x, dst.y, cx, cy, 1);
      pathD = `M ${sx} ${sy} Q ${cx} ${cy} ${tx} ${ty}`;
      labelX = (sx + 2 * cx + tx) / 4;
      labelY = (sy + 2 * cy + ty) / 4;
      minX = Math.min(sx, cx, tx, labelX - 46);
      maxX = Math.max(sx, cx, tx, labelX + 46);
      minY = Math.min(sy, cy, ty, labelY - 16);
      maxY = Math.max(sy, cy, ty, labelY + 16);
    } else if (src.x < dst.x - 1) {
      // Left-to-right edge: flush right border of source -> flush left border of destination.
      const sx = src.x + NODE_W / 2;
      const sy = src.y + portYOffset(rightOutMap, edge.fromAccountId, edge.transferId);
      const tx = dst.x - NODE_W / 2 - 1;
      const ty = dst.y + portYOffset(leftInMap, edge.toAccountId, edge.transferId);
      const spanX = tx - sx;

      // Check whether an intervening node sits directly along a multi-column skip path.
      let archBias = 0;
      if (spanX > 220) {
        const blocking = layout.placed.some(p => {
          if (p.node.accountId === edge.fromAccountId || p.node.accountId === edge.toAccountId) {
            return false;
          }
          if (p.x <= sx + 10 || p.x >= tx - 10) return false;
          const t = (p.x - sx) / (tx - sx);
          const lineY = sy + (ty - sy) * t;
          return Math.abs(p.y - lineY) < NODE_H * 0.72;
        });
        if (blocking) {
          archBias = (sy + ty) / 2 <= layout.centerY ? -58 : 58;
        }
      }

      const parallelShift = pairTotal > 1 ? centeredSlot * 28 : 0;
      const totalShift = archBias + parallelShift;

      if (
        pattern === 'PASS_THROUGH' &&
        Math.abs(sy - ty) < 1 &&
        totalShift === 0 &&
        pairTotal === 1
      ) {
        pathD = `M ${sx} ${sy} L ${tx} ${ty}`;
        labelX = (sx + tx) / 2;
        labelY = sy - 20;
        minX = Math.min(sx, tx, labelX - 46);
        maxX = Math.max(sx, tx, labelX + 46);
        minY = Math.min(sy, labelY - 16);
        maxY = Math.max(sy, labelY + 16);
      } else {
        const cpDx = Math.max(42, Math.min(spanX * 0.46, 132));
        const c1x = sx + cpDx;
        const c1y = sy + totalShift;
        const c2x = tx - cpDx;
        const c2y = ty + totalShift;
        pathD = `M ${sx} ${sy} C ${c1x} ${c1y} ${c2x} ${c2y} ${tx} ${ty}`;
        labelX = (sx + 3 * c1x + 3 * c2x + tx) / 8;
        labelY = (sy + 3 * c1y + 3 * c2y + ty) / 8;
        minX = Math.min(sx, c1x, c2x, tx, labelX - 46);
        maxX = Math.max(sx, c1x, c2x, tx, labelX + 46);
        minY = Math.min(sy, c1y, c2y, ty, labelY - 16);
        maxY = Math.max(sy, c1y, c2y, ty, labelY + 16);
      }
    } else if (Math.abs(src.x - dst.x) <= 1) {
      // Same-column cross-edge (between two intermediaries in the same tier).
      const dy = dst.y - src.y;
      const goingDown = dy >= 0;
      const isAdjacent = Math.abs(dy) <= 112;

      if (isAdjacent) {
        const xOffset = hasReverse ? (goingDown ? -22 : 22) : centeredSlot * 28;
        const bowX = hasReverse ? (goingDown ? -32 : 32) : centeredSlot * 34;
        const sx = src.x + xOffset;
        const sy = goingDown ? src.y + NODE_H / 2 : src.y - NODE_H / 2;
        const tx = dst.x + xOffset;
        const ty = goingDown ? dst.y - NODE_H / 2 - 1 : dst.y + NODE_H / 2 + 1;
        const cx = (sx + tx) / 2 + bowX;
        const cy = (sy + ty) / 2;
        pathD = `M ${sx} ${sy} Q ${cx} ${cy} ${tx} ${ty}`;
        labelX = (sx + 2 * cx + tx) / 4;
        labelY = (sy + 2 * cy + ty) / 4;
        minX = Math.min(sx, cx, tx, labelX - 46);
        maxX = Math.max(sx, cx, tx, labelX + 46);
        minY = Math.min(sy, cy, ty, labelY - 16);
        maxY = Math.max(sy, cy, ty, labelY + 16);
      } else {
        // Skips 1+ cards in the same column: arch around the right (down) or left (up) edge.
        const side = goingDown ? 1 : -1;
        const sx = src.x + side * (NODE_W / 2);
        const sy = src.y + (goingDown ? 10 : -10);
        const tx = dst.x + side * (NODE_W / 2 + 1);
        const ty = dst.y + (goingDown ? -10 : 10);
        const bulge = 52 + Math.min(54, Math.abs(dy) * 0.14) + pairIdx * 22;
        const c1x = sx + side * bulge;
        const c2x = tx + side * bulge;
        pathD = `M ${sx} ${sy} C ${c1x} ${sy} ${c2x} ${ty} ${tx} ${ty}`;
        labelX = (sx + 3 * c1x + 3 * c2x + tx) / 8;
        labelY = (sy + 3 * sy + 3 * ty + ty) / 8;
        minX = Math.min(sx, c1x, c2x, tx, labelX - 46);
        maxX = Math.max(sx, c1x, c2x, tx, labelX + 46);
        minY = Math.min(sy, ty, labelY - 16);
        maxY = Math.max(sy, ty, labelY + 16);
      }
    } else {
      // Backward / feedback loop edge (src.x > dst.x): arch cleanly over the top or under the bottom.
      const archAbove = (src.y + dst.y) / 2 <= layout.centerY;
      const dir = archAbove ? -1 : 1;
      const spanMinX = Math.min(src.x, dst.x) - NODE_W / 2;
      const spanMaxX = Math.max(src.x, dst.x) + NODE_W / 2;

      let extremeY = archAbove ? Math.min(src.y, dst.y) : Math.max(src.y, dst.y);
      for (const p of layout.placed) {
        if (p.x >= spanMinX && p.x <= spanMaxX) {
          extremeY = archAbove ? Math.min(extremeY, p.y) : Math.max(extremeY, p.y);
        }
      }

      const portShiftX = centeredSlot * 24;
      const sx = src.x + portShiftX;
      const sy = src.y + dir * (NODE_H / 2);
      const tx = dst.x + portShiftX;
      const ty = dst.y + dir * (NODE_H / 2 + 1);
      const ctrlY = extremeY + dir * (NODE_H / 2 + 52 + pairIdx * 24);
      pathD = `M ${sx} ${sy} C ${sx} ${ctrlY} ${tx} ${ctrlY} ${tx} ${ty}`;
      labelX = (sx + tx) / 2;
      labelY = (sy + 6 * ctrlY + ty) / 8;
      minX = Math.min(sx, tx, labelX - 46);
      maxX = Math.max(sx, tx, labelX + 46);
      minY = Math.min(sy, ctrlY, ty, labelY - 16);
      maxY = Math.max(sy, ctrlY, ty, labelY + 16);
    }

    result.push({ edge, pathD, labelX, labelY, minX, maxX, minY, maxY });
  }

  return result;
}

function formatDwellSummary(edges: readonly FlowGraphEdge[]): string | null {
  if (edges.length < 2) return null;
  const first = edges[0];
  const last = edges[edges.length - 1];
  if (!first || !last) return null;
  const diffMin = Math.max(
    0,
    Math.round((Date.parse(last.occurredAt) - Date.parse(first.occurredAt)) / 60_000),
  );
  const firstAmt = Number(first.amount);
  const lastAmt = Number(last.amount);
  const pct =
    firstAmt > 0 && Number.isFinite(firstAmt) && Number.isFinite(lastAmt)
      ? Math.round((lastAmt / firstAmt) * 100)
      : null;
  const timeText =
    diffMin < 60
      ? `${diffMin} phút`
      : `${Math.floor(diffMin / 60)} giờ ${diffMin % 60 ? `${diffMin % 60} phút` : ''}`.trim();
  return pct !== null ? `Chuỗi ${timeText} · giữ lại ${pct}% giá trị` : `Chuỗi ${timeText}`;
}

/**
 * Interactive SVG directed-flow visualizer for Neo4j graph alerts.
 * Supports complex multi-tier & cross-linked subgraphs and an expandable zoom/pan modal.
 */
export function FlowGraphCanvas({
  pattern,
  nodes,
  edges,
}: {
  pattern: GraphPattern;
  nodes: readonly FlowGraphNode[];
  edges: readonly FlowGraphEdge[];
}) {
  const rawId = useId();
  const idBase = rawId.replace(/[^a-zA-Z0-9_-]/g, '');

  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);
  const [isExpanded, setIsExpanded] = useState(false);

  const { layout, byId, edgeGeometries, viewBox } = useMemo(() => {
    const computed = computeLayout(pattern, nodes, edges);
    const map = new Map<string, PositionedNode>(computed.placed.map(p => [p.node.accountId, p]));
    const geoms = buildEdgesGeometry(pattern, computed, map, edges);

    let minX = 0;
    let minY = 0;
    let maxX = computed.width;
    let maxY = computed.height;

    for (const p of computed.placed) {
      minX = Math.min(minX, p.x - NODE_W / 2 - 24);
      maxX = Math.max(maxX, p.x + NODE_W / 2 + 24);
      minY = Math.min(minY, p.y - NODE_H / 2 - 24);
      maxY = Math.max(maxY, p.y + NODE_H / 2 + 24);
    }
    for (const g of geoms) {
      minX = Math.min(minX, g.minX - 18);
      maxX = Math.max(maxX, g.maxX + 18);
      minY = Math.min(minY, g.minY - 18);
      maxY = Math.max(maxY, g.maxY + 18);
    }

    return {
      layout: computed,
      byId: map,
      edgeGeometries: geoms,
      viewBox: {
        x: Math.floor(minX),
        y: Math.floor(minY),
        w: Math.ceil(maxX - minX),
        h: Math.ceil(maxY - minY),
      },
    };
  }, [pattern, nodes, edges]);

  const inlineStageRef = useRef<HTMLDivElement | null>(null);
  const modalStageRef = useRef<HTMLDivElement | null>(null);
  const inlineCam = useDrawioCamera(inlineStageRef, viewBox, true);
  const modalCam = useDrawioCamera(modalStageRef, viewBox, isExpanded);

  const selectedNode = selectedNodeId ? (byId.get(selectedNodeId)?.node ?? null) : null;
  const selectedEdge = selectedEdgeId
    ? (edges.find(e => e.transferId === selectedEdgeId) ?? null)
    : null;
  const dwellBadge = formatDwellSummary(edges);

  const openModal = useCallback(() => {
    setIsExpanded(true);
  }, []);

  const closeModal = useCallback(() => {
    setIsExpanded(false);
  }, []);

  useEffect(() => {
    if (!isExpanded) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        closeModal();
      }
    };
    window.addEventListener('keydown', onKeyDown);

    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [isExpanded, closeModal]);

  const renderGraphSvg = (scope: 'inline' | 'modal') => {
    const cam = scope === 'modal' ? modalCam : inlineCam;
    const prefix = `${idBase}-${scope}`;
    const showAllLabels = edges.length <= 10 || cam.camera.scale >= 1.1;

    return (
      <svg
        className="graph-viz-svg"
        role="img"
        aria-label={`Đồ thị dòng tiền mẫu ${pattern} gồm ${nodes.length} tài khoản và ${edges.length} giao dịch`}
        onClick={event => {
          if (cam.shouldSuppressClick()) return;
          if (event.target === event.currentTarget) {
            setSelectedNodeId(null);
            setSelectedEdgeId(null);
          }
        }}
      >
        <defs>
          <filter id={`${prefix}-node-shadow`} x="-15%" y="-15%" width="130%" height="145%">
            <feDropShadow dx="0" dy="3" stdDeviation="5" floodColor="#0f172a" floodOpacity="0.07" />
          </filter>
          <filter id={`${prefix}-pill-shadow`} x="-20%" y="-20%" width="140%" height="160%">
            <feDropShadow dx="0" dy="1" stdDeviation="2" floodColor="#0f172a" floodOpacity="0.08" />
          </filter>
          <marker
            id={`${prefix}-arrow-slate`}
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerWidth="6.5"
            markerHeight="6.5"
            orient="auto-start-reverse"
          >
            <path d="M 0.8 1.5 L 9 5 L 0.8 8.5 z" fill="#64748b" />
          </marker>
          <marker
            id={`${prefix}-arrow-flagged`}
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerWidth="6.5"
            markerHeight="6.5"
            orient="auto-start-reverse"
          >
            <path d="M 0.8 1.5 L 9 5 L 0.8 8.5 z" fill="#be123c" />
          </marker>
          <marker
            id={`${prefix}-arrow-selected`}
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerWidth="7"
            markerHeight="7"
            orient="auto-start-reverse"
          >
            <path d="M 0.8 1.5 L 9 5 L 0.8 8.5 z" fill="#0e7490" />
          </marker>
          <marker
            id={`${prefix}-arrow-connected`}
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerWidth="6.5"
            markerHeight="6.5"
            orient="auto-start-reverse"
          >
            <path d="M 0.8 1.5 L 9 5 L 0.8 8.5 z" fill="#222c3f" />
          </marker>
        </defs>

        <g transform={`translate(${cam.camera.tx}, ${cam.camera.ty}) scale(${cam.camera.scale})`}>
          {/* Directed edges */}
          {edgeGeometries.map(({ edge, pathD, labelX, labelY }) => {
            const isSelected = selectedEdgeId === edge.transferId;
            const isHovered = hoveredEdgeId === edge.transferId;
            const isConnected =
              selectedNodeId !== null &&
              (edge.fromAccountId === selectedNodeId || edge.toAccountId === selectedNodeId);
            const dimmed =
              (selectedNodeId !== null && !isConnected) || (selectedEdgeId !== null && !isSelected);

            const stroke = isSelected
              ? '#0e7490'
              : edge.hasFraudFlag
                ? '#be123c'
                : isConnected || isHovered
                  ? '#222c3f'
                  : '#64748b';
            const markerId = isSelected
              ? `url(#${prefix}-arrow-selected)`
              : edge.hasFraudFlag
                ? `url(#${prefix}-arrow-flagged)`
                : isConnected || isHovered
                  ? `url(#${prefix}-arrow-connected)`
                  : `url(#${prefix}-arrow-slate)`;

            const showLabel = showAllLabels || isSelected || isConnected || isHovered;
            const amountText = shortVnd(edge.amount);
            const pillW = Math.max(76, amountText.length * 6.3 + 30);

            return (
              <g
                key={edge.transferId}
                data-graph-interactive="true"
                style={{
                  opacity: dimmed ? 0.2 : 1,
                  cursor: 'pointer',
                  transition: 'opacity 0.15s',
                }}
                onMouseEnter={() => setHoveredEdgeId(edge.transferId)}
                onMouseLeave={() =>
                  setHoveredEdgeId(prev => (prev === edge.transferId ? null : prev))
                }
                onClick={event => {
                  event.stopPropagation();
                  if (cam.shouldSuppressClick()) return;
                  setSelectedNodeId(null);
                  setSelectedEdgeId(prev => (prev === edge.transferId ? null : edge.transferId));
                }}
              >
                <path d={pathD} fill="none" stroke="transparent" strokeWidth="16" />
                <path
                  d={pathD}
                  fill="none"
                  stroke={stroke}
                  strokeWidth={isSelected || isConnected || isHovered ? 2.4 : 1.75}
                  markerEnd={markerId}
                />
                {showLabel && (
                  <g
                    transform={`translate(${labelX}, ${labelY})`}
                    filter={`url(#${prefix}-pill-shadow)`}
                  >
                    <rect
                      x={-pillW / 2}
                      y="-12"
                      width={pillW}
                      height="24"
                      rx="12"
                      fill={isSelected ? '#222c3f' : '#ffffff'}
                      stroke={isSelected ? '#222c3f' : edge.hasFraudFlag ? '#fda4af' : '#e2e8f0'}
                      strokeWidth="1"
                    />
                    <circle
                      cx={-pillW / 2 + 12}
                      cy="0"
                      r="7.5"
                      fill={isSelected ? '#1fbde6' : edge.hasFraudFlag ? '#be123c' : '#222c3f'}
                    />
                    <text
                      x={-pillW / 2 + 12}
                      y="3"
                      textAnchor="middle"
                      fontSize="8.5"
                      fontWeight="700"
                      fill={isSelected ? '#04202a' : '#ffffff'}
                    >
                      {edge.stepIndex}
                    </text>
                    <text
                      x={7}
                      y="3.5"
                      textAnchor="middle"
                      fontSize="10"
                      fontWeight="700"
                      fill={isSelected ? '#f8fafc' : edge.hasFraudFlag ? '#9f1239' : '#1e293b'}
                    >
                      {amountText}
                    </text>
                  </g>
                )}
              </g>
            );
          })}

          {/* Elevated crisp white account nodes */}
          {layout.placed.map(({ node, x, y }) => {
            const meta = ROLE_META[node.role];
            const isSelected = selectedNodeId === node.accountId;
            const isEndpointOfSelectedEdge =
              selectedEdge !== null &&
              (selectedEdge.fromAccountId === node.accountId ||
                selectedEdge.toAccountId === node.accountId);
            const dimmed =
              (selectedEdge !== null && !isEndpointOfSelectedEdge) ||
              (selectedNodeId !== null &&
                !isSelected &&
                !edges.some(
                  e =>
                    (e.fromAccountId === selectedNodeId && e.toAccountId === node.accountId) ||
                    (e.toAccountId === selectedNodeId && e.fromAccountId === node.accountId),
                ));

            const displayName = node.ownerName ?? 'Chủ tài khoản';
            const clippedName =
              displayName.length > 16 ? `${displayName.slice(0, 15)}…` : displayName;

            return (
              <g
                key={node.accountId}
                data-graph-interactive="true"
                transform={`translate(${x - NODE_W / 2}, ${y - NODE_H / 2})`}
                style={{
                  opacity: dimmed ? 0.3 : 1,
                  cursor: 'pointer',
                  transition: 'opacity 0.15s',
                }}
                data-testid={scope === 'inline' ? 'graph-viz-node' : 'graph-viz-modal-node'}
                onClick={event => {
                  event.stopPropagation();
                  if (cam.shouldSuppressClick()) return;
                  setSelectedEdgeId(null);
                  setSelectedNodeId(prev => (prev === node.accountId ? null : node.accountId));
                }}
              >
                <rect
                  width={NODE_W}
                  height={NODE_H}
                  rx="12"
                  fill="#ffffff"
                  stroke={isSelected ? '#0e7490' : '#dbe3ec'}
                  strokeWidth={isSelected ? 2 : 1}
                  filter={`url(#${prefix}-node-shadow)`}
                />
                {/* Crisp left role stripe */}
                <rect x="0.5" y="10" width="3.5" height={NODE_H - 20} rx="2" fill={meta.accent} />

                {/* Subtle avatar monogram circle */}
                <circle cx="26" cy={NODE_H / 2} r="15" fill={meta.softBg} />
                <text
                  x="26"
                  y={NODE_H / 2 + 3.5}
                  textAnchor="middle"
                  fontSize="10"
                  fontWeight="700"
                  fill={meta.softInk}
                >
                  {initialsOf(node.ownerName)}
                </text>

                {/* Role label + optional calm flag pill */}
                <text
                  x="48"
                  y="19"
                  fontSize="8.5"
                  fontWeight="700"
                  letterSpacing="0.04em"
                  fill={meta.softInk}
                >
                  {meta.label.toUpperCase()}
                </text>
                {node.hasOpenFlag && (
                  <g transform={`translate(${NODE_W - 48}, 8)`}>
                    <rect width="40" height="15" rx="7.5" fill="#ffe4e6" />
                    <text
                      x="20"
                      y="10.5"
                      textAnchor="middle"
                      fontSize="8"
                      fontWeight="700"
                      fill="#9f1239"
                    >
                      Cờ luật
                    </text>
                  </g>
                )}

                {/* Owner name & 12-digit account number */}
                <text x="48" y="37" fontSize="11.5" fontWeight="700" fill="#0f172a">
                  {clippedName}
                </text>
                <text
                  x="48"
                  y="52"
                  fontSize="9.5"
                  fontFamily="ui-monospace, 'Cascadia Mono', Consolas, monospace"
                  fill="#64748b"
                >
                  {shortAcc(node)}
                </text>
              </g>
            );
          })}
        </g>
      </svg>
    );
  };

  const renderInspector = (testId?: string) => (
    <>
      {selectedNode && (
        <div className="graph-viz-inspector" data-testid={testId}>
          <div>
            <b>{selectedNode.ownerName ?? 'Tài khoản'}</b>{' '}
            <span className="mono">{shortAcc(selectedNode)}</span> ·{' '}
            <Tag
              tone={
                selectedNode.role === 'SOURCE'
                  ? 'info'
                  : selectedNode.role === 'INTERMEDIARY'
                    ? 'warn'
                    : 'bad'
              }
            >
              {ROLE_META[selectedNode.role].label}
            </Tag>
            {selectedNode.hasOpenFlag && (
              <>
                {' '}
                <Tag tone="bad">Đang có cờ luật mở</Tag>
              </>
            )}
          </div>
          <span className="muted">
            Vào: {selectedNode.inDegree} · Ra: {selectedNode.outDegree}
          </span>
        </div>
      )}

      {selectedEdge && (
        <div className="graph-viz-inspector" data-testid={testId}>
          <div>
            <b>Bước #{selectedEdge.stepIndex}:</b> {formatVnd(selectedEdge.amount)} ·{' '}
            <span className="muted">{formatDateTime(selectedEdge.occurredAt)}</span> ·{' '}
            <span className="mono">{selectedEdge.transferId.slice(0, 8)}…</span>
          </div>
          {selectedEdge.hasFraudFlag ? (
            <Link
              to={`/operator/fraud-flags/${selectedEdge.transferId}`}
              className="chip"
              aria-pressed="true"
              onClick={closeModal}
            >
              Xem cờ luật ({selectedEdge.fraudScore}đ) →
            </Link>
          ) : (
            <span className="muted">Chưa bật cờ luật riêng</span>
          )}
        </div>
      )}
    </>
  );

  return (
    <div className="graph-viz" data-testid="flow-graph-canvas">
      <div className="graph-viz-head">
        <span className="eyebrow">
          Sơ đồ dòng tiền ({nodes.length} tài khoản · {edges.length} giao dịch)
        </span>
        <div className="graph-viz-head-actions">
          {dwellBadge && <span className="graph-viz-pill">{dwellBadge}</span>}
          <div className="graph-modal-toolbar" role="toolbar" aria-label="Thu phóng sơ đồ">
            <button
              type="button"
              className="chip graph-modal-tool-btn"
              aria-label="Thu nhỏ sơ đồ"
              disabled={!inlineCam.canZoomOut}
              onClick={inlineCam.zoomOut}
            >
              −
            </button>
            <button
              type="button"
              className="chip graph-modal-zoom-readout"
              title="Đặt lại vừa khung"
              onClick={inlineCam.resetFit}
            >
              {inlineCam.zoomPercent}%
            </button>
            <button
              type="button"
              className="chip graph-modal-tool-btn"
              aria-label="Phóng to sơ đồ"
              disabled={!inlineCam.canZoomIn}
              onClick={inlineCam.zoomIn}
            >
              +
            </button>
          </div>
          <button
            type="button"
            className="chip graph-viz-expand-btn"
            data-testid="graph-viz-expand"
            onClick={openModal}
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />
            </svg>
            Phóng to
          </button>
        </div>
      </div>

      <div
        ref={inlineStageRef}
        className={`graph-viz-stage graph-canvas-grid${inlineCam.isDragging ? ' is-dragging' : ''}`}
        style={inlineCam.gridStyle}
        {...inlineCam.pointerHandlers}
      >
        {renderGraphSvg('inline')}
      </div>

      {/* Interactive selection inspector */}
      {renderInspector('graph-viz-inspector')}

      <div className="graph-viz-legend">
        <span>
          <i style={{ background: '#0e7490' }} /> Nguồn
        </span>
        <span>
          <i style={{ background: '#b45309' }} /> Trung gian
        </span>
        <span>
          <i style={{ background: '#be123c' }} /> Đích gom / Giao dịch có cờ luật
        </span>
        <span>
          <i style={{ background: '#334155' }} /> Chu trình
        </span>
        <span className="muted">Lăn chuột tại vị trí cần xem để thu phóng · Kéo để di chuyển</span>
      </div>

      {isExpanded &&
        createPortal(
          <div
            className="graph-modal-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label="Phóng to sơ đồ dòng tiền"
            data-testid="graph-viz-modal"
            onClick={event => {
              if (event.target === event.currentTarget) closeModal();
            }}
          >
            <div className="graph-modal-shell">
              <div className="graph-modal-head">
                <div className="graph-modal-title">
                  <span className="eyebrow">
                    Sơ đồ dòng tiền ({nodes.length} tài khoản · {edges.length} giao dịch)
                  </span>
                  {dwellBadge && <span className="graph-viz-pill">{dwellBadge}</span>}
                </div>
                <div
                  className="graph-modal-toolbar"
                  role="toolbar"
                  aria-label="Điều khiển thu phóng"
                >
                  <button
                    type="button"
                    className="chip graph-modal-tool-btn"
                    aria-label="Thu nhỏ"
                    disabled={!modalCam.canZoomOut}
                    onClick={modalCam.zoomOut}
                  >
                    −
                  </button>
                  <button
                    type="button"
                    className="chip graph-modal-zoom-readout"
                    data-testid="graph-viz-zoom-readout"
                    title="Đặt lại vừa khung"
                    onClick={modalCam.resetFit}
                  >
                    {modalCam.zoomPercent}%
                  </button>
                  <button
                    type="button"
                    className="chip graph-modal-tool-btn"
                    aria-label="Phóng to"
                    disabled={!modalCam.canZoomIn}
                    onClick={modalCam.zoomIn}
                  >
                    +
                  </button>
                  <button type="button" className="chip" onClick={modalCam.resetFit}>
                    Vừa khung
                  </button>
                  <button type="button" className="chip dark" onClick={closeModal}>
                    Đóng
                  </button>
                </div>
              </div>

              <div
                ref={modalStageRef}
                className={`graph-modal-stage graph-canvas-grid${modalCam.isDragging ? ' is-dragging' : ''}`}
                style={modalCam.gridStyle}
                {...modalCam.pointerHandlers}
              >
                {renderGraphSvg('modal')}
              </div>

              <div className="graph-modal-foot">
                {renderInspector()}
                <div className="graph-viz-legend">
                  <span>
                    <i style={{ background: '#0e7490' }} /> Nguồn
                  </span>
                  <span>
                    <i style={{ background: '#b45309' }} /> Trung gian
                  </span>
                  <span>
                    <i style={{ background: '#be123c' }} /> Đích gom / Giao dịch có cờ luật
                  </span>
                  <span>
                    <i style={{ background: '#334155' }} /> Chu trình
                  </span>
                  <span className="muted">
                    Lăn chuột tại điểm trỏ để thu phóng · Kéo chuột để di chuyển · Nhấn Esc để đóng
                  </span>
                </div>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
