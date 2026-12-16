/** Words for the values of `select` fields; a value without a label shows as it is. */
const OPTION_LABEL: Record<string, string> = {
  operator: 'Operator',
  auditor: 'Auditor',
  admin: 'Admin',
  maker: 'Maker',
  checker: 'Checker',
  salary: 'Lương',
  business: 'Kinh doanh',
  savings: 'Tiền tiết kiệm',
  asset_sale: 'Bán tài sản',
  gift: 'Được tặng, cho',
  other: 'Khác',
  customer_report: 'Khách hàng tố cáo',
  police_request: 'Công an yêu cầu',
  fraud_flag: 'Cờ gian lận',
  aml: 'Rửa tiền',
};

export function optionLabel(value: string): string {
  return OPTION_LABEL[value] ?? value;
}

const PATTERN_LABEL: Record<string, string> = {
  LAYERING_CYCLE: 'Vòng chuyển tiền',
  SMURF_GATHER: 'Gom tiền nhỏ',
  PASS_THROUGH: 'Trung chuyển',
};

export function patternLabel(pattern: string): string {
  return PATTERN_LABEL[pattern] ?? pattern;
}
