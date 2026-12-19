import type { Schemas } from '../../api/client';
import { FieldValue } from './FieldValue';
import { ReadField } from './TaskLayout';

/** Filled values as cells of a block; a cash count keeps its own table across the whole row. */
export function FieldCells({ fields }: { fields: Schemas['FieldValueDto'][] }) {
  return (
    <>
      {fields.map(field =>
        field.type === 'cash_count' ? (
          <div className="tf-full" key={field.key}>
            <FieldValue field={field} />
          </div>
        ) : (
          <ReadField
            key={field.key}
            label={field.label}
            mono={field.type === 'account_number'}
            full={field.key === 'description' || field.key === 'reply'}
          >
            <FieldValue field={field} />
          </ReadField>
        ),
      )}
    </>
  );
}
