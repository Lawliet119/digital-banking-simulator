import { useCallback, useEffect, useRef, useState } from 'react';

type Vec3 = readonly [number, number, number];

interface Station {
  readonly code: string;
  readonly tag: string;
  readonly title: string;
  readonly description: string;
  readonly eye: Vec3;
  readonly target: Vec3;
}

interface CameraBasis {
  readonly eye: Vec3;
  readonly right: Vec3;
  readonly up: Vec3;
  readonly fwd: Vec3;
  readonly focal: number;
  readonly cx: number;
  readonly cy: number;
}

interface Projected {
  readonly x: number;
  readonly y: number;
  readonly depth: number;
}

const DEFAULT_STATION: Station = {
  code: '00',
  tag: 'TOÀN CẢNH',
  title: 'Kiến trúc vận hành trực quan',
  description:
    'Mỗi lệnh chuyển tiền đi qua khóa hàng sổ cái, hộp thư sự kiện bất đồng bộ, lớp đánh giá ML bóng và đồ thị dòng tiền theo thời gian thực.',
  eye: [-16.5, 14.0, 23.5],
  target: [-0.8, 1.9, -0.2],
};

const STATIONS: readonly Station[] = [
  DEFAULT_STATION,
  {
    code: '01',
    tag: '01 · LEDGER GEARWORKS',
    title: 'Sổ cái kép & khóa đồng thời',
    description:
      'Ghi Nợ/Có nguyên tử trong PostgreSQL với khóa hàng theo thứ tự tài khoản, khóa chống trùng lặp và kiểm chứng bất biến số dư bằng 0.',
    eye: [-16.0, 6.2, 10.6],
    target: [-9.8, 2.5, 0.2],
  },
  {
    code: '02',
    tag: '02 · ML SCORING CELL',
    title: 'Chấm điểm hành vi & ML bóng',
    description:
      'Tổ hợp luật rủi ro và mô hình LightGBM 20 đặc trưng chấm điểm song song mà không làm chậm giao dịch hợp lệ; gói bất thường được gắn cờ màu hổ phách.',
    eye: [-6.4, 7.1, 12.2],
    target: [0.8, 1.9, 0.4],
  },
  {
    code: '03',
    tag: '03 · CONTROL ROOM',
    title: 'Giám sát vận hành & quản trị',
    description:
      'Đội ngũ vận hành xem lý do gắn cờ bằng tiếng Việt, biểu đồ sức khỏe hệ thống và theo dõi trạng thái mô hình theo thời gian thực.',
    eye: [-7.4, 9.4, 9.2],
    target: [1.0, 5.2, -3.6],
  },
  {
    code: '04',
    tag: '04 · NEO4J GRAPH CORE',
    title: 'Đồ thị dòng tiền đa bước',
    description:
      'Neo4j phát hiện dòng tiền xoay vòng (layering), gom tiền từ nhiều nguồn (smurfing) và tài khoản trung gian chuyển tiếp nhanh.',
    eye: [-9.2, 6.9, 13.8],
    target: [-1.8, 1.4, 4.1],
  },
  {
    code: '05',
    tag: '05 · EVENT BUS MANIFOLD',
    title: 'Phân phối sự kiện & hậu kiểm',
    description:
      'Hộp thư giao dịch đẩy sự kiện sang SQS phân tách sổ cái, định danh KYC, bộ chấm điểm ML bóng và đồng bộ đồ thị độc lập.',
    eye: [1.4, 7.8, 13.2],
    target: [10.6, 3.3, -0.3],
  },
];

const MANIFOLD_LABELS = [
  'EVENT BUS · SQS',
  'LEDGER / GL',
  'KYC / IDENTITY',
  'ML SHADOW ENGINE',
  'NEO4J GRAPH',
] as const;

const NEAR_PLANE = 0.45;

