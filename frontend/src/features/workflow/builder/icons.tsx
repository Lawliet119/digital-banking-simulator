import type { ReactNode } from 'react';
import type { NodeType } from '../../../lib/workflow-graph';

/** The name each node type goes by on screen. The stored types stay `guard` and `api`. */
export const TYPE_NAME: Record<NodeType, string> = {
  start: 'Start',
  guard: 'Rule',
  human: 'Human',
  api: 'API',
  end: 'End',
};

const TYPE_PATH: Record<NodeType, ReactNode> = {
  start: <path d="M8 5.5v13l10.5-6.5z" />,
  guard: (
    <>
      <path d="M12 3 5 6v5.5c0 4.4 3 7.9 7 9.5 4-1.6 7-5.1 7-9.5V6z" />
      <path d="m9 12 2.2 2.2L15.5 10" />
    </>
  ),
  human: (
    <>
      <circle cx="12" cy="8" r="3.6" />
      <path d="M5 20c.6-3.7 3.5-5.8 7-5.8s6.4 2.1 7 5.8" />
    </>
  ),
  api: <path d="M13 2.5 4.5 13.5H11l-1 8 8.5-11H12z" />,
  end: <rect x="6" y="6" width="12" height="12" rx="2.5" />,
};

const TOOL_PATH = {
  undo: (
    <>
      <path d="M9 7 4.5 11.5 9 16" />
      <path d="M5 11.5h9a5 5 0 0 1 0 10h-2" />
    </>
  ),
  redo: (
    <>
      <path d="m15 7 4.5 4.5L15 16" />
      <path d="M19 11.5h-9a5 5 0 0 0 0 10h2" />
    </>
  ),
  minus: <path d="M5 12h14" />,
  plus: <path d="M12 5v14M5 12h14" />,
  fit: <path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5" />,
  layout: (
    <>
      <rect x="4" y="4" width="6.5" height="6.5" rx="1.5" />
      <rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5" />
      <rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5" />
      <rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5" />
    </>
  ),
  trash: <path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" />,
  search: (
    <>
      <circle cx="11" cy="11" r="6.5" />
      <path d="m20 20-4.2-4.2" />
    </>
  ),
  check: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="m8 12.3 2.7 2.7L16.3 9.5" />
    </>
  ),
  save: (
    <>
      <path d="M5 4h11l3 3v13H5z" />
      <path d="M8 4v5h7V4M8 20v-6h8v6" />
    </>
  ),
  publish: <path d="M12 16V4m0 0L7.5 8.5M12 4l4.5 4.5M5 15v5h14v-5" />,
} satisfies Record<string, ReactNode>;

function Svg({
  size,
  x,
  y,
  children,
}: {
  size: number;
  x?: number;
  y?: number;
  children: ReactNode;
}) {
  return (
    <svg
      x={x}
      y={y}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

export function TypeIcon({
  type,
  size = 18,
  x,
  y,
}: {
  type: NodeType;
  size?: number;
  x?: number;
  y?: number;
}) {
  return (
    <Svg size={size} x={x} y={y}>
      {TYPE_PATH[type]}
    </Svg>
  );
}

export function ToolIcon({ name, size = 18 }: { name: keyof typeof TOOL_PATH; size?: number }) {
  return <Svg size={size}>{TOOL_PATH[name]}</Svg>;
}
