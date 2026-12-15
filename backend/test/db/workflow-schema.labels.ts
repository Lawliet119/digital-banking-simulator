/** The outgoing edge labels of each node type (spec §3), spelled out here so the schema test does not import the module under test. */
export const OUT_LABELS_FOR_SEED_CHECK: Record<string, string[]> = {
  start: ['next'],
  guard: ['true', 'false'],
  human: ['approved', 'rejected'],
  api: ['success', 'failure'],
  end: [],
};
