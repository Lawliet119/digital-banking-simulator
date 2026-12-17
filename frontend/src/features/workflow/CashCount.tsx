import { cashLines, cashTotal, setNotes } from '../../lib/cash-count';
import { formatVnd } from '../../lib/money';

/**
 * The notes of a cash deposit as a table: note, how many, how much. With `onChange` the counts are inputs
 * and the total turns red while it differs from `expected`; without, the table only shows them.
 */
export function CashCount({
  label,
  value,
  expected,
  error,
  onChange,
}: {
  label: string;
  value: string;
  /** The amount the notes must add up to, when it is known. */
  expected?: bigint;
  error?: string;
  onChange?: (value: string) => void;
}) {
  const total = cashTotal(value);
  const wrong = expected !== undefined && total !== expected;
  const lines = cashLines(value).filter(line => onChange || line.count !== '');
  return (
    <div className="field">
      <table className="cash-count" aria-label={label} data-testid="cash-count">
        <thead>
          <tr>
            <th>{onChange ? label : 'Mệnh giá'}</th>
            <th className="num">Số tờ</th>
            <th className="num">Thành tiền</th>
          </tr>
        </thead>
        <tbody>
          {lines.map(line => (
            <tr key={line.note}>
              <td className="num mono">{formatVnd(line.note)}</td>
              <td className="num mono">
                {onChange ? (
                  <input
                    className="mono"
                    inputMode="numeric"
                    autoComplete="off"
                    aria-label={`Số tờ ${formatVnd(line.note)}`}
                    value={line.count}
                    onChange={event => onChange(setNotes(value, line.note, event.target.value))}
                  />
                ) : (
                  line.count
                )}
              </td>
              <td className="num mono">{formatVnd(line.subtotal.toString())}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className={wrong ? 'field-error' : undefined}>
            <th colSpan={2}>Tổng</th>
            <th className="num mono" data-testid="cash-total" aria-invalid={wrong || undefined}>
              {formatVnd(total.toString())}
            </th>
          </tr>
        </tfoot>
      </table>
      {error && (
        <small className="field-error" role="alert">
          {error}
        </small>
      )}
    </div>
  );
}
