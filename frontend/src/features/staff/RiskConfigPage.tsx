import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import { call, type Schemas } from '../../api/client';
import { ApiProblem } from '../../api/problem';
import { useApi } from '../../auth/AuthProvider';
import { ErrorBanner } from '../../components/ErrorBanner';
import { Icon } from '../../components/Icon';
import { PageHead, Progress, Tag } from '../../components/ui';
import { formatDateTime } from '../../lib/dates';
import { formatModelScore } from '../../lib/ml-contribution';
import { readRules, readThresholds } from '../../lib/risk-config';
import { MARK_LABEL, RULE_NAME } from './labels';

/** The newest committed version, or `null` when none exists yet (404). */
export function useLatestRiskConfig() {
  const api = useApi();
  return useQuery({
    queryKey: ['admin', 'risk-config', 'latest'],
    queryFn: async () => {
      try {
        return await call(api.GET('/v1/admin/risk-config'));
      } catch (error) {
        if (error instanceof ApiProblem && error.status === 404) return null;
        throw error;
      }
    },
  });
}

/** `/admin/risk-config`: the version in force and the list of versions. */
export function RiskConfigPage() {
  const api = useApi();
  const latest = useLatestRiskConfig();
  const [shown, setShown] = useState<number | undefined>();
  const versions = useInfiniteQuery({
    queryKey: ['admin', 'risk-config', 'versions'],
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (last: { nextBefore: number | null }) => last.nextBefore ?? undefined,
    queryFn: ({ pageParam }): Promise<Schemas['RiskConfigListDto']> =>
      call(
        api.GET('/v1/admin/risk-config/versions', {
          params: { query: { limit: 20, ...(pageParam ? { before: pageParam } : {}) } },
        }),
      ),
  });
  const one = useQuery({
    queryKey: ['admin', 'risk-config', 'version', shown],
    enabled: shown !== undefined,
    queryFn: () =>
      call(
        api.GET('/v1/admin/risk-config/versions/{version}', {
          params: { path: { version: String(shown ?? 0) } },
        }),
      ),
  });
  const items = versions.data?.pages.flatMap(page => page.items) ?? [];
  const config = latest.data?.config;
  const thresholds = readThresholds(config);
  const mlBlock =
    config && typeof config.ml === 'object' && config.ml !== null
      ? (config.ml as {
          enabled?: unknown;
          shadow?: unknown;
          modelId?: unknown;
          threshold?: unknown;
        })
      : null;
  const delayedBlock =
    config && typeof config.delayedMl === 'object' && config.delayedMl !== null
      ? (config.delayedMl as {
          enabled?: unknown;
          shadow?: unknown;
          modelId?: unknown;
          threshold?: unknown;
        })
      : null;
  const delayedOn = delayedBlock?.enabled === true && typeof delayedBlock.modelId === 'string';
  // Rule set 6 (ML M9): ONE model with a threshold and a role per mark replaces the two blocks above.
  const modelBlock =
    config && typeof config.model === 'object' && config.model !== null
      ? (config.model as {
          enabled?: unknown;
          modelId?: unknown;
          marks?: { hours?: unknown; threshold?: unknown; role?: unknown }[];
        })
      : null;
  const modelOn =
    modelBlock?.enabled === true &&
    typeof modelBlock.modelId === 'string' &&
    Array.isArray(modelBlock.marks);

  return (
    <>
      <PageHead
        title="Cấu hình luật gian lận"
        sub={
          latest.data && (
            <>
              Phiên bản đang hiệu lực:{' '}
              <strong data-testid="latest-version">{latest.data.version}</strong> (
              {formatDateTime(latest.data.createdAt)})
            </>
          )
        }
      >
        <Link to="/admin/risk-config/new" className="button">
          <Icon name="plus" size={18} /> Tạo phiên bản mới
        </Link>
      </PageHead>
      <ErrorBanner error={latest.error} />
      {latest.data === null && <p className="panel">Chưa có phiên bản nào.</p>}
      <div className="split">
        <div className="col">
          <div className="grid tight">
            {readRules(config).map(rule => (
              <section key={rule.id} className="panel" data-testid="rule-card">
                <div className="row between">
                  <span className="tile info">{rule.id}</span>
                  <Tag tone={rule.enabled ? 'ok' : 'bad'}>{rule.enabled ? 'Bật' : 'Tắt'}</Tag>
                </div>
                <b>{RULE_NAME[rule.id]}</b>
                <div className="row between">
                  <span className="muted">Trọng số</span>
                  <b>{rule.weight}</b>
                </div>
                <Progress
                  percent={Math.min(100, Math.max(0, rule.weight))}
                  label={`Trọng số ${rule.id}`}
                />
              </section>
            ))}
          </div>
          {config && (
            <details className="panel">
              <summary>Xem đầy đủ (JSON)</summary>
              <pre className="code">{JSON.stringify(config, null, 2)}</pre>
            </details>
          )}
        </div>
        <div className="col">
          {thresholds && (
            <section className="panel">
              <h2>Ngưỡng gắn cờ</h2>
              <div className="row between">
                <Tag tone="warn">Trung bình</Tag>
                <b>từ {thresholds.medium}</b>
              </div>
              <div className="row between">
                <Tag tone="bad">Cao</Tag>
                <b>từ {thresholds.high}</b>
              </div>
            </section>
          )}
          {latest.data && modelOn && (
            <section className="panel" data-testid="risk-config-model-marks">
              <div className="row between">
                <h2>Mô hình ML theo mốc</h2>
                <span className="mono">{String(modelBlock?.modelId)}</span>
              </div>
              <div className="scroll">
                <table className="compact">
                  <thead>
                    <tr>
                      <th>Mốc</th>
                      <th>Ngưỡng</th>
                      <th>Vai trò</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(modelBlock?.marks ?? []).map(mark => (
                      <tr key={String(mark.hours)} data-testid="risk-config-mark">
                        <td className="mono">
                          {MARK_LABEL[mark.hours as 0 | 24 | 168] ?? String(mark.hours)}
                        </td>
                        <td className="mono">
                          {typeof mark.threshold === 'number'
                            ? formatModelScore(mark.threshold)
                            : '—'}
                        </td>
                        <td>
                          <Tag tone={mark.role === 'FLAG' ? 'bad' : 'info'}>
                            {mark.role === 'FLAG' ? 'Mở cờ' : 'Tham khảo'}
                          </Tag>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <Link to="/admin/ml-models" className="button secondary">
                <Icon name="cpu" size={18} /> Xem danh sách mô hình
              </Link>
            </section>
          )}
          {latest.data && !modelOn && (
            <section className="panel" data-testid="risk-config-ml-summary">
              <div className="row between">
                <h2>Mô hình ML</h2>
                <Tag tone={mlBlock?.enabled === true ? 'warn' : 'info'}>
                  {mlBlock?.enabled === true ? 'Chạy bóng (t=0)' : 'Đang tắt'}
                </Tag>
              </div>
              {mlBlock?.enabled === true && typeof mlBlock.modelId === 'string' ? (
                <dl className="facts">
                  <dt>Mã model</dt>
                  <dd className="mono">{mlBlock.modelId}</dd>
                  <dt>Ngưỡng tham khảo</dt>
                  <dd className="mono">
                    {typeof mlBlock.threshold === 'number'
                      ? formatModelScore(mlBlock.threshold)
                      : '—'}
                  </dd>
                </dl>
              ) : (
                <p className="muted">Phiên bản này chỉ dùng 6 luật R1–R6.</p>
              )}
              <div className="row between">
                <b>Sau giao dịch (t+24h)</b>
                <Tag
                  tone={!delayedOn ? 'info' : delayedBlock?.shadow === false ? 'bad' : 'warn'}
                  data-testid="risk-config-delayed-status"
                >
                  {!delayedOn
                    ? 'Đang tắt'
                    : delayedBlock?.shadow === false
                      ? 'Mở cờ thật'
                      : 'Chạy bóng'}
                </Tag>
              </div>
              {delayedOn && (
                <dl className="facts">
                  <dt>Mã model</dt>
                  <dd className="mono">{String(delayedBlock?.modelId)}</dd>
                  <dt>Ngưỡng</dt>
                  <dd className="mono">
                    {typeof delayedBlock?.threshold === 'number'
                      ? formatModelScore(delayedBlock.threshold)
                      : '—'}
                  </dd>
                </dl>
              )}
              <Link to="/admin/ml-models" className="button secondary">
                <Icon name="cpu" size={18} /> Xem danh sách mô hình
              </Link>
            </section>
          )}
          <section className="panel">
            <h2>Lịch sử phiên bản</h2>
            <ErrorBanner error={versions.error} />
            <ul className="items">
              {items.map(item => (
                <li key={item.version} className="item">
                  <div className="grow">
                    <button
                      type="button"
                      className="chip"
                      aria-pressed={shown === item.version}
                      onClick={() => setShown(item.version)}
                    >
                      Phiên bản {item.version}
                    </button>
                    <div className="muted">
                      {formatDateTime(item.createdAt)}
                      {item.createdBy ? ` · ${item.createdBy}` : ''}
                    </div>
                  </div>
                </li>
              ))}
            </ul>
            {versions.hasNextPage && (
              <button
                type="button"
                className="secondary"
                onClick={() => void versions.fetchNextPage()}
              >
                Xem thêm
              </button>
            )}
            {shown !== undefined && (
              <>
                <h3>Phiên bản {shown}</h3>
                <ErrorBanner error={one.error} />
                {one.data && <pre className="code">{JSON.stringify(one.data.config, null, 2)}</pre>}
              </>
            )}
          </section>
        </div>
      </div>
    </>
  );
}
