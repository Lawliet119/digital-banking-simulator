import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Fragment, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { call } from '../../api/client';
import { useApi } from '../../auth/AuthProvider';
import { ErrorBanner } from '../../components/ErrorBanner';
import { PageHead, Tag } from '../../components/ui';
import { formatDateTime } from '../../lib/dates';
import { noteMissing, taskStatus } from '../../lib/workflow';
import { FieldValue } from './FieldValue';
import { TaskReview } from './TaskReview';
import { TransferFacts } from './TransferFacts';
import { useStaffMe } from './useStaffMe';
import { useWorkflowForm, WorkflowFields } from './WorkflowFields';

/** `/workflow/tasks/:id`: what I am asked to approve, who it is for (name masked), and the decision. */
export function TaskPage() {
  const { id = '' } = useParams();
  const api = useApi();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [note, setNote] = useState('');
  const task = useQuery({
    queryKey: ['workflow', 'task', id],
    queryFn: () => call(api.GET('/v1/workflow-tasks/{id}', { params: { path: { id } } })),
  });
  const [typed, setTyped] = useState<Record<string, string>>({});
  const data = task.data;
  const toFill = data?.form ?? [];
  const form = useWorkflowForm(toFill, typed, {
    known: Object.fromEntries((data?.fields ?? []).map(field => [field.key, field.value])),
    account: data?.account?.accountNumber,
  });
  const decide = useMutation({
    mutationFn: (decision: 'approved' | 'rejected') =>
      call(
        api.POST('/v1/workflow-tasks/{id}/decide', {
          params: { path: { id } },
          body: {
            decision,
            note: note.trim() || undefined,
            // A rejection asks for nothing, so what was half typed is not sent with it.
            input: decision === 'approved' && toFill.length > 0 ? form.input() : undefined,
          },
        }),
      ),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['workflow'] });
      void navigate('/workflow/tasks');
    },
  });
  const status = data ? taskStatus(data) : undefined;
  const open = data?.status === 'OPEN';
  const me = useStaffMe();
  // A suspected scam is handed to the lock workflow that exists; only a maker may start that one.
  const suspected =
    data?.transfer?.fraudRiskLevel ||
    data?.fields.some(field => field.key === 'reason' && field.value === 'SCAM_SUSPECTED');
  const lockable =
    open && suspected && me.data?.kind === 'maker' && data?.transfer?.recipientAccountNumber;
  return (
    <>
      <PageHead
        title={
          <span className="row">
            {data?.title ?? 'Task'}
            {status && <Tag tone={status.tone}>{status.label}</Tag>}
          </span>
        }
      />
      <ErrorBanner error={task.error ?? decide.error} />
      {data && (
        <div className="split">
          <section className="panel">
            <h2>Thông tin yêu cầu</h2>
            <dl className="facts">
              <Fragment>
                <dt>Workflow</dt>
                <dd>{data.workflowName}</dd>
              </Fragment>
              <Fragment>
                <dt>Người gửi</dt>
                <dd>{data.startedBy ?? 'Khách hàng'}</dd>
              </Fragment>
              {data.account && (
                <>
                  <Fragment>
                    <dt>Số tài khoản</dt>
                    <dd className="mono">{data.account.accountNumber}</dd>
                  </Fragment>
                  <Fragment>
                    <dt>Chủ tài khoản</dt>
                    <dd data-testid="task-owner">{data.account.ownerName ?? '–'}</dd>
                  </Fragment>
                </>
              )}
              {data.fields
                .filter(field => !['account_number', 'transfer_ref'].includes(field.type))
                .map(field => (
                  <Fragment key={field.key}>
                    <dt>{field.label}</dt>
                    <dd>
                      <FieldValue field={field} />
                    </dd>
                  </Fragment>
                ))}
              {data.transfer && <TransferFacts transfer={data.transfer} />}
              <Fragment>
                <dt>Gửi lúc</dt>
                <dd>{formatDateTime(data.createdAt)}</dd>
              </Fragment>
              {data.note && (
                <Fragment>
                  <dt>Ghi chú của bạn</dt>
                  <dd>{data.note}</dd>
                </Fragment>
              )}
            </dl>
            {lockable && (
              <Link
                className="button secondary"
                to={`/workflow/start/fraud-review?accountNumber=${lockable}`}
              >
                Khóa xem xét người nhận
              </Link>
            )}
            {data.history.length > 0 && (
              <>
                <h2>Các bước trước</h2>
                <dl className="facts">
                  {data.history.map(step => (
                    <Fragment key={step.at}>
                      <dt>
                        {step.title} · {step.answer}
                      </dt>
                      <dd>
                        {step.note && <div>{step.note}</div>}
                        <small className="muted">
                          {step.by} · {formatDateTime(step.at)}
                        </small>
                      </dd>
                    </Fragment>
                  ))}
                </dl>
              </>
            )}
          </section>
          <section className="panel col">
            {open ? (
              <>
                <h2>{toFill.length > 0 ? 'Điền thông tin' : 'Quyết định'}</h2>
                <WorkflowFields
                  form={form}
                  onChange={(key, value) => setTyped(current => ({ ...current, [key]: value }))}
                />
                <div className="field">
                  <label htmlFor="task-note">Ghi chú</label>
                  <textarea
                    id="task-note"
                    value={note}
                    maxLength={500}
                    rows={4}
                    onChange={event => setNote(event.target.value)}
                  />
                </div>
                <div className="row">
                  <button
                    type="button"
                    disabled={
                      decide.isPending ||
                      form.uploading ||
                      form.miscounted ||
                      noteMissing(data, 'approved', note)
                    }
                    onClick={() => {
                      if (form.check()) decide.mutate('approved');
                    }}
                  >
                    {data.approveLabel ?? (toFill.length > 0 ? 'Hoàn tất' : 'Duyệt')}
                  </button>
                  {data.canReject && (
                    <button
                      type="button"
                      className="chip"
                      disabled={decide.isPending || noteMissing(data, 'rejected', note)}
                      onClick={() => decide.mutate('rejected')}
                    >
                      {data.rejectLabel ?? 'Từ chối'}
                    </button>
                  )}
                </div>
              </>
            ) : (
              <p className="muted">{data.decidedAt ? formatDateTime(data.decidedAt) : ''}</p>
            )}
          </section>
        </div>
      )}
      {data?.review && <TaskReview review={data.review} />}
      <p>
        <Link to="/workflow/tasks">← My Tasks</Link>
      </p>
    </>
  );
}
