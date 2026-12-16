import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useBlocker, useParams } from 'react-router';
import { call, type Schemas } from '../../../api/client';
import { ApiProblem } from '../../../api/problem';
import { useApi } from '../../../auth/AuthProvider';
import { ErrorBanner } from '../../../components/ErrorBanner';
import { Tag } from '../../../components/ui';
import {
  addNode,
  disconnect,
  fieldKeyError,
  fitView,
  freeSpot,
  issueLabel,
  layout,
  record,
  redo,
  removeNode,
  startHistory,
  undo,
  updateNode,
  zoomAt,
  type Graph,
  type NodeType,
  type Point,
  type View,
} from '../../../lib/workflow-graph';
import { DRAG_TYPE, GraphCanvas, type Selection } from './GraphCanvas';
import { TYPE_NAME, ToolIcon, TypeIcon } from './icons';
import { NodePanel, StartEditor, startFields } from './NodePanel';
import { versionStatus } from './status';

type Version = Schemas['VersionDetailDto'];
type Issue = { code: string; nodeId?: string };

const PALETTE: [string, NodeType[]][] = [
  ['FLOW', ['start', 'guard', 'end']],
  ['STEPS', ['human', 'api']],
];

function isTyping(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && target.closest('input, select, textarea') !== null;
}

