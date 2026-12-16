import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useState } from 'react';
import { Link, useBlocker, useParams } from 'react-router';
import { call, type Schemas } from '../../../api/client';
import { ApiProblem } from '../../../api/problem';
import { useApi } from '../../../auth/AuthProvider';
import { ErrorBanner } from '../../../components/ErrorBanner';
import { Icon } from '../../../components/Icon';
import { PageHead, Tag } from '../../../components/ui';
import {
  addNode,
  disconnect,
  fieldKeyError,
  fitView,
  freeSpot,
  issueLabel,
  removeNode,
  updateNode,
  zoomAt,
  type Graph,
  type NodeType,
  type View,
} from '../../../lib/workflow-graph';
import { GraphCanvas, type Selection } from './GraphCanvas';
import { NodePanel, startFields } from './NodePanel';
import { versionStatus } from './status';

type Version = Schemas['VersionDetailDto'];
type Issue = { code: string; nodeId?: string };

const PALETTE: [NodeType, string][] = [
  ['guard', 'Điều kiện'],
  ['human', 'Duyệt'],
  ['api', 'Hành động'],
  ['end', 'Kết thúc'],
];

function isTyping(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && target.closest('input, select, textarea') !== null;
}

function Editor({ version, reload }: { version: Version; reload: () => Promise<unknown> }) {
  const api = useApi();
  const queries = useQueryClient();
  const id = version.id;
  const editable = version.status === 'draft';
  const [graph, setGraph] = useState(version.graph as unknown as Graph);
  // The graph as the server has it: what is on screen is unsaved while the two differ.
  const [saved, setSaved] = useState(() => JSON.stringify(version.graph));
  // What the server held when we last read or wrote it: a save or a publish over anything else is refused.
  const [revision, setRevision] = useState(version.revision);
  const [selection, setSelection] = useState<Selection>(null);
  const [issues, setIssues] = useState<Issue[] | null>(null);
  const [view, setView] = useState<View | null>(null);
  const dirty = editable && JSON.stringify(graph) !== saved;

  const actions = useQuery({
    queryKey: ['workflow', 'admin', 'actions'],
    queryFn: () => call(api.GET('/v1/admin/workflow-actions')),
  });

  const change = useCallback((next: Graph) => {
    setGraph(next);
    // What the last check said is about a graph that no longer exists.
    setIssues(null);
  }, []);

  async function save() {
    const body = JSON.stringify(graph);
    if (body === saved) return revision;
    const stored = await call(
      api.PUT('/v1/admin/workflow-versions/{id}', {
        params: { path: { id } },
        body: { graph: graph as unknown as Record<string, never>, revision },
      }),
    );
    setSaved(body);
    setRevision(stored.revision);
    return stored.revision;
  }
  const showIssues = (error: unknown) => {
    if (error instanceof ApiProblem && error.issues.length > 0) setIssues(error.issues);
  };

  const run = useMutation({
    mutationFn: async (step: 'save' | 'check' | 'publish') => {
      const seen = editable ? await save() : revision;
      if (step === 'check') {
        const result = await call(
          api.POST('/v1/admin/workflow-versions/{id}/validate', { params: { path: { id } } }),
        );
        setIssues(result.issues);
      }
      if (step === 'publish') {
        await call(
          api.POST('/v1/admin/workflow-versions/{id}/publish', {
            params: { path: { id } },
            body: { revision: seen },
          }),
        );
        await reload();
        void queries.invalidateQueries({ queryKey: ['workflow'] });
      }
    },
    onError: showIssues,
  });

  const selectedNode =
    selection?.kind === 'node' ? graph.nodes.find(node => node.id === selection.id) : undefined;
  const selectedEdge =
    selection?.kind === 'edge' ? graph.edges.find(edge => edge.id === selection.id) : undefined;

  useEffect(() => {
    if (!editable || !selectedEdge) return;
    const onKey = (event: KeyboardEvent) => {
      if ((event.key !== 'Delete' && event.key !== 'Backspace') || isTyping(event.target)) return;
      change(disconnect(graph, selectedEdge.id));
      setSelection(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editable, selectedEdge, graph, change]);

  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      dirty && currentLocation.pathname !== nextLocation.pathname,
  );

  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const start = graph.nodes.find(node => node.type === 'start');
  const fields = start ? startFields(start.config) : [];
  const keys = fields.map(field => (typeof field.key === 'string' ? field.key : ''));
  const keysOk = keys.every((_, index) => fieldKeyError(keys, index) === undefined);
  const staffKeys = fields
    .filter(
      field =>
        field.type === 'staff' &&
        (field.staffFilter as { kind?: unknown } | undefined)?.kind === 'checker',
    )
    .map(field => (typeof field.key === 'string' ? field.key : ''));
  const bad = new Set((issues ?? []).flatMap(issue => (issue.nodeId ? [issue.nodeId] : [])));
  const status = versionStatus(version.status);
  const stage = () => document.querySelector('.wf-svg')?.getBoundingClientRect();
  const zoom = (factor: number) => {
    const box = stage();
    if (box && view) setView(zoomAt(view, { x: box.width / 2, y: box.height / 2 }, factor));
  };

  function add(type: NodeType) {
    const box = stage();
    const at =
      box && view
        ? {
            x: (box.width / 2 - view.tx) / view.scale - 84,
            y: (box.height / 2 - view.ty) / view.scale - 30,
          }
        : { x: 100, y: 100 };
    const next = addNode(graph, type, freeSpot(graph, at));
    change(next);
    const made = next.nodes.at(-1);
    if (made && next !== graph) setSelection({ kind: 'node', id: made.id });
  }

  const busy = run.isPending;
  return (
    <>
      <PageHead
        title={
          <>
            <Link to={`/workflow/builder/${version.definitionId}/versions`} aria-label="Phiên bản">
              <Icon name="chevron-left" size={22} />
            </Link>{' '}
            {version.workflowName}
          </>
        }
      >
        <Tag tone={status.tone} data-testid="version-status">
          v{version.version} · {status.label}
          {dirty ? ' · chưa lưu' : ''}
        </Tag>
        {editable && (
          <>
            <button
              type="button"
              className="secondary"
              disabled={busy || !keysOk}
              onClick={() => run.mutate('check')}
            >
              Kiểm tra
            </button>
            <button
              type="button"
              className="secondary"
              disabled={busy || !keysOk || !dirty}
              onClick={() => run.mutate('save')}
            >
              Lưu nháp
            </button>
            <button type="button" disabled={busy || !keysOk} onClick={() => run.mutate('publish')}>
              Publish
            </button>
          </>
        )}
      </PageHead>
      <ErrorBanner error={run.error ?? actions.error} />
      {blocker.state === 'blocked' && (
        <div className="wf-backdrop">
          <div className="panel wf-dialog" role="alertdialog" aria-label="Thay đổi chưa lưu">
            <h2>Thay đổi chưa lưu</h2>
            <div className="row">
              <button type="button" onClick={() => blocker.reset()}>
                Ở lại
              </button>
              <button type="button" className="chip danger" onClick={() => blocker.proceed()}>
                Rời trang
              </button>
            </div>
          </div>
        </div>
      )}
      <div className={editable ? 'wf-builder' : 'wf-builder ro'}>
        {editable && (
          <div className="wf-palette">
            {PALETTE.map(([type, label]) => (
              <button
                key={type}
                type="button"
                className="secondary"
                disabled={busy}
                onClick={() => add(type)}
              >
                <Icon name="plus" size={16} /> {label}
              </button>
            ))}
          </div>
        )}
        <div className="wf-stage">
          <GraphCanvas
            graph={graph}
            editable={editable && !busy}
            selection={selection}
            bad={bad}
            onSelect={setSelection}
            onChange={change}
            view={view}
            onView={setView}
          />
          <div className="wf-zoom">
            <button type="button" className="chip" aria-label="Phóng to" onClick={() => zoom(1.2)}>
              +
            </button>
            <button
              type="button"
              className="chip"
              aria-label="Thu nhỏ"
              onClick={() => zoom(1 / 1.2)}
            >
              −
            </button>
            <button
              type="button"
              className="chip"
              onClick={() => {
                const box = stage();
                if (box) setView(fitView(graph, { w: box.width, h: box.height }));
              }}
            >
              Vừa khung
            </button>
          </div>
        </div>
        <aside className="wf-side">
          {issues !== null &&
            (issues.length === 0 ? (
              <Tag tone="ok" data-testid="check-ok">
                Hợp lệ
              </Tag>
            ) : (
              <ul className="wf-issues" data-testid="issues">
                {issues.map((issue, index) => {
                  const node = graph.nodes.find(item => item.id === issue.nodeId);
                  return (
                    <li key={`${issue.code}-${issue.nodeId ?? ''}-${index}`}>
                      <button
                        type="button"
                        onClick={() => node && setSelection({ kind: 'node', id: node.id })}
                      >
                        {node ? `${node.label}: ` : ''}
                        {issueLabel(issue.code)}
                      </button>
                    </li>
                  );
                })}
              </ul>
            ))}
          {selectedNode && (
            <NodePanel
              key={selectedNode.id}
              node={selectedNode}
              staffKeys={staffKeys}
              actions={actions.data ?? []}
              editable={editable && !busy}
              onChange={patch => change(updateNode(graph, selectedNode.id, patch))}
              onRemove={() => {
                change(removeNode(graph, selectedNode.id));
                setSelection(null);
              }}
            />
          )}
          {selectedEdge && editable && (
            <div className="row">
              <button
                type="button"
                className="chip danger"
                disabled={busy}
                onClick={() => {
                  change(disconnect(graph, selectedEdge.id));
                  setSelection(null);
                }}
              >
                Xóa cạnh
              </button>
            </div>
          )}
        </aside>
      </div>
    </>
  );
}

/** `/workflow/builder/versions/:versionId`: one version on the canvas; only a draft can be edited. */
export function CanvasPage() {
  const { versionId = '' } = useParams();
  const api = useApi();
  const version = useQuery({
    queryKey: ['workflow', 'admin', 'version', versionId],
    // The editor owns the graph from the first answer on: a refetch must not replace unsaved work.
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    gcTime: 0,
    queryFn: () =>
      call(api.GET('/v1/admin/workflow-versions/{id}', { params: { path: { id: versionId } } })),
  });
  if (version.data) {
    return (
      <Editor
        key={`${version.data.id}:${version.data.status}`}
        version={version.data}
        reload={version.refetch}
      />
    );
  }
  if (version.error) return <ErrorBanner error={version.error} />;
  return <p aria-busy="true">Đang tải…</p>;
}
