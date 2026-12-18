import { useId, useState } from 'react';
import { call } from '../../api/client';
import { ApiProblem } from '../../api/problem';
import { useApi } from '../../auth/AuthProvider';
import { fileError } from '../../lib/workflow';

/** A `file` field of a start form: the file is uploaded when it is picked, the form holds its id. */
export function FileInput({
  label,
  error,
  onChange,
  onBusy,
  path = '/v1/workflow-files',
}: {
  label: string;
  error?: string;
  onChange: (fileId: string) => void;
  onBusy: (busy: boolean) => void;
  /** Customers upload through a route of their own (ADR-28). */
  path?: '/v1/workflow-files' | '/v1/dispute-files';
}) {
  const api = useApi();
  const id = useId();
  const [problem, setProblem] = useState<string>();

  async function pick(file: File | undefined) {
    onChange('');
    setProblem(file && fileError(file));
    if (!file || fileError(file)) return;
    onBusy(true);
    try {
      const uploaded = await call(
        api.POST(path, {
          body: { file: file as unknown as string },
          bodySerializer: () => {
            const form = new FormData();
            form.append('file', file);
            return form;
          },
        }),
      );
      onChange(uploaded.id);
    } catch (caught) {
      setProblem(caught instanceof ApiProblem ? caught.message : 'Không tải được tệp lên');
    } finally {
      onBusy(false);
    }
  }

  const shown = problem ?? error;
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        type="file"
        accept=".pdf,.png,.jpg,.jpeg,application/pdf,image/png,image/jpeg"
        aria-invalid={shown ? true : undefined}
        aria-describedby={shown ? `${id}-error` : undefined}
        onChange={event => void pick(event.target.files?.[0])}
      />
      {shown && (
        <small id={`${id}-error`} className="field-error">
          {shown}
        </small>
      )}
    </div>
  );
}
