import type { Schemas } from '../../api/client';
import { Tag } from '../../components/ui';
import { formatDateTime } from '../../lib/dates';
import { TypeIcon } from './builder/icons';

type Step = Schemas['ProgressStepDto'];

function Mark({ d, size }: { d: string; size: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={d} />
    </svg>
  );
}

/** The checkpoints of a run from top to bottom: taken, being waited for, and ahead. */
export function RunProgress({ steps }: { steps: Step[] }) {
  return (
    <aside className="tf-track">
      <div className="tf-track-card">
        <h2>Tiến độ</h2>
        <ol aria-label="Tiến độ">
          {steps.map(step => (
            <li key={step.nodeId} className={step.state} data-testid="progress-step">
              <span className={`tf-dot wf-${step.type}`}>
                <TypeIcon type={step.type} size={19} />
                {step.state === 'done' && (
                  <i className="tf-tick">
                    <Mark d="M5 12.5 10 17.5 19 7.5" size={11} />
                  </i>
                )}
              </span>
              <div>
                <b>{step.label}</b>
                {step.state !== 'pending' && (
                  <small>{step.by ?? (step.type === 'start' ? 'Khách hàng' : '')}</small>
                )}
                {step.at && <small>{formatDateTime(step.at)}</small>}
                {step.state === 'current' && <Tag tone="warn">Đang chờ</Tag>}
                {step.state === 'failed' && <Tag tone="bad">Lỗi</Tag>}
              </div>
              <span className="tf-down">
                <Mark d="M12 3v17M6 14l6 6 6-6" size={26} />
              </span>
            </li>
          ))}
        </ol>
      </div>
    </aside>
  );
}
