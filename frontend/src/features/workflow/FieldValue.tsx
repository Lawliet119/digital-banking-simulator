import { useState } from 'react';
import { call, type Schemas } from '../../api/client';
import { useApi } from '../../auth/AuthProvider';
import { fieldDisplay } from '../../lib/workflow';
import { CashCount } from './CashCount';

/**
 * The value of one field of a run. A file is a button: the bytes need the bearer token, so they are
 * fetched and handed to the browser as a blob rather than linked to.
 */
export function FieldValue({ field }: { field: Schemas['FieldValueDto'] }) {
  const api = useApi();
  const [failed, setFailed] = useState(false);
  const { fileId } = field;
  if (field.type === 'cash_count') return <CashCount label={field.label} value={field.value} />;
  if (field.type !== 'file' || !fileId) return <>{fieldDisplay(field)}</>;

  async function download(id: string) {
    setFailed(false);
    try {
      const blob = await call(
        api.GET('/v1/workflow-files/{id}', { params: { path: { id } }, parseAs: 'blob' }),
      );
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = field.value;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch {
      setFailed(true);
    }
  }

  return (
    <>
      <button type="button" className="chip" onClick={() => void download(fileId)}>
        {field.value}
      </button>
      {failed && (
        <small className="field-error" role="alert">
          Không tải được tệp
        </small>
      )}
    </>
  );
}
