import { describe, expect, it } from 'vitest';
import {
  formatBytes,
  formatFlagsPer1000,
  formatPercent,
  GRAPH_PATTERN_LABEL,
  HOLDOUT_DECISION_LABEL,
} from './ml-models';

describe('ml-models formatting helpers', () => {
  it('formats percentages, flag rates and byte sizes in Vietnamese locale', () => {
    expect(formatPercent(0.998259)).toBe('99,83%');
    expect(formatPercent(0.390541)).toBe('39,05%');
    expect(formatFlagsPer1000(21.3855)).toBe('21,39 / 1.000');
    expect(formatBytes(1_995_141)).toBe('1,90 MB');
    expect(formatBytes(8192)).toBe('8 KB');
  });

  it('provides Vietnamese labels for holdout decisions and graph patterns', () => {
    expect(HOLDOUT_DECISION_LABEL.NO_GO).toContain('chạy bóng');
    expect(GRAPH_PATTERN_LABEL.LAYERING_CYCLE).toBe('Vòng chuyển tiền');
    expect(GRAPH_PATTERN_LABEL.SMURF_GATHER).toBe('Gom tiền trung gian');
    expect(GRAPH_PATTERN_LABEL.PASS_THROUGH).toBe('Chuyển tiếp nhanh');
  });
});