function sub(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function normalize(v: Vec3): Vec3 {
  const len = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / len, v[1] / len, v[2] / len];
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerp3(a: Vec3, b: Vec3, t: number): Vec3 {
  return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
}

function smoothstep(t: number): number {
  const c = Math.max(0, Math.min(1, t));
  return c * c * (3 - 2 * c);
}

function stationAt(index: number): Station {
  return STATIONS[index] ?? DEFAULT_STATION;
}

function buildCamera(eye: Vec3, target: Vec3, width: number, height: number): CameraBasis {
  const fwd = normalize(sub(target, eye));
  const worldUp: Vec3 = [0, 1, 0];
  const right = normalize(cross(fwd, worldUp));
  const up = cross(right, fwd);
  const fovRad = (38 * Math.PI) / 180;
  const focal = (height * 0.5) / Math.tan(fovRad * 0.5);
  return {
    eye,
    right,
    up,
    fwd,
    focal,
    cx: width * 0.5,
    cy: height * 0.5,
  };
}

function toCamSpace(p: Vec3, cam: CameraBasis): Vec3 {
  const d = sub(p, cam.eye);
  return [dot(d, cam.right), dot(d, cam.up), dot(d, cam.fwd)];
}

function projectCamPoint(c: Vec3, cam: CameraBasis): Projected {
  return {
    x: cam.cx + (c[0] / c[2]) * cam.focal,
    y: cam.cy - (c[1] / c[2]) * cam.focal,
    depth: c[2],
  };
}

function projectPoint(p: Vec3, cam: CameraBasis): Projected | null {
  const c = toCamSpace(p, cam);
  if (c[2] <= NEAR_PLANE) return null;
  return projectCamPoint(c, cam);
}

/** Clips a 3D line segment against the camera near plane so zoomed views never stretch wildly. */
function drawSegment(
  ctx: CanvasRenderingContext2D,
  cam: CameraBasis,
  a: Vec3,
  b: Vec3,
  stroke: string,
  lineWidth = 1,
) {
  let ca = toCamSpace(a, cam);
  let cb = toCamSpace(b, cam);
  if (ca[2] <= NEAR_PLANE && cb[2] <= NEAR_PLANE) return;
  if (ca[2] <= NEAR_PLANE) {
    const t = (NEAR_PLANE - ca[2]) / (cb[2] - ca[2]);
    ca = lerp3(ca, cb, t);
  } else if (cb[2] <= NEAR_PLANE) {
    const t = (NEAR_PLANE - cb[2]) / (ca[2] - cb[2]);
    cb = lerp3(cb, ca, t);
  }
  const pa = projectCamPoint(ca, cam);
  const pb = projectCamPoint(cb, cam);
  ctx.beginPath();
  ctx.moveTo(pa.x, pa.y);
  ctx.lineTo(pb.x, pb.y);
  ctx.strokeStyle = stroke;
  ctx.lineWidth = lineWidth;
  ctx.stroke();
}

function drawBox(
  ctx: CanvasRenderingContext2D,
  cam: CameraBasis,
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
  stroke: string,
  lineWidth = 1,
) {
  const v: readonly Vec3[] = [
    [minX, minY, minZ],
    [maxX, minY, minZ],
    [maxX, minY, maxZ],
    [minX, minY, maxZ],
    [minX, maxY, minZ],
    [maxX, maxY, minZ],
    [maxX, maxY, maxZ],
    [minX, maxY, maxZ],
  ];
  const edges: readonly (readonly [number, number])[] = [
    [0, 1],
    [1, 2],
    [2, 3],
    [3, 0],
    [4, 5],
    [5, 6],
    [6, 7],
    [7, 4],
    [0, 4],
    [1, 5],
    [2, 6],
    [3, 7],
  ];
  for (const [i, j] of edges) {
    const p1 = v[i];
    const p2 = v[j];
    if (p1 && p2) drawSegment(ctx, cam, p1, p2, stroke, lineWidth);
  }
}

function drawHorizontalRing(
  ctx: CanvasRenderingContext2D,
  cam: CameraBasis,
  cx: number,
  y: number,
  cz: number,
  radius: number,
  segments: number,
  stroke: string,
  lineWidth = 1,
  startAngle = 0,
  arcSpan = Math.PI * 2,
) {
  let prev: Vec3 | null = null;
  for (let i = 0; i <= segments; i++) {
    const a = startAngle + (i / segments) * arcSpan;
    const pt: Vec3 = [cx + Math.cos(a) * radius, y, cz + Math.sin(a) * radius];
    if (prev) drawSegment(ctx, cam, prev, pt, stroke, lineWidth);
    prev = pt;
  }
}

/** 3D double-extruded spoked wireframe gear standing parallel to the XY plane. */
function drawGearXY(
  ctx: CanvasRenderingContext2D,
  cam: CameraBasis,
  cx: number,
  cy: number,
  cz: number,
  radius: number,
  teeth: number,
  angle: number,
  stroke: string,
) {
  const depth = 0.24;
  const zFront = cz + depth;
  const zBack = cz - depth;
  const rOuter = radius;
  const rRoot = radius * 0.88;
  const rInner = radius * 0.72;
  const rHub = radius * 0.24;

  const frontRim: Vec3[] = [];
  const backRim: Vec3[] = [];
  const step = (Math.PI * 2) / teeth;

  for (let i = 0; i < teeth; i++) {
    const a0 = angle + i * step;
    const a1 = a0 + step * 0.2;
    const a2 = a0 + step * 0.48;
    const a3 = a0 + step * 0.68;
    const ringPts: readonly (readonly [number, number])[] = [
      [rRoot, a0],
      [rOuter, a1],
      [rOuter, a2],
      [rRoot, a3],
    ];
    for (const [r, a] of ringPts) {
      const px = cx + Math.cos(a) * r;
      const py = cy + Math.sin(a) * r;
      frontRim.push([px, py, zFront]);
      backRim.push([px, py, zBack]);
    }
  }

  for (let i = 0; i < frontRim.length; i++) {
    const next = (i + 1) % frontRim.length;
    const f1 = frontRim[i];
    const f2 = frontRim[next];
    const b1 = backRim[i];
    const b2 = backRim[next];
    if (f1 && f2) drawSegment(ctx, cam, f1, f2, stroke, 1.1);
    if (b1 && b2) drawSegment(ctx, cam, b1, b2, 'rgba(130, 175, 224, 0.32)', 0.85);
    if (i % 4 === 1 && f1 && b1) {
      drawSegment(ctx, cam, f1, b1, 'rgba(130, 175, 224, 0.4)', 0.85);
    }
  }

  // Inner rim & hub rings + 6 structural spokes
  const innerSegs = 28;
  let prevInner: Vec3 | null = null;
  let prevHub: Vec3 | null = null;
  for (let i = 0; i <= innerSegs; i++) {
    const a = angle + (i / innerSegs) * Math.PI * 2;
    const ptInner: Vec3 = [cx + Math.cos(a) * rInner, cy + Math.sin(a) * rInner, zFront];
    const ptHub: Vec3 = [cx + Math.cos(a) * rHub, cy + Math.sin(a) * rHub, zFront];
    if (prevInner) drawSegment(ctx, cam, prevInner, ptInner, 'rgba(148, 194, 240, 0.45)', 0.9);
    if (prevHub) drawSegment(ctx, cam, prevHub, ptHub, stroke, 1);
    prevInner = ptInner;
    prevHub = ptHub;
  }

  for (let s = 0; s < 6; s++) {
    const a = angle + (s / 6) * Math.PI * 2;
    const pHub: Vec3 = [cx + Math.cos(a) * rHub, cy + Math.sin(a) * rHub, zFront];
    const pRim: Vec3 = [cx + Math.cos(a) * rInner, cy + Math.sin(a) * rInner, zFront];
    drawSegment(ctx, cam, pHub, pRim, 'rgba(148, 194, 240, 0.5)', 0.95);
  }
}

/** Articulated twin-strut 3D wireframe robotic scanner arm. */
function drawRobotArm(
  ctx: CanvasRenderingContext2D,
  cam: CameraBasis,
  base: Vec3,
  reach: Vec3,
  highlight: boolean,
) {
  const [bx, by, bz] = base;
  // Pedestal base
  drawBox(
    ctx,
    cam,
    bx - 0.42,
    by,
    bz - 0.42,
    bx + 0.42,
    by + 0.55,
    bz + 0.42,
    'rgba(148, 194, 240, 0.58)',
    1,
  );
  drawHorizontalRing(ctx, cam, bx, by + 0.58, bz, 0.34, 14, 'rgba(56, 189, 248, 0.6)', 1);

  const shoulder: Vec3 = [bx, by + 0.65, bz];
  const elbow: Vec3 = [
    lerp(bx, reach[0], 0.42),
    Math.max(by + 2.5, reach[1] + 1.55),
    lerp(bz, reach[2], 0.35),
  ];

  const strutColor = highlight ? 'rgba(56, 189, 248, 0.92)' : 'rgba(148, 194, 240, 0.72)';
  const offset = 0.14;
  // Dual parallel truss struts from shoulder to elbow
  drawSegment(
    ctx,
    cam,
    [shoulder[0] - offset, shoulder[1], shoulder[2]],
    [elbow[0] - offset, elbow[1], elbow[2]],
    strutColor,
    1.2,
  );
  drawSegment(
    ctx,
    cam,
    [shoulder[0] + offset, shoulder[1], shoulder[2]],
    [elbow[0] + offset, elbow[1], elbow[2]],
    strutColor,
    1.2,
  );
  drawSegment(ctx, cam, shoulder, elbow, 'rgba(56, 189, 248, 0.3)', 0.8);

  // Forearm to wrist
  const wrist: Vec3 = [reach[0], reach[1] + 0.55, reach[2]];
  drawSegment(
    ctx,
    cam,
    [elbow[0] - 0.08, elbow[1], elbow[2]],
    [wrist[0] - 0.08, wrist[1], wrist[2]],
    strutColor,
    1.15,
  );
  drawSegment(
    ctx,
    cam,
    [elbow[0] + 0.08, elbow[1], elbow[2]],
    [wrist[0] + 0.08, wrist[1], wrist[2]],
    strutColor,
    1.15,
  );

  // Glowing cyan gripper head & joint
  const elbowScreen = projectPoint(elbow, cam);
  const wristScreen = projectPoint(wrist, cam);
  if (elbowScreen) {
    ctx.beginPath();
    ctx.arc(elbowScreen.x, elbowScreen.y, 3.2, 0, Math.PI * 2);
    ctx.fillStyle = '#38bdf8';
    ctx.fill();
  }
  if (wristScreen) {
    ctx.beginPath();
    ctx.arc(wristScreen.x, wristScreen.y, 3.8, 0, Math.PI * 2);
    ctx.fillStyle = '#22d3ee';
    ctx.fill();
  }
  drawSegment(ctx, cam, wrist, [reach[0] - 0.22, reach[1] + 0.18, reach[2]], '#22d3ee', 1.25);
  drawSegment(ctx, cam, wrist, [reach[0] + 0.22, reach[1] + 0.18, reach[2]], '#22d3ee', 1.25);
}

/** Draws a crisp floating CAD callout pill with dark backdrop so text never clashes with gridlines. */
function drawTag(
  ctx: CanvasRenderingContext2D,
  cam: CameraBasis,
  anchor: Vec3,
  text: string,
  active: boolean,
  offsetY = -12,
) {
  const pt = projectPoint(anchor, cam);
  if (!pt) return;

  ctx.save();
  ctx.font = '600 10.5px ui-monospace, "Cascadia Mono", Consolas, monospace';
  const padX = 8;
  const h = 20;
  const w = ctx.measureText(text).width + padX * 2;
  const x = Math.round(pt.x - w * 0.5);
  const y = Math.round(pt.y + offsetY - h * 0.5);

  // Subtle leader tick down to anchor
  ctx.beginPath();
  ctx.moveTo(pt.x, pt.y);
  ctx.lineTo(pt.x, y + h);
  ctx.strokeStyle = active ? 'rgba(34, 211, 238, 0.7)' : 'rgba(148, 163, 184, 0.35)';
  ctx.lineWidth = 1;
  ctx.stroke();

  // Translucent dark backdrop pill
  ctx.fillStyle = active ? 'rgba(6, 22, 36, 0.92)' : 'rgba(4, 6, 13, 0.84)';
  ctx.strokeStyle = active ? 'rgba(34, 211, 238, 0.85)' : 'rgba(148, 163, 184, 0.28)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, 4);
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = active ? '#67e8f9' : 'rgba(226, 232, 240, 0.88)';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, x + w * 0.5, y + h * 0.5 + 0.5);
  ctx.restore();
}

