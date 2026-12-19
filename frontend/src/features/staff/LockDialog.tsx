import { useEffect, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate } from 'react-router';
import { ErrorBanner } from '../../components/ErrorBanner';
import { lockPrefill, type LockSeed } from '../../lib/lock-prefill';
import { useStartRun } from '../workflow/useStartRun';
import { WorkflowFields } from '../workflow/WorkflowFields';

/** The start form of `fraud-review`, over the screen the maker is on. */
export function LockDialog({
  seed,
  onClose,
}: {
  seed: LockSeed;
  /** `sent` tells that a run was started, so what the screen shows is out of date. */
  onClose: (sent: boolean) => void;
}) {
  const navigate = useNavigate();
  const { workflow, form, set, submit, sending, error } = useStartRun(
    'fraud-review',
    fields => lockPrefill(fields, seed),
    // One attempt per account: the retry key of one lock must not be sent for another.
    `workflow-start:fraud-review:${seed.accountNumber}`,
  );
  const [started, setStarted] = useState<{ instanceId: string; status: string }>();
  const close = () => onClose(started !== undefined);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !sending) onClose(started !== undefined);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [sending, started, onClose]);

  async function send(event: FormEvent) {
    event.preventDefault();
    const run = await submit();
    if (!run) return;
    // A run that could not lock (already locked, no such account) says why on its own page.
    if (run.status === 'FAILED') void navigate(`/workflow/runs/${run.instanceId}`);
    else setStarted(run);
  }

  const title = workflow?.name ?? 'Khóa tài khoản';
  return createPortal(
    <div className="pin-backdrop">
      <div className="pin-modal lock-modal" role="dialog" aria-modal="true" aria-label={title}>
        <h2>{title}</h2>
        {started ? (
          <>
            <p role="status" className="notice">
              {started.status === 'WAITING' ? 'Đã gửi, chờ checker' : 'Đã gửi'}
            </p>
            <div className="row">
              <Link to={`/workflow/runs/${started.instanceId}`} className="button secondary grow">
                Xem lượt chạy
              </Link>
              <button type="button" onClick={close}>
                Đóng
              </button>
            </div>
          </>
        ) : (
          <form className="col" onSubmit={event => void send(event)}>
            <ErrorBanner error={error} />
            {workflow && <WorkflowFields form={form} title="Thông tin yêu cầu" onChange={set} />}
            <div className="row">
              <button type="submit" className="grow" disabled={sending || form.uploading}>
                Gửi
              </button>
              <button type="button" className="secondary" onClick={close} disabled={sending}>
                Hủy
              </button>
            </div>
          </form>
        )}
      </div>
    </div>,
    document.body,
  );
}
