import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { listMlModelIds, MODELS_DIR } from './model-files';
import { TreeModel } from './tree-model';

export const METRICS_DIR = join(__dirname, 'metrics');

export interface MlModelMetricsSummary {
  readonly prAuc: number;
  readonly recallCombined: number;
  readonly recallRules: number;
  readonly recallInScope: number;
  readonly precision: number;
  readonly flagsPer1000: number;
}

export interface MlModelHoldoutSummary extends MlModelMetricsSummary {
  readonly decision: 'ACCEPTED' | 'NO_GO' | 'PENDING';
  readonly note: string;
}

export interface BundledMlModelInfo {
  readonly modelId: string;
  readonly featureVersion: number;
  readonly featureCount: number;
  readonly treeCount: number;
  readonly defaultThreshold: number;
  readonly sizeBytes: number;
  readonly createdOn: string | null;
  readonly validation: MlModelMetricsSummary | null;
  readonly holdout: MlModelHoldoutSummary | null;
}

interface RawMetricsFile {
  readonly modelId?: string;
  readonly createdOn?: string;
  readonly validation?: MlModelMetricsSummary;
  readonly holdout?: MlModelHoldoutSummary;
}

let cachedDefaultCatalog: readonly BundledMlModelInfo[] | undefined;

function readMetrics(metricsDir: string, modelId: string): RawMetricsFile | null {
  const file = join(metricsDir, `${modelId}.json`);
  if (!existsSync(file)) return null;
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as RawMetricsFile;
  if (parsed.modelId && parsed.modelId !== modelId) return null;
  return parsed;
}

/**
 * Reads every bundled model under `ml/models/*.json` together with its optional evaluation metrics
 * summary under `ml/metrics/*.json`. Cached for the default directories so API reads are instant.
 */
export function loadMlModelCatalog(
  modelsDir: string = MODELS_DIR,
  metricsDir: string = METRICS_DIR,
): readonly BundledMlModelInfo[] {
  const isDefault = modelsDir === MODELS_DIR && metricsDir === METRICS_DIR;
  if (isDefault && cachedDefaultCatalog) return cachedDefaultCatalog;

  const items: BundledMlModelInfo[] = [];
  for (const id of listMlModelIds(modelsDir)) {
    const modelPath = join(modelsDir, `${id}.json`);
    const raw = JSON.parse(readFileSync(modelPath, 'utf8')) as unknown;
    const model = TreeModel.fromDump(raw);
    const sizeBytes = statSync(modelPath).size;
    const metrics = readMetrics(metricsDir, id);
    items.push({
      modelId: model.meta.modelId,
      featureVersion: model.meta.featureVersion,
      featureCount: model.meta.featureNames.length,
      treeCount: model.treeCount,
      defaultThreshold: model.meta.threshold,
      sizeBytes,
      createdOn: metrics?.createdOn ?? null,
      validation: metrics?.validation ?? null,
      holdout: metrics?.holdout ?? null,
    });
  }

  if (isDefault) cachedDefaultCatalog = items;
  return items;
}
