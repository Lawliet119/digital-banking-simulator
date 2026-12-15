import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { call } from '../../api/client';
import { ApiProblem } from '../../api/problem';
import { useApi } from '../../auth/AuthProvider';
import { ErrorBanner } from '../../components/ErrorBanner';
import { PageHead } from '../../components/ui';
import { editableConfig } from '../../lib/risk-config';
import { useLatestRiskConfig } from './RiskConfigPage';

/**
 * `/admin/risk-config/new`: a new version, starting from the one in force. The JSON text is what is
 * sent. The screen checks only that the text is a JSON object; every business rule is the server's,
 * and its 400 messages are shown as they come.
 */
export function RiskConfigNewPage() {
  const latest = useLatestRiskConfig();
  if (latest.isPending) return <p aria-busy="true">Đang tải…</p>;
  if (latest.isError) return <ErrorBanner error={latest.error} />;
  return (
    <ConfigEditor
      initial={latest.data ? JSON.stringify(editableConfig(latest.data.config), null, 2) : '{}'}
    />
  );
}

function ConfigEditor({ initial }: { initial: string }) {
  const api = useApi();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [text, setText] = useState(initial);
  const [parseError, setParseError] = useState<string | undefined>();

  const create = useMutation({
    mutationFn: (config: Record<string, unknown>) =>
      call(api.POST('/v1/admin/risk-config/versions', { body: { config } })),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin', 'risk-config'] });
      void navigate('/admin/risk-config/approvals');
    },
  });

  function submit() {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return setParseError('Không phải JSON hợp lệ.');
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return setParseError('Cấu hình phải là một object JSON.');
    }
    setParseError(undefined);
    create.mutate(parsed as Record<string, unknown>);
  }

  const fieldErrors = create.error instanceof ApiProblem ? create.error.errors : [];

  return (
    <>
      <PageHead title="Tạo phiên bản cấu hình mới">
        <Link to="/admin/risk-config" className="button secondary">
          Hủy
        </Link>
        <button type="button" disabled={create.isPending || !text.trim()} onClick={submit}>
          {create.isPending ? 'Đang gửi…' : 'Gửi duyệt'}
        </button>
      </PageHead>
      <p role="note" className="warning" data-testid="freeze-warning">
        Cần admin khác duyệt mới có hiệu lực. Không tạo mới trong giai đoạn đóng băng cấu hình.
      </p>
      {parseError && (
        <p role="alert" className="error">
          {parseError}
        </p>
      )}
      <ErrorBanner error={create.error} />
      {fieldErrors.length > 0 && (
        <ul className="error" data-testid="config-errors">
          {fieldErrors.map(message => (
            <li key={message}>{message}</li>
          ))}
        </ul>
      )}
      <section className="panel">
        <div className="field">
          <label htmlFor="config">Cấu hình (JSON)</label>
          <textarea
            id="config"
            rows={24}
            className="code"
            spellCheck={false}
            value={text}
            onChange={event => setText(event.target.value)}
          />
        </div>
      </section>
    </>
  );
}