function Editor({ version, reload }: { version: Version; reload: () => Promise<unknown> }) {
  const api = useApi();
  const queries = useQueryClient();
  const id = version.id;
  const editable = version.status === 'draft';
  const [history, setHistory] = useState(() => startHistory(version.graph as unknown as Graph));
  const graph = history.present;
  // The graph as the server has it: what is on screen is unsaved while the two differ.
  const [saved, setSaved] = useState(() => JSON.stringify(version.graph));
  // What the server held when we last read or wrote it: a save or a publish over anything else is refused.
  const [revision, setRevision] = useState(version.revision);
  const [selection, setSelection] = useState<Selection>(null);
  const [issues, setIssues] = useState<Issue[] | null>(null);
  const [view, setView] = useState<View | null>(null);
  const [tab, setTab] = useState<'steps' | 'fields'>('steps');
  const [search, setSearch] = useState('');
  // Field cards keep what is being typed; after an undo or a redo they must read the graph again.
  const [epoch, setEpoch] = useState(0);
  const stageRef = useRef<HTMLDivElement>(null);
  const dirty = editable && JSON.stringify(graph) !== saved;

  const actions = useQuery({
    queryKey: ['workflow', 'admin', 'actions'],
    queryFn: () => call(api.GET('/v1/admin/workflow-actions')),
  });

  const change = useCallback((next: Graph, tag?: string) => {
    setHistory(current => record(current, next, tag));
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
  const stage = () => stageRef.current?.getBoundingClientRect();
  const zoom = (factor: number) => {
    const box = stage();
    if (box && view) setView(zoomAt(view, { x: box.width / 2, y: box.height / 2 }, factor));
  };
  const fit = (target: Graph) => {
    const box = stage();
    if (box) setView(fitView(target, { w: box.width, h: box.height }));
  };

  function add(type: NodeType, where?: Point) {
    const box = stage();
    const at =
      where ??
      (box && view
        ? {
            x: (box.width / 2 - view.tx) / view.scale - 90,
            y: (box.height / 2 - view.ty) / view.scale - 57,
          }
        : { x: 100, y: 100 });
    const next = addNode(graph, type, freeSpot(graph, at));
    if (next === graph) return;
    change(next);
    const made = next.nodes.at(-1);
    if (made) setSelection({ kind: 'node', id: made.id });
  }

  function travel(step: typeof undo) {
    setHistory(current => step(current));
    setIssues(null);
    setSelection(null);
    setEpoch(value => value + 1);
  }

  function removeSelected() {
    if (selectedNode) change(removeNode(graph, selectedNode.id));
    else if (selectedEdge) change(disconnect(graph, selectedEdge.id));
    setSelection(null);
  }

  const busy = run.isPending;
  const canEdit = editable && !busy;
  const needle = search.trim().toLowerCase();
  const sideOpen = issues !== null || selectedNode !== undefined || selectedEdge !== undefined;
  return (
    <div className="wf-page">
      <div className="wf-top">
        <Link className="wf-back" to={`/workflow/builder/${version.definitionId}/versions`}>
          ← Phiên bản
        </Link>
        <h1>{version.workflowName}</h1>
        <Tag tone={status.tone} data-testid="version-status">
          v{version.version} · {status.label}
          {dirty ? ' · chưa lưu' : ''}
        </Tag>
        <span className="grow" />
        {editable && (
          <>
            <button
              type="button"
              className="wf-btn"
              disabled={busy || !keysOk}
              onClick={() => {
                setTab('steps');
                run.mutate('check');
              }}
            >
              <ToolIcon name="check" size={17} /> Kiểm tra
            </button>
            <button
              type="button"
              className="wf-btn"
              disabled={busy || !keysOk || !dirty}
              onClick={() => run.mutate('save')}
            >
              <ToolIcon name="save" size={17} /> Lưu nháp
            </button>
            <button
              type="button"
              className="wf-btn primary"
              disabled={busy || !keysOk}
              onClick={() => {
                setTab('steps');
                run.mutate('publish');
              }}
            >
              <ToolIcon name="publish" size={17} /> Publish
            </button>
          </>
        )}
      </div>
      <div className="wf-tabs" role="tablist">
        {(
          [
            ['steps', 'Steps'],
            ['fields', 'Fields'],
          ] as const
        ).map(([name, label]) => (
          <button
            key={name}
            type="button"
            role="tab"
            aria-selected={tab === name}
            className={[tab === name ? 'on' : '', name === 'fields' && !keysOk ? 'bad' : ''].join(
              ' ',
            )}
            onClick={() => setTab(name)}
          >
            {label}
          </button>
        ))}
      </div>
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
      {tab === 'fields' ? (
        <fieldset className="wf-fields" disabled={!canEdit} data-testid="fields">
          {start && (
            <StartEditor
              key={epoch}
              config={start.config}
              onChange={config => change(updateNode(graph, start.id, { config }), 'fields')}
            />
          )}
        </fieldset>
      ) : (
        <div className="wf-work">
          {editable && (
            <div className="wf-palette">
              <h2>STEPS</h2>
              <label className="wf-search">
                <ToolIcon name="search" size={17} />
                <input
                  type="search"
                  placeholder="Tìm bước…"
                  aria-label="Tìm bước"
                  value={search}
                  onChange={event => setSearch(event.target.value)}
                />
              </label>
              {PALETTE.map(([group, types]) => {
                const items = types.filter(type => TYPE_NAME[type].toLowerCase().includes(needle));
                if (items.length === 0) return null;
                return (
                  <div key={group} className="wf-group">
                    <h3>{group}</h3>
                    {items.map(type => {
                      const taken = type === 'start' && start !== undefined;
                      return (
                        <button
                          key={type}
                          type="button"
                          className={`wf-step wf-${type}`}
                          disabled={busy || taken}
                          draggable={!busy && !taken}
                          onDragStart={event => {
                            event.dataTransfer.setData(DRAG_TYPE, type);
                            event.dataTransfer.effectAllowed = 'copy';
                          }}
                          onClick={() => add(type)}
                        >
                          <span className="tile">
                            <TypeIcon type={type} size={19} />
                          </span>
                          {TYPE_NAME[type]}
                        </button>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          )}
          <div className="wf-stage" ref={stageRef}>
            <GraphCanvas
              graph={graph}
              editable={canEdit}
              selection={selection}
              bad={bad}
              onSelect={setSelection}
              onChange={change}
              onDropType={add}
              view={view}
              onView={setView}
              showMap={!sideOpen}
            />
            <div className="wf-bar">
              {editable && (
                <>
                  <button
                    type="button"
                    aria-label="Hoàn tác"
                    title="Hoàn tác"
                    disabled={busy || history.past.length === 0}
                    onClick={() => travel(undo)}
                  >
                    <ToolIcon name="undo" />
                  </button>
                  <button
                    type="button"
                    aria-label="Làm lại"
                    title="Làm lại"
                    disabled={busy || history.future.length === 0}
                    onClick={() => travel(redo)}
                  >
                    <ToolIcon name="redo" />
                  </button>
                  <i />
                </>
              )}
              <button
                type="button"
                aria-label="Thu nhỏ"
                title="Thu nhỏ"
                onClick={() => zoom(1 / 1.2)}
              >
                <ToolIcon name="minus" />
              </button>
              <span className="pct">{Math.round((view?.scale ?? 1) * 100)}%</span>
              <button
                type="button"
                aria-label="Phóng to"
                title="Phóng to"
                onClick={() => zoom(1.2)}
              >
                <ToolIcon name="plus" />
              </button>
              <i />
              <button
                type="button"
                aria-label="Vừa khung"
                title="Vừa khung"
                onClick={() => fit(graph)}
              >
                <ToolIcon name="fit" />
              </button>
              {editable && (
                <>
                  <button
                    type="button"
                    aria-label="Tự sắp xếp"
                    title="Tự sắp xếp"
                    disabled={busy}
                    onClick={() => {
                      const next = layout(graph);
                      change(next);
                      fit(next);
                    }}
                  >
                    <ToolIcon name="layout" />
                  </button>
                  <i />
                  <button
                    type="button"
                    aria-label="Xóa"
                    title="Xóa"
                    disabled={
                      busy || (!selectedEdge && (!selectedNode || selectedNode.type === 'start'))
                    }
                    onClick={removeSelected}
                  >
                    <ToolIcon name="trash" />
                  </button>
                </>
              )}
            </div>
          </div>
          {sideOpen && (
            <aside className="wf-side">
              <header>
                {selectedNode ? (
                  <>
                    <span className={`tile wf-${selectedNode.type}`}>
                      <TypeIcon type={selectedNode.type} size={19} />
                    </span>
                    <div>
                      <small>{TYPE_NAME[selectedNode.type].toUpperCase()}</small>
                      <b>{selectedNode.label}</b>
                    </div>
                  </>
                ) : (
                  <div>
                    <small>{selectedEdge ? 'CẠNH' : 'KIỂM TRA'}</small>
                    <b>
                      {selectedEdge
                        ? `${selectedEdge.from} → ${selectedEdge.to}`
                        : issues?.length
                          ? `${issues.length} lỗi`
                          : 'Không có lỗi'}
                    </b>
                  </div>
                )}
                <button
                  type="button"
                  className="close"
                  aria-label="Đóng"
                  onClick={() => {
                    setSelection(null);
                    setIssues(null);
                  }}
                >
                  ×
                </button>
              </header>
              <div className="wf-form">
                {issues !== null &&
                  (issues.length === 0 ? (
                    <div>
                      <Tag tone="ok" data-testid="check-ok">
                        Hợp lệ
                      </Tag>
                    </div>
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
                    key={`${selectedNode.id}:${epoch}`}
                    node={selectedNode}
                    staffKeys={staffKeys}
                    actions={actions.data ?? []}
                    editable={canEdit}
                    onChange={patch =>
                      change(updateNode(graph, selectedNode.id, patch), `edit:${selectedNode.id}`)
                    }
                    onRemove={removeSelected}
                  />
                )}
                {selectedEdge && editable && (
                  <div>
                    <button
                      type="button"
                      className="wf-danger"
                      disabled={busy}
                      onClick={removeSelected}
                    >
                      Xóa cạnh
                    </button>
                  </div>
                )}
              </div>
            </aside>
          )}
        </div>
      )}
    </div>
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
