import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { call } from '../../api/client';
import { useApi } from '../../auth/AuthProvider';
import { ErrorBanner } from '../../components/ErrorBanner';
import { Tag } from '../../components/ui';
import { formatDateTime } from '../../lib/dates';
import { formSections } from '../../lib/form-sections';
import { noteMissing, taskStatus } from '../../lib/workflow';
import { FieldCells } from './FieldCells';
import { RunProgress } from './RunProgress';
import { ReadField, Section, TaskShell } from './TaskLayout';
import { TaskReview } from './TaskReview';
import { TransferFacts } from './TransferFacts';
import { useStaffMe } from './useStaffMe';
import { useWorkflowForm, WorkflowFields } from './WorkflowFields';

/** `/workflow/tasks/:id`: what I am asked to approve, who it is for (name masked), and the decision. */
export function TaskPage() {
  const { id = '' } = useParams();
  const api = useApi();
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
      // The page stays: it now shows what was sent, and where the run went.
      await queryClient.invalidateQueries({ queryKey: ['workflow'] });
      window.scrollTo(0, 0);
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
  // A maker's step is work, not a decision: it asks for a note only where the graph requires one.
  const noted =
    data && (toFill.length === 0 || data.requireNote || data.requireApproveNote) ? data : undefined;
  const filled = new Set(data?.history.flatMap(step => step.fields.map(field => field.key)));
  const request = (data?.fields ?? []).filter(
    field => !['account_number', 'transfer_ref'].includes(field.type) && !filled.has(field.key),
  );
  return (
    <TaskShell
      back={{ to: '/workflow/tasks', label: 'Quay lại' }}
      title={data?.title ?? 'Task'}
      meta={
        <>
          {status && <Tag tone={status.tone}>{status.label}</Tag>}
          <span className="muted">{data?.workflowName}</span>
        </>
      }
      progress={data && !open && <RunProgress steps={data.progress} />}
      actions={
        data &&
        (open ? (
          <>
            {data.canReject && (
              <button
                type="button"
                className="secondary"
                disabled={decide.isPending || noteMissing(data, 'rejected', note)}
                onClick={() => decide.mutate('rejected')}
              >
                {data.rejectLabel ?? 'Từ chối'}
              </button>
            )}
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
          </>
        ) : (
          <Link className="button secondary" to="/workflow/tasks">
            Về My Tasks
          </Link>
        ))
      }
    >
      <ErrorBanner error={task.error ?? decide.error} />
      {data && (
        <>
          <Section title="Thông tin yêu cầu">
            <ReadField label="Người gửi">{data.startedBy ?? 'Khách hàng'}</ReadField>
            <ReadField label="Gửi lúc">{formatDateTime(data.createdAt)}</ReadField>
            {data.account && (
              <>
                <ReadField label="Số tài khoản" mono>
                  {data.account.accountNumber}
                </ReadField>
                <ReadField label="Chủ tài khoản" testId="task-owner">
                  {data.account.ownerName ?? '–'}
                </ReadField>
              </>
            )}
            <FieldCells fields={request} />
          </Section>
          {data.transfer && (
            <Section title="Giao dịch">
              <TransferFacts transfer={data.transfer} />
              {lockable && (
                <div className="tf-full">
                  <Link
                    className="button secondary"
                    to={`/workflow/start/fraud-review?accountNumber=${lockable}`}
                  >
                    Khóa xem xét người nhận
                  </Link>
                </div>
              )}
            </Section>
          )}
          {data.history.map(step => {
            // A step that filled more than one block is read back under the same headings.
            const groups = formSections(step.fields, step.fields, step.title);
            if (groups.length === 0) groups.push({ title: step.title, fields: [] });
            return groups.map((group, index) => (
              <Section
                key={`${step.at}-${group.title}`}
                title={group.title}
                aside={index === 0 ? `${step.by} · ${formatDateTime(step.at)}` : undefined}
              >
                <FieldCells fields={group.fields} />
                {step.fields.length === 0 && <ReadField label="Kết quả">{step.answer}</ReadField>}
                {step.note && <ReadField label="Ghi chú">{step.note}</ReadField>}
              </Section>
            ));
          })}
          {data.review && <TaskReview review={data.review} />}
          {open && (
            <WorkflowFields
              form={form}
              title={data.title}
              onChange={(key, value) => setTyped(current => ({ ...current, [key]: value }))}
              extra={
                noted && (
                  <div
                    className={
                      noted.requireNote || noted.requireApproveNote
                        ? 'field tf-full tf-required'
                        : 'field tf-full'
                    }
                  >
                    <label htmlFor="task-note">Ghi chú</label>
                    <textarea
                      id="task-note"
                      value={note}
                      maxLength={500}
                      rows={3}
                      onChange={event => setNote(event.target.value)}
                    />
                  </div>
                )
              }
            />
          )}
        </>
      )}
    </TaskShell>
  );
}