function drawCctvCone(
  ctx: CanvasRenderingContext2D,
  cam: CameraBasis,
  mount: Vec3,
  target: Vec3,
  spread: number,
) {
  const apex = projectPoint(mount, cam);
  const c1 = projectPoint([target[0] - spread, 0.04, target[2] - spread * 0.7], cam);
  const c2 = projectPoint([target[0] + spread, 0.04, target[2] + spread * 0.7], cam);
  if (!apex || !c1 || !c2) return;

  const grad = ctx.createLinearGradient(apex.x, apex.y, (c1.x + c2.x) * 0.5, (c1.y + c2.y) * 0.5);
  grad.addColorStop(0, 'rgba(34, 211, 238, 0.22)');
  grad.addColorStop(1, 'rgba(34, 211, 238, 0.01)');

  ctx.save();
  ctx.beginPath();
  ctx.moveTo(apex.x, apex.y);
  ctx.lineTo(c1.x, c1.y);
  ctx.lineTo(c2.x, c2.y);
  ctx.closePath();
  ctx.fillStyle = grad;
  ctx.fill();
  ctx.restore();

  drawBox(
    ctx,
    cam,
    mount[0] - 0.22,
    mount[1] - 0.16,
    mount[2] - 0.22,
    mount[0] + 0.22,
    mount[1] + 0.16,
    mount[2] + 0.22,
    '#67e8f9',
    1.1,
  );
}

