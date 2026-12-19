import type { FormEventHandler, ReactNode } from 'react';
import { Link } from 'react-router';
import { Icon } from '../../components/Icon';

/**
 * The full-width page of a workflow: a title bar, the blocks of the form (beside the progress of the run
 * once there is one) and the buttons, which stay at the bottom of the window.
 */
export function TaskShell({
  back,
  title,
  meta,
  progress,
  actions,
  onSubmit,
  children,
}: {
  back: { to: string; label: string };
  title: ReactNode;
  meta?: ReactNode;
  progress?: ReactNode;
  actions?: ReactNode;
  /** Makes the page a form. */
  onSubmit?: FormEventHandler<HTMLFormElement>;
  children: ReactNode;
}) {
  const body = (
    <>
      <header className="tf-bar">
        <Link to={back.to} className="tf-back" aria-label={back.label}>
          <Icon name="chevron-left" size={22} />
        </Link>
        <h1>{title}</h1>
        {meta}
      </header>
      <div className="tf-columns">
        {progress}
        <div className="tf-content">{children}</div>
      </div>
      {actions && <div className="tf-actions">{actions}</div>}
    </>
  );
  return onSubmit ? (
    <form className="tf-page" onSubmit={onSubmit} noValidate>
      {body}
    </form>
  ) : (
    <div className="tf-page">{body}</div>
  );
}

/** One collapsible block of the form; its children are cells of a two-column grid. */
export function Section({
  title,
  aside,
  children,
}: {
  title: string;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <details className="tf-section" open>
      <summary>
        <h2>{title}</h2>
        {aside && <span className="muted">{aside}</span>}
        <span className="tf-caret">
          <Icon name="chevron-right" size={18} />
        </span>
      </summary>
      <div className="tf-grid">{children}</div>
    </details>
  );
}

/** A value that is only read, boxed like the input it once was. */
export function ReadField({
  label,
  full,
  mono,
  testId,
  children,
}: {
  label: string;
  full?: boolean;
  mono?: boolean;
  testId?: string;
  children: ReactNode;
}) {
  return (
    <div className={full ? 'tf-read tf-full' : 'tf-read'}>
      <span className="tf-label">{label}</span>
      <div className={mono ? 'tf-box mono' : 'tf-box'} data-testid={testId}>
        {children}
      </div>
    </div>
  );
}
