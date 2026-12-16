import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router';
import { call } from '../../../api/client';
import { useApi } from '../../../auth/AuthProvider';
import { ErrorBanner } from '../../../components/ErrorBanner';
import { Field } from '../../../components/Field';
import { Icon } from '../../../components/Icon';
import { PageHead, Tag } from '../../../components/ui';
import { formatDateTime } from '../../../lib/dates';
import { optionLabel } from '../labels';

const ROLES = ['operator', 'auditor', 'admin'] as const;
type Role = (typeof ROLES)[number];

function CreateDialog({ onClose }: { onClose: () => void }) {
  const api = useApi();
  const navigate = useNavigate();
  const queries = useQueryClient();
  const [key, setKey] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [roles, setRoles] = useState<Role[]>([]);
  const [kind, setKind] = useState<'' | 'maker' | 'checker'>('');
  const [touched, setTouched] = useState(false);
  const operatorOnly = roles.length === 1 && roles[0] === 'operator';

  const create = useMutation({
    mutationFn: () =>
      call(
        api.POST('/v1/admin/workflows', {
          body: {
            key,
            name: name.trim(),
            startRoles: roles,
            ...(description.trim() ? { description: description.trim() } : {}),
            ...(operatorOnly && kind ? { startKind: kind } : {}),
          },
        }),
      ),
    onSuccess: made => {
      void queries.invalidateQueries({ queryKey: ['workflow', 'admin'] });
      void navigate(`/workflow/builder/versions/${made.versionId}`);
    },
  });

  const keyError = !/^[a-z0-9][a-z0-9-]{0,62}$/.test(key)
    ? key
      ? 'Chỉ chữ thường, số và dấu -'
      : 'Bắt buộc'
    : undefined;
  const nameError = name.trim() ? undefined : 'Bắt buộc';

  function submit(event: FormEvent) {
    event.preventDefault();
    setTouched(true);
    if (keyError || nameError || roles.length === 0) return;
    create.mutate();
  }

  return (
    <div className="wf-backdrop">
      <form
        className="panel wf-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Tạo workflow"
        onSubmit={submit}
        noValidate
      >
        <h2>Tạo workflow</h2>
        <Field
          label="Mã"
          value={key}
          maxLength={63}
          className="mono"
          autoFocus
          autoComplete="off"
          error={touched || key ? keyError : undefined}
          onChange={event => setKey(event.target.value)}
        />
        <Field
          label="Tên"
          value={name}
          maxLength={120}
          autoComplete="off"
          error={touched ? nameError : undefined}
          onChange={event => setName(event.target.value)}
        />
        <Field
          label="Mô tả"
          value={description}
          maxLength={500}
          autoComplete="off"
          onChange={event => setDescription(event.target.value)}
        />
        <div className="field">
          <span className="label">Ai được start</span>
          <div className="wf-checks">
            {ROLES.map(role => (
              <label key={role} className="wf-check">
                <input
                  type="checkbox"
                  checked={roles.includes(role)}
                  onChange={event =>
                    setRoles(current =>
                      event.target.checked
                        ? [...current, role]
                        : current.filter(other => other !== role),
                    )
                  }
                />
                {optionLabel(role)}
              </label>
            ))}
          </div>
          {touched && roles.length === 0 && <small className="field-error">Bắt buộc</small>}
        </div>
        {operatorOnly && (
          <div className="field">
            <label htmlFor="wf-kind">Loại operator</label>
            <select
              id="wf-kind"
              value={kind}
              onChange={event => setKind(event.target.value as typeof kind)}
            >
              <option value="">Mọi loại</option>
              <option value="maker">Maker</option>
              <option value="checker">Checker</option>
            </select>
          </div>
        )}
        <ErrorBanner error={create.error} />
        <div className="row">
          <button type="submit" disabled={create.isPending}>
            Tạo
          </button>
          <button type="button" className="chip" onClick={onClose}>
            Hủy
          </button>
        </div>
      </form>
    </div>
  );
}

/** `/workflow/builder`: every workflow, and the way to make a new one. */
export function BuilderListPage() {
  const api = useApi();
  const navigate = useNavigate();
  const [creating, setCreating] = useState(false);
  const workflows = useQuery({
    queryKey: ['workflow', 'admin', 'list'],
    queryFn: () => call(api.GET('/v1/admin/workflows')),
  });
  const open = (id: string) => void navigate(`/workflow/builder/${id}/versions`);

  return (
    <>
      <PageHead title="Workflow Builder">
        <button type="button" className="chip" onClick={() => void workflows.refetch()}>
          <Icon name="arrow" size={16} /> Làm mới
        </button>
        <button type="button" onClick={() => setCreating(true)}>
          <Icon name="plus" size={16} /> Tạo workflow
        </button>
      </PageHead>
      <ErrorBanner error={workflows.error} />
      <section className="panel scroll">
        {workflows.data?.length === 0 ? (
          <p className="empty">Chưa có workflow nào.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Tên</th>
                <th>Mã</th>
                <th>Ai được start</th>
                <th>Bản published</th>
                <th>Tạo lúc</th>
              </tr>
            </thead>
            <tbody>
              {(workflows.data ?? []).map(workflow => (
                <tr
                  key={workflow.id}
                  className="click"
                  data-testid="workflow-row"
                  tabIndex={0}
                  onClick={() => open(workflow.id)}
                  onKeyDown={event => {
                    if (event.key === 'Enter') open(workflow.id);
                  }}
                >
                  <td>
                    <b>{workflow.name}</b>
                  </td>
                  <td className="mono">{workflow.key}</td>
                  <td>
                    {workflow.startKind
                      ? optionLabel(workflow.startKind)
                      : workflow.startRoles.map(optionLabel).join(', ')}
                  </td>
                  <td>
                    {workflow.publishedVersion === null ? (
                      <Tag tone="info">Chưa có</Tag>
                    ) : (
                      <Tag tone="ok">v{workflow.publishedVersion}</Tag>
                    )}
                  </td>
                  <td>{formatDateTime(workflow.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      {creating && <CreateDialog onClose={() => setCreating(false)} />}
    </>
  );
}
