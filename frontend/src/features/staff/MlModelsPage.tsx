import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { call, type Schemas } from '../../api/client';
import { useApi } from '../../auth/AuthProvider';
import { ErrorBanner } from '../../components/ErrorBanner';
import { Icon } from '../../components/Icon';
import { PageHead, Progress, Tag } from '../../components/ui';
import { formatModelScore } from '../../lib/ml-contribution';
import {
  formatBytes,
  formatFlagsPer1000,
  formatPercent,
  HOLDOUT_DECISION_LABEL,
  HOLDOUT_DECISION_TONE,
} from '../../lib/ml-models';

type ModelItem = Schemas['MlModelCatalogItemDto'];

function ModelCard({ model }: { model: ModelItem }) {
  return (
    <section className="panel" data-testid="ml-model-card">
      <div className="row between">
        <div className="row">
          <span className="tile info">
            <Icon name="cpu" size={18} />
          </span>
          <div>
            <b className="mono" data-testid="ml-model-id">
              {model.modelId}
            </b>
            <div className="muted">
              Phiên bản đặc trưng v{model.featureVersion} · {model.featureCount} đặc trưng
              {model.featureVersion >= 2 ? ' (lịch sử + đồ thị)' : ' (lịch sử)'}
            </div>
          </div>
        </div>
        <div className="row">
          {model.active ? (
            <Tag tone="ok" data-testid="ml-model-active">
              Đang dùng
            </Tag>
          ) : (
            <Tag tone="info">Đóng gói sẵn</Tag>
          )}
        </div>
      </div>

      <dl className="facts">
        <dt>Ngày huấn luyện</dt>
        <dd>{model.createdOn ?? '—'}</dd>
        <dt>Số cây LightGBM</dt>
        <dd>{model.treeCount}</dd>
        <dt>Kích thước gói</dt>
        <dd>{formatBytes(model.sizeBytes)}</dd>
        <dt>Ngưỡng đóng băng</dt>
        <dd className="mono">{formatModelScore(model.defaultThreshold)}</dd>
      </dl>

      {model.validation && (
        <div className="col">
          <h3>Số đo trên tập validation</h3>
          <div className="split">
            <div className="col">
              <div className="row between">
                <span className="muted">Recall (luật v4 + model)</span>
                <b>{formatPercent(model.validation.recallCombined)}</b>
              </div>
              <Progress
                percent={Math.round(model.validation.recallCombined * 100)}
                label="Recall gộp validation"
              />
              <div className="row between">
                <span className="muted">Recall luật v4 đơn lẻ</span>
                <b>{formatPercent(model.validation.recallRules)}</b>
              </div>
              <Progress
                percent={Math.round(model.validation.recallRules * 100)}
                label="Recall luật v4 validation"
              />
            </div>
            <dl className="facts">
              <dt>PR-AUC</dt>
              <dd>{formatPercent(model.validation.prAuc)}</dd>
              <dt>Recall trong phạm vi</dt>
              <dd>{formatPercent(model.validation.recallInScope)}</dd>
              <dt>Precision</dt>
              <dd>{formatPercent(model.validation.precision)}</dd>
              <dt>Cờ / 1.000 giao dịch</dt>
              <dd>{formatFlagsPer1000(model.validation.flagsPer1000)}</dd>
            </dl>
          </div>
        </div>
      )}

      {model.holdout && (
        <div className="col" data-testid="ml-model-holdout">
          <div className="row between">
            <h3>Kết quả holdout một lần</h3>
            <Tag tone={HOLDOUT_DECISION_TONE[model.holdout.decision]}>
              {HOLDOUT_DECISION_LABEL[model.holdout.decision]}
            </Tag>
          </div>
          <dl className="facts">
            <dt>Recall gộp / luật v4</dt>
            <dd>
              {formatPercent(model.holdout.recallCombined)} /{' '}
              {formatPercent(model.holdout.recallRules)}
            </dd>
            <dt>Cờ / 1.000 giao dịch</dt>
            <dd>{formatFlagsPer1000(model.holdout.flagsPer1000)} (ngưỡng cổng ≤ 20,00)</dd>
            <dt>Precision</dt>
            <dd>{formatPercent(model.holdout.precision)}</dd>
            <dt>PR-AUC</dt>
            <dd>{formatPercent(model.holdout.prAuc)}</dd>
          </dl>
          {model.holdout.note && <p className="muted">{model.holdout.note}</p>}
        </div>
      )}
    </section>
  );
}

/** `/admin/ml-models`: bundled models, evaluation metrics, the model in use and what it scored (read-only). */
export function MlModelsPage() {
  const api = useApi();
  const overview = useQuery({
    queryKey: ['admin', 'risk-config', 'ml-models'],
    queryFn: () => call(api.GET('/v1/admin/risk-config/ml-models')),
  });
  const data = overview.data;

  return (
    <>
      <PageHead
        title="Mô hình ML rủi ro"
        sub={
          data?.ruleSetVersion !== null && data?.ruleSetVersion !== undefined
            ? `Phiên bản cấu hình ${data.ruleSetVersion}`
            : undefined
        }
      >
        <Link to="/admin/risk-config" className="button secondary">
          <Icon name="sliders" size={18} /> Cấu hình chấm điểm
        </Link>
      </PageHead>

      <ErrorBanner error={overview.error} />
      {overview.isPending && <p aria-busy="true">Đang tải…</p>}

      {data && (
        <>
          <div className="grid tight">
            <section className="card row nowrap">
              <span className="tile info">
                <Icon name="cpu" />
              </span>
              <div>
                <div className="eyebrow">Model đang chấm</div>
                <div className="mono" data-testid="active-model-id">
                  <b>{data.active?.modelId ?? 'Chưa có'}</b>
                </div>
                {data.active && (
                  <div className="muted">
                    Mở cờ từ {formatModelScore(data.active.threshold)} · mức cao từ{' '}
                    {formatModelScore(data.active.highThreshold)}
                  </div>
                )}
              </div>
            </section>

            <section className="card row nowrap">
              <span className="tile warn">
                <Icon name="flag" />
              </span>
              <div>
                <div className="eyebrow">Đã chấm tại mốc 0</div>
                <div className="big" data-testid="scored-count">
                  {data.stats.scoredDecisions}
                </div>
                <div className="muted">
                  cờ do model mở: <b>{data.stats.modelFlagCount}</b>
                </div>
              </div>
            </section>

            <section className="card row nowrap">
              <span className="tile in">
                <Icon name="network" />
              </span>
              <div>
                <div className="eyebrow">Đã chấm tại mốc 1 ngày và 7 ngày</div>
                <div className="big" data-testid="mark-scored-count">
                  {data.stats.markScoreCount}
                </div>
              </div>
            </section>
          </div>

          <div className="col">
            {data.models.length === 0 ? (
              <p className="panel empty">Chưa có mô hình nào được đóng gói trong bản build này.</p>
            ) : (
              data.models.map(model => <ModelCard key={model.modelId} model={model} />)
            )}
          </div>
        </>
      )}
    </>
  );
}