/**
 * Full-bleed sticky scroll-driven 3D isometric wireframe blueprint on `/welcome`.
 * Scrolling down glides the 3D camera forward through stations 00→05; scrolling up glides back.
 */
export function BlueprintMotion() {
  const trackRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [activeIndex, setActiveIndex] = useState(0);

  const targetProgressRef = useRef(0);
  const currentProgressRef = useRef(0);
  const activeIndexRef = useRef(0);
  const pointerRef = useRef({ x: 0, y: 0 });

  const syncScrollProgress = useCallback(() => {
    const track = trackRef.current;
    if (!track) return;
    const rect = track.getBoundingClientRect();
    const maxScroll = Math.max(1, track.offsetHeight - window.innerHeight);
    const raw = -rect.top / maxScroll;
    const clamped = Math.max(0, Math.min(1, raw));
    targetProgressRef.current = clamped;

    const nearest = Math.round(clamped * (STATIONS.length - 1));
    if (nearest !== activeIndexRef.current) {
      activeIndexRef.current = nearest;
      setActiveIndex(nearest);
    }
  }, []);

  const scrollToStation = useCallback((index: number) => {
    const track = trackRef.current;
    if (!track) return;
    const maxScroll = Math.max(1, track.offsetHeight - window.innerHeight);
    const top = window.scrollY + track.getBoundingClientRect().top;
    const fraction = index / (STATIONS.length - 1);
    window.scrollTo({
      top: top + fraction * maxScroll,
      behavior: 'smooth',
    });
  }, []);

  useEffect(() => {
    syncScrollProgress();
    window.addEventListener('scroll', syncScrollProgress, { passive: true });
    window.addEventListener('resize', syncScrollProgress, { passive: true });
    return () => {
      window.removeEventListener('scroll', syncScrollProgress);
      window.removeEventListener('resize', syncScrollProgress);
    };
  }, [syncScrollProgress]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let rafId = 0;
    let width = 0;
    let height = 0;
    let lastTs = 0;

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      width = Math.max(1, Math.floor(rect.width));
      height = Math.max(1, Math.floor(rect.height));
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    resize();
    window.addEventListener('resize', resize);

    const onPointerMove = (e: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      pointerRef.current.x = ((e.clientX - rect.left) / rect.width - 0.5) * 2;
      pointerRef.current.y = ((e.clientY - rect.top) / rect.height - 0.5) * 2;
    };
    window.addEventListener('pointermove', onPointerMove, { passive: true });

    const render = (now: number) => {
      const dt = lastTs ? Math.min(0.05, (now - lastTs) / 1000) : 0.016;
      lastTs = now;
      const elapsed = reducedMotion ? 2.4 : now * 0.001;

      // Smoothly damp camera progress toward scroll position (both down and up)
      if (reducedMotion) {
        currentProgressRef.current = targetProgressRef.current;
      } else {
        const alpha = 1 - Math.exp(-8.5 * dt);
        currentProgressRef.current +=
          (targetProgressRef.current - currentProgressRef.current) * alpha;
      }

      const scaled = currentProgressRef.current * (STATIONS.length - 1);
      const segIdx = Math.min(STATIONS.length - 2, Math.floor(scaled));
      const localT = smoothstep(scaled - segIdx);
      const fromStation = stationAt(segIdx);
      const toStation = stationAt(segIdx + 1);
      const highlightIdx = Math.round(scaled);

      // Subtle pointer parallax blended into eye position
      const px = reducedMotion ? 0 : pointerRef.current.x * 0.55;
      const py = reducedMotion ? 0 : -pointerRef.current.y * 0.35;
      const baseEye = lerp3(fromStation.eye, toStation.eye, localT);
      const eye: Vec3 = [baseEye[0] + px, baseEye[1] + py, baseEye[2]];
      const target = lerp3(fromStation.target, toStation.target, localT);
      const cam = buildCamera(eye, target, width, height);

      // 1. Deep blueprint dark canvas + subtle radial glow
      ctx.fillStyle = '#04060d';
      ctx.fillRect(0, 0, width, height);

      const bgGlow = ctx.createRadialGradient(
        width * 0.54,
        height * 0.46,
        30,
        width * 0.54,
        height * 0.46,
        Math.max(width, height) * 0.62,
      );
      bgGlow.addColorStop(0, 'rgba(14, 65, 108, 0.22)');
      bgGlow.addColorStop(0.55, 'rgba(8, 24, 48, 0.1)');
      bgGlow.addColorStop(1, 'rgba(4, 6, 13, 0)');
      ctx.fillStyle = bgGlow;
      ctx.fillRect(0, 0, width, height);

      // 2. Subtle architectural sky/backdrop CAD grid (very faint so the upper frame feels engineered)
      ctx.save();
      ctx.strokeStyle = 'rgba(56, 102, 152, 0.055)';
      ctx.lineWidth = 1;
      const bgStep = 44;
      for (let gx = 0; gx < width; gx += bgStep) {
        ctx.beginPath();
        ctx.moveTo(gx, 0);
        ctx.lineTo(gx, height);
        ctx.stroke();
      }
      for (let gy = 0; gy < height; gy += bgStep) {
        ctx.beginPath();
        ctx.moveTo(0, gy);
        ctx.lineTo(width, gy);
        ctx.stroke();
      }
      ctx.restore();

      // 3. Crisp right-handed 3D perspective floor blueprint grid (y = 0)
      const gridStep = 1.6;
      const xCount = 24;
      const zCount = 18;
      const xMin = -xCount * gridStep;
      const xMax = xCount * gridStep;
      const zMin = -zCount * gridStep;
      const zMax = zCount * gridStep;

      for (let ix = -xCount; ix <= xCount; ix++) {
        const x = ix * gridStep;
        const isMajor = ix % 4 === 0;
        const distFade = Math.max(0.18, 1 - Math.abs(ix) / (xCount + 4));
        const alpha = (isMajor ? 0.24 : 0.12) * distFade;
        drawSegment(
          ctx,
          cam,
          [x, 0, zMin],
          [x, 0, zMax],
          `rgba(68, 138, 210, ${alpha.toFixed(3)})`,
          isMajor ? 1 : 0.75,
        );
      }
      for (let iz = -zCount; iz <= zCount; iz++) {
        const z = iz * gridStep;
        const isMajor = iz % 4 === 0;
        const distFade = Math.max(0.18, 1 - Math.abs(iz) / (zCount + 4));
        const alpha = (isMajor ? 0.24 : 0.12) * distFade;
        drawSegment(
          ctx,
          cam,
          [xMin, 0, z],
          [xMax, 0, z],
          `rgba(68, 138, 210, ${alpha.toFixed(3)})`,
          isMajor ? 1 : 0.75,
        );
      }

      // 4. Outer architectural hall wireframe + roof beam trusses
      const hallStroke = 'rgba(110, 168, 228, 0.24)';
      drawBox(ctx, cam, -13.6, 0, -5.4, 13.6, 8.2, 5.4, hallStroke, 1);
      for (let rx = -9; rx <= 9; rx += 4.5) {
        drawSegment(ctx, cam, [rx, 8.2, -5.4], [rx, 8.2, 5.4], 'rgba(110, 168, 228, 0.18)', 0.9);
        drawSegment(ctx, cam, [rx, 0, -5.4], [rx, 8.2, -5.4], 'rgba(110, 168, 228, 0.14)', 0.8);
        drawSegment(
          ctx,
          cam,
          [rx, 8.2, -5.4],
          [rx + 2.2, 8.2, 0],
          'rgba(110, 168, 228, 0.11)',
          0.7,
        );
      }

      // 5. Station 01 — LEDGER GEARWORKS (3 interlocking 3D spoked gears)
      const gearHi = highlightIdx === 1;
      const gearStroke = gearHi ? '#67e8f9' : 'rgba(168, 206, 245, 0.76)';
      drawBox(ctx, cam, -12.6, 0, -0.7, -9.2, 0.75, 1.1, 'rgba(148, 194, 240, 0.45)', 0.95);
      drawGearXY(ctx, cam, -10.9, 3.05, 0.2, 2.55, 22, elapsed * 0.34, gearStroke);
      drawGearXY(ctx, cam, -7.85, 4.35, 0.2, 1.4, 14, -elapsed * 0.62 + 0.18, gearStroke);
      drawGearXY(ctx, cam, -7.75, 1.95, 0.2, 1.0, 10, -elapsed * 0.84 + 0.3, gearStroke);

      // 6. Central conveyor belt (x = -8.4 → +9.6)
      const beltY = 0.68;
      const beltZ0 = 0.15;
      const beltZ1 = 1.25;
      const beltStroke = 'rgba(138, 186, 236, 0.62)';
      drawSegment(ctx, cam, [-8.4, beltY, beltZ0], [9.6, beltY, beltZ0], beltStroke, 1.3);
      drawSegment(ctx, cam, [-8.4, beltY, beltZ1], [9.6, beltY, beltZ1], beltStroke, 1.3);
      drawSegment(
        ctx,
        cam,
        [-8.4, beltY - 0.16, beltZ0],
        [9.6, beltY - 0.16, beltZ0],
        'rgba(110, 168, 228, 0.32)',
        0.9,
      );
      drawSegment(
        ctx,
        cam,
        [-8.4, beltY - 0.16, beltZ1],
        [9.6, beltY - 0.16, beltZ1],
        'rgba(110, 168, 228, 0.32)',
        0.9,
      );

      const rollerShift = (elapsed * 1.45) % 0.9;
      for (let rx = -8.2 + rollerShift; rx <= 9.5; rx += 0.9) {
        drawSegment(
          ctx,
          cam,
          [rx, beltY, beltZ0],
          [rx, beltY, beltZ1],
          'rgba(110, 168, 228, 0.34)',
          0.85,
        );
      }
      for (let lx = -7.5; lx <= 9.0; lx += 3.3) {
        drawSegment(
          ctx,
          cam,
          [lx, 0, beltZ0],
          [lx, beltY, beltZ0],
          'rgba(110, 168, 228, 0.28)',
          0.85,
        );
        drawSegment(
          ctx,
          cam,
          [lx, 0, beltZ1],
          [lx, beltY, beltZ1],
          'rgba(110, 168, 228, 0.28)',
          0.85,
        );
      }

      // Flowing transaction cubes along the conveyor
      const packetCount = 6;
      let focusPacketX = 0.8;
      for (let i = 0; i < packetCount; i++) {
        const u = (((elapsed * 0.12 + i / packetCount) % 1) + 1) % 1;
        const px = lerp(-7.8, 9.0, u);
        const isAnomaly = i === 3;
        const isScanned = px > -1.8 && px < 3.4;
        if (isScanned) focusPacketX = px;
        const py = beltY + 0.04;
        const pz = isAnomaly && px > 1.2 ? beltZ1 + 0.85 : (beltZ0 + beltZ1) * 0.5;
        const half = 0.42;
        const cubeColor = isAnomaly
          ? '#f59e0b'
          : isScanned
            ? '#22d3ee'
            : 'rgba(214, 234, 255, 0.86)';
        drawBox(
          ctx,
          cam,
          px - half,
          py,
          pz - half,
          px + half,
          py + half * 2,
          pz + half,
          cubeColor,
          isAnomaly ? 1.5 : 1.2,
        );

        // Glowing scan pad under ML cell
        if (isScanned) {
          drawBox(
            ctx,
            cam,
            0.15,
            beltY - 0.02,
            beltZ0,
            1.45,
            beltY + 0.02,
            beltZ1,
            'rgba(34, 211, 238, 0.8)',
            1.2,
          );
        }
      }

      // 7. Station 02 — ML SCORING CELL (twin robotic arms + holographic scanner ring)
      const mlHi = highlightIdx === 2;
      const trackX = Math.max(-1.2, Math.min(2.6, focusPacketX));
      drawRobotArm(ctx, cam, [-1.5, 0, -0.95], [trackX - 0.4, beltY + 0.8, 0.65], mlHi);
      drawRobotArm(ctx, cam, [2.7, 0, 2.45], [trackX + 0.35, beltY + 0.85, 0.72], mlHi);

      const ringY = 3.2 + Math.sin(elapsed * 2.1) * 0.14;
      drawHorizontalRing(ctx, cam, 0.8, ringY, 0.7, 1.25, 32, mlHi ? '#67e8f9' : '#22d3ee', 1.6);
      drawHorizontalRing(
        ctx,
        cam,
        0.8,
        ringY + 0.24,
        0.7,
        0.92,
        24,
        'rgba(34, 211, 238, 0.55)',
        1.1,
        elapsed * 1.1,
        Math.PI * 1.35,
      );
      drawHorizontalRing(
        ctx,
        cam,
        0.8,
        ringY - 0.18,
        0.7,
        1.48,
        28,
        'rgba(56, 189, 248, 0.3)',
        0.9,
        -elapsed * 0.8,
        Math.PI * 1.1,
      );

      // Subtle vertical laser scan rays from halo to conveyor
      for (let b = 0; b < 4; b++) {
        const a = elapsed * 0.9 + (b * Math.PI) / 2;
        drawSegment(
          ctx,
          cam,
          [0.8 + Math.cos(a) * 0.95, ringY, 0.7 + Math.sin(a) * 0.95],
          [0.8 + Math.cos(a) * 0.35, beltY + 0.05, 0.7 + Math.sin(a) * 0.35],
          'rgba(34, 211, 238, 0.22)',
          0.9,
        );
      }

      // 8. Station 03 — CONTROL ROOM (elevated glass mezzanine + 3 live cyan monitors)
      const ctrlHi = highlightIdx === 3;
      const ctrlStroke = ctrlHi ? '#67e8f9' : 'rgba(154, 198, 242, 0.68)';
      const crX0 = -2.2;
      const crX1 = 4.4;
      const crY0 = 4.35;
      const crY1 = 7.15;
      const crZ0 = -5.15;
      const crZ1 = -2.55;
      // Mezzanine enclosure + 4 columns
      drawBox(ctx, cam, crX0, crY0, crZ0, crX1, crY1, crZ1, ctrlStroke, 1.15);
      drawSegment(ctx, cam, [crX0, 0, crZ1], [crX0, crY0, crZ1], 'rgba(130, 175, 224, 0.42)', 1);
      drawSegment(ctx, cam, [crX1, 0, crZ1], [crX1, crY0, crZ1], 'rgba(130, 175, 224, 0.42)', 1);
      drawSegment(ctx, cam, [crX0, 0, crZ0], [crX0, crY0, crZ0], 'rgba(130, 175, 224, 0.28)', 0.9);
      drawSegment(ctx, cam, [crX1, 0, crZ0], [crX1, crY0, crZ0], 'rgba(130, 175, 224, 0.28)', 0.9);
      // Console rail inside control room
      drawSegment(
        ctx,
        cam,
        [crX0 + 0.5, crY0 + 0.95, crZ1 - 0.55],
        [crX1 - 0.5, crY0 + 0.95, crZ1 - 0.55],
        'rgba(148, 194, 240, 0.55)',
        1,
      );

      // 3 live telemetry screens on back wall of mezzanine
      for (let m = 0; m < 3; m++) {
        const mx0 = crX0 + 0.45 + m * 1.98;
        const mx1 = mx0 + 1.65;
        const my0 = crY0 + 1.35;
        const my1 = crY1 - 0.42;
        const mz = crZ0 + 0.18;
        // Translucent monitor fill
        const tl = projectPoint([mx0, my1, mz], cam);
        const tr = projectPoint([mx1, my1, mz], cam);
        const br = projectPoint([mx1, my0, mz], cam);
        const bl = projectPoint([mx0, my0, mz], cam);
        if (tl && tr && br && bl) {
          ctx.save();
          ctx.beginPath();
          ctx.moveTo(tl.x, tl.y);
          ctx.lineTo(tr.x, tr.y);
          ctx.lineTo(br.x, br.y);
          ctx.lineTo(bl.x, bl.y);
          ctx.closePath();
          ctx.fillStyle = ctrlHi ? 'rgba(34, 211, 238, 0.22)' : 'rgba(14, 116, 144, 0.16)';
          ctx.fill();
          ctx.restore();
        }
        drawBox(ctx, cam, mx0, my0, mz, mx1, my1, mz, '#22d3ee', 1.1);

        // Live animated waveform inside each monitor
        let prevWave: Vec3 | null = null;
        for (let s = 0; s <= 12; s++) {
          const frac = s / 12;
          const wx = lerp(mx0 + 0.12, mx1 - 0.12, frac);
          const wy =
            (my0 + my1) * 0.5 + Math.sin(frac * 7 + elapsed * (2.2 + m * 0.7) + m * 2.1) * 0.34;
          const pt: Vec3 = [wx, wy, mz + 0.04];
          if (prevWave) drawSegment(ctx, cam, prevWave, pt, '#67e8f9', 1.25);
          prevWave = pt;
        }
      }

      // Ceiling CCTV units with volumetric sweep cones
      const sweep1 = Math.sin(elapsed * 0.7) * 1.1;
      const sweep2 = Math.cos(elapsed * 0.65) * 1.0;
      drawCctvCone(ctx, cam, [-8.6, 6.2, -4.2], [-6.8 + sweep1, 0, -1.2], 2.2);
      drawCctvCone(ctx, cam, [5.6, 5.7, -3.5], [4.5 + sweep2, 0, 0.2], 2.0);

      // 9. Station 04 — NEO4J GRAPH CORE (multi-ring cylindrical containment + emerald geodesic sphere)
      const graphHi = highlightIdx === 4;
      const gx = -1.8;
      const gz = 4.2;
      const chamberStroke = graphHi ? 'rgba(103, 232, 249, 0.85)' : 'rgba(154, 198, 242, 0.55)';
      // Conduit connecting conveyor to graph core
      drawSegment(
        ctx,
        cam,
        [-3.4, 0.06, beltZ1],
        [gx - 1.2, 0.06, gz - 1.4],
        'rgba(16, 185, 129, 0.55)',
        1.2,
      );
      drawHorizontalRing(ctx, cam, gx, 0.06, gz, 2.05, 36, chamberStroke, 1.15);
      drawHorizontalRing(ctx, cam, gx, 1.15, gz, 2.05, 36, chamberStroke, 1.0);
      drawHorizontalRing(ctx, cam, gx, 2.25, gz, 2.05, 36, chamberStroke, 1.15);
      drawHorizontalRing(ctx, cam, gx, 2.25, gz, 1.55, 28, 'rgba(16, 185, 129, 0.45)', 0.9);
      for (let p = 0; p < 8; p++) {
        const a = (p / 8) * Math.PI * 2;
        const px = gx + Math.cos(a) * 2.05;
        const pz = gz + Math.sin(a) * 2.05;
        drawSegment(ctx, cam, [px, 0.06, pz], [px, 2.25, pz], 'rgba(148, 194, 240, 0.36)', 0.85);
      }

      // Rotating emerald wireframe geodesic sphere
      const sphereR = 1.05;
      const sphereY = 1.22;
      const spin = elapsed * 0.55;
      const greenStroke = graphHi ? '#34d399' : '#10b981';
      for (let lat = -2; lat <= 2; lat++) {
        const phi = (lat / 3) * (Math.PI * 0.45);
        const r = Math.cos(phi) * sphereR;
        const y = sphereY + Math.sin(phi) * sphereR;
        drawHorizontalRing(ctx, cam, gx, y, gz, r, 24, greenStroke, 0.95);
      }
      for (let lon = 0; lon < 6; lon++) {
        const theta = spin + (lon / 6) * Math.PI;
        let prevPt: Vec3 | null = null;
        for (let s = 0; s <= 18; s++) {
          const phi = (s / 18) * Math.PI * 2;
          const pt: Vec3 = [
            gx + Math.cos(theta) * Math.cos(phi) * sphereR,
            sphereY + Math.sin(phi) * sphereR,
            gz + Math.sin(theta) * Math.cos(phi) * sphereR,
          ];
          if (prevPt) drawSegment(ctx, cam, prevPt, pt, 'rgba(16, 185, 129, 0.7)', 0.9);
          prevPt = pt;
        }
      }
      // Subtle emerald glow center
      const coreScreen = projectPoint([gx, sphereY, gz], cam);
      if (coreScreen) {
        const gGrad = ctx.createRadialGradient(
          coreScreen.x,
          coreScreen.y,
          2,
          coreScreen.x,
          coreScreen.y,
          44,
        );
        gGrad.addColorStop(0, 'rgba(16, 185, 129, 0.34)');
        gGrad.addColorStop(1, 'rgba(16, 185, 129, 0)');
        ctx.fillStyle = gGrad;
        ctx.beginPath();
        ctx.arc(coreScreen.x, coreScreen.y, 44, 0, Math.PI * 2);
        ctx.fill();
      }

      // 10. Station 05 — EVENT BUS MANIFOLD (5-tier server tower on upper-right)
      const manHi = highlightIdx === 5;
      const mx0 = 9.75;
      const mx1 = 12.15;
      const mz0 = -1.6;
      const mz1 = 1.2;
      drawBox(
        ctx,
        cam,
        mx0,
        0,
        mz0,
        mx1,
        6.4,
        mz1,
        manHi ? '#67e8f9' : 'rgba(154, 198, 242, 0.62)',
        1.15,
      );

      const activeTier = Math.floor(elapsed * 1.15) % MANIFOLD_LABELS.length;
      for (let t = 0; t < MANIFOLD_LABELS.length; t++) {
        const ty = 5.45 - t * 1.12;
        const isPulse = t === activeTier || manHi;
        drawBox(
          ctx,
          cam,
          mx0 + 0.16,
          ty - 0.32,
          mz0 + 0.16,
          mx1 - 0.16,
          ty + 0.32,
          mz1 - 0.16,
          isPulse ? '#22d3ee' : 'rgba(130, 175, 224, 0.42)',
          isPulse ? 1.2 : 0.85,
        );
        const label = MANIFOLD_LABELS[t];
        if (label) {
          drawTag(ctx, cam, [(mx0 + mx1) * 0.5, ty, mz1 + 0.18], label, t === activeTier, 0);
        }
      }

      // 11. Well-spaced floating CAD station callouts (zero overlap)
      drawTag(ctx, cam, [-10.9, 6.05, 0.2], '01 · LEDGER GEARWORKS', gearHi, -6);
      drawTag(ctx, cam, [0.8, 4.45, 0.7], '02 · ML SCORING CELL', mlHi, -6);
      drawTag(ctx, cam, [1.1, 7.65, -3.8], '03 · CONTROL ROOM', ctrlHi, -6);
      drawTag(ctx, cam, [gx, 2.75, gz + 1.1], '04 · NEO4J GRAPH CORE', graphHi, -6);
      drawTag(ctx, cam, [(mx0 + mx1) * 0.5, 6.95, -0.2], '05 · EVENT BUS MANIFOLD', manHi, -6);
      drawTag(ctx, cam, [-8.6, 6.85, -4.2], 'CCTV-01', false, -4);
      drawTag(ctx, cam, [5.6, 6.35, -3.5], 'CCTV-02', false, -4);

      if (!reducedMotion) {
        rafId = window.requestAnimationFrame(render);
      }
    };

    rafId = window.requestAnimationFrame(render);
    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', resize);
      window.removeEventListener('pointermove', onPointerMove);
    };
  }, []);

  const activeStation = stationAt(activeIndex);

  return (
    <section
      id="kien-truc"
      className="blueprint-shell"
      aria-label="Kiến trúc vận hành trực quan 3D"
    >
      <div className="blueprint-lead">
        <span className="blueprint-eyebrow">KIẾN TRÚC VẬN HÀNH · 3D BLUEPRINT</span>
        <h2>Sổ cái, sự kiện, ML bóng và đồ thị dòng tiền.</h2>
        <p>
          Cuộn chuột xuống để di chuyển camera qua từng phân khu xử lý giao dịch — cuộn lên để quay
          lại toàn cảnh.
        </p>
      </div>

      <div ref={trackRef} className="blueprint-track">
        <div className="blueprint-sticky">
          <canvas
            ref={canvasRef}
            className="blueprint-canvas"
            role="img"
            aria-label={`Mô phỏng kiến trúc hệ thống ngân hàng: ${activeStation.title}`}
          />

          <div className="blueprint-overlay-top">
            <span className="blueprint-eyebrow">{activeStation.tag}</span>
            <span className="blueprint-progress-text">
              {activeStation.code} / 0{STATIONS.length - 1}
            </span>
          </div>

          <div className="blueprint-rail" aria-label="Tiến độ các phân khu kiến trúc">
            {STATIONS.map((station, idx) => (
              <button
                key={station.code}
                type="button"
                className={`blueprint-dot${idx === activeIndex ? ' active' : ''}`}
                aria-label={`${station.code} ${station.title}`}
                aria-current={idx === activeIndex ? 'step' : undefined}
                title={`${station.code} · ${station.title}`}
                onClick={() => scrollToStation(idx)}
              />
            ))}
          </div>

          <div className="blueprint-caption" aria-live="polite">
            <div className="blueprint-caption-code">{activeStation.tag}</div>
            <strong>{activeStation.title}</strong>
            <p>{activeStation.description}</p>
          </div>

          <div className="blueprint-scroll-hint">
            {activeIndex < STATIONS.length - 1
              ? 'CUỘN XUỐNG ĐỂ KHÁM PHÁ ↓'
              : 'CUỘN LÊN ĐỂ QUAY LẠI ↑'}
          </div>
        </div>
      </div>
    </section>
  );
}
