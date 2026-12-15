/** Words for the values of `select` fields; a value without a label shows as it is. */
const OPTION_LABEL: Record<string, string> = {
  operator: 'Operator',
  auditor: 'Auditor',
  admin: 'Admin',
  maker: 'Maker',
  checker: 'Checker',
};

export function optionLabel(value: string): string {
  return OPTION_LABEL[value] ?? value;
}
