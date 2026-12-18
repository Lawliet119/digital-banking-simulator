import { describe, expect, it } from 'vitest';
import { formSections } from './form-sections';

const findings = { key: 'findings', section: 'Điều tra' };
const contact = { key: 'contactResult', section: 'Liên hệ người nhận', requiredIf: {} };
const note = { key: 'contactNote', section: 'Liên hệ người nhận' };
const titles = (groups: { title: string }[]) => groups.map(group => group.title);

describe('formSections', () => {
  it('puts the fields of one step under their headings, in the order of the form', () => {
    const fields = [findings, contact, note];
    const groups = formSections(fields, fields, 'Xử lý');
    expect(titles(groups)).toEqual(['Điều tra', 'Liên hệ người nhận']);
    expect(groups[1]?.fields).toEqual([contact, note]);
  });

  it('drops a block whose question is not asked, with its optional fields', () => {
    expect(titles(formSections([findings, contact, note], [findings, note], 'Xử lý'))).toEqual([
      'Điều tra',
    ]);
  });

  it('keeps a form without headings even while its conditional fields are hidden', () => {
    const amount = { key: 'amount' };
    const approver = { key: 'approver', requiredIf: {} };
    expect(formSections([amount, approver], [amount], 'Thông tin yêu cầu')).toEqual([
      { title: 'Thông tin yêu cầu', fields: [amount] },
    ]);
  });
});
