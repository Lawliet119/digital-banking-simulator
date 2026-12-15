import type { Schemas } from '../../api/client';
import { formatDateTime } from '../../lib/dates';
import { outcomeLabel } from '../../lib/workflow';

type Step = Schemas['StepDto'];

/** The steps a run went through, oldest first; a failed step carries its error text instead of the outcome. */
export function Timeline({
  steps,
  waitingFor,
  failure,
}: {
  steps: Step[];
  /** The person a waiting run is waiting for. */
  waitingFor?: string;
  failure?: (code: string) => string;
}) {
  return (
    <ul className="timeline" aria-label="Dòng thời gian">
      {steps.map((step, index) => {
        const waiting = step.outcome === 'waiting';
        const failed = step.errorCode !== null;
        const detail = failed
          ? (failure?.(step.errorCode as string) ?? step.errorCode)
          : waiting
            ? (waitingFor ?? outcomeLabel(step.outcome))
            : outcomeLabel(step.outcome);
        return (
          <li key={`${step.nodeId}-${index}`} data-testid="timeline-step">
            <span className={`dot ${failed ? 'bad' : waiting ? 'warn' : 'ok'}`} aria-hidden="true">
              {failed ? '!' : waiting ? '…' : '✓'}
            </span>
            <div className="grow">
              <b>{step.nodeLabel}</b>
              {detail && <div className="muted">{detail}</div>}
            </div>
            <span className="muted">{formatDateTime(step.at)}</span>
          </li>
        );
      })}
    </ul>
  );
}
