export interface ModelView {
  modelId: string;
  highThreshold: number | undefined;
  marks: { hours: number; threshold: number | undefined }[];
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** The cuts of the 0-100 score of a configuration, or `undefined` when they are not both numbers. */
export function readThresholds(config: unknown): { medium: number; high: number } | undefined {
  const thresholds = record(record(config)?.thresholds);
  const { medium, high } = thresholds ?? {};
  return typeof medium === 'number' && typeof high === 'number' ? { medium, high } : undefined;
}

/** The `model` block of the one score, only for display; what is valid is the server's decision. */
export function readModel(config: unknown): ModelView | undefined {
  const model = record(record(config)?.model);
  if (!model || model.enabled !== true || typeof model.modelId !== 'string') return undefined;
  if (!Array.isArray(model.marks)) return undefined;
  return {
    modelId: model.modelId,
    highThreshold: typeof model.highThreshold === 'number' ? model.highThreshold : undefined,
    marks: model.marks.flatMap(item => {
      const mark = record(item);
      return mark && typeof mark.hours === 'number'
        ? [
            {
              hours: mark.hours,
              threshold: typeof mark.threshold === 'number' ? mark.threshold : undefined,
            },
          ]
        : [];
    }),
  };
}

/** The JSON text of a configuration, or `undefined` when the text is not a JSON object. */
export function parseConfig(text: string): Record<string, unknown> | undefined {
  try {
    return record(JSON.parse(text));
  } catch {
    return undefined;
  }
}

/**
 * What a new version starts from. The stored row of the one score still carries the six switched-off
 * legacy rules; the server accepts only `mode`, `thresholds` and `model`, so they are left out.
 */
export function editableConfig(config: Record<string, unknown>): Record<string, unknown> {
  const rest = { ...config };
  delete rest.rules;
  return rest;
}
