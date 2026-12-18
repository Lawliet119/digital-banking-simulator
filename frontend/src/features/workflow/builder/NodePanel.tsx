import { useState } from 'react';
import { Field } from '../../../components/Field';
import { fieldKeyError, type GraphNode } from '../../../lib/workflow-graph';

type Config = Record<string, unknown>;
type StartField = Record<string, unknown>;

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** The fields of a Start, whatever a stored draft holds. */
export function startFields(config: Config): StartField[] {
  return Array.isArray(config.fields) ? config.fields.map(record) : [];
}

const FIELD_TYPES: [string, string][] = [
  ['text', 'Chữ'],
  ['email', 'Email'],
  ['money', 'Số tiền'],
  ['cash_count', 'Bảng kê tiền'],
  ['account_number', 'Số tài khoản'],
  ['select', 'Danh sách chọn'],
  ['id_number', 'CCCD'],
  ['file', 'Tệp đính kèm'],
  ['fraud_flag', 'Cờ gian lận'],
  ['graph_alert', 'Cảnh báo rửa tiền'],
  ['staff', 'Nhân viên'],
  ['transfer_ref', 'Giao dịch'],
];

function Select({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: [string, string][];
  onChange: (value: string) => void;
}) {
  return (
    <label className="field">
      <span className="label">{label}</span>
      <select value={value} onChange={event => onChange(event.target.value)}>
        {options.map(([option, name]) => (
          <option key={option} value={option}>
            {name}
          </option>
        ))}
      </select>
    </label>
  );
}

function Check({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="wf-check">
      <input type="checkbox" checked={checked} onChange={event => onChange(event.target.checked)} />
      {label}
    </label>
  );
}

function StartFieldCard({
  field,
  index,
  keys,
  moneyKeys,
  onChange,
  onRemove,
}: {
  field: StartField;
  index: number;
  keys: string[];
  /** Keys of the money fields: what a cash count may be matched against. */
  moneyKeys: string[];
  onChange: (field: StartField) => void;
  onRemove: () => void;
}) {
  const type = text(field.type);
  const rule = field.requiredIf === undefined ? undefined : record(field.requiredIf);
  const options = Array.isArray(field.options) ? field.options.map(text) : [];
  // The input keeps what is typed (a trailing comma included); the graph gets the parsed list.
  const [typed, setTyped] = useState(options.join(', '));
  const others = keys.filter((key, i) => i !== index && key !== '');

  function setType(next: string) {
    const rest: StartField = { ...field, type: next };
    delete rest.options;
    delete rest.staffFilter;
    delete rest.matches;
    if (next === 'cash_count') rest.matches = moneyKeys[0] ?? '';
    if (next === 'select') rest.options = [];
    if (next === 'staff') rest.staffFilter = { role: 'operator', kind: 'checker' };
    setTyped('');
    onChange(rest);
  }

  return (
    <div className="wf-field-card" data-testid="start-field">
      <Field
        label="Khóa"
        value={text(field.key)}
        className="mono"
        autoComplete="off"
        error={fieldKeyError(keys, index)}
        onChange={event => onChange({ ...field, key: event.target.value })}
      />
      <Field
        label="Nhãn"
        value={text(field.label)}
        autoComplete="off"
        onChange={event => onChange({ ...field, label: event.target.value })}
      />
      <Select label="Kiểu" value={type} options={FIELD_TYPES} onChange={setType} />
      {type === 'select' && (
        <Field
          label="Lựa chọn (cách nhau bằng dấu phẩy)"
          value={typed}
          autoComplete="off"
          onChange={event => {
            setTyped(event.target.value);
            onChange({
              ...field,
              options: event.target.value
                .split(',')
                .map(option => option.trim())
                .filter(Boolean),
            });
          }}
        />
      )}
      {type === 'cash_count' && (
        <Select
          label="Ô tiền đối chiếu"
          value={text(field.matches)}
          options={[['', 'Chọn'], ...moneyKeys.map((key): [string, string] => [key, key])]}
          onChange={matches => onChange({ ...field, matches })}
        />
      )}
      {type === 'staff' && (
        <Select
          label="Loại operator"
          value={text(record(field.staffFilter).kind)}
          options={[
            ['checker', 'Checker'],
            ['maker', 'Maker'],
          ]}
          onChange={kind => onChange({ ...field, staffFilter: { role: 'operator', kind } })}
        />
      )}
      <Check
        label="Bắt buộc"
        checked={field.required === true}
        onChange={required => onChange({ ...field, required })}
      />
      <Check
        label="Chỉ hiện khi"
        checked={rule !== undefined}
        onChange={on => {
          const next: StartField = { ...field };
          if (on) next.requiredIf = { field: others[0] ?? '', op: '==', value: '' };
          else delete next.requiredIf;
          onChange(next);
        }}
      />
      {rule && (
        <>
          <Select
            label="Trường"
            value={text(rule.field)}
            options={[['', 'Chọn'], ...others.map((key): [string, string] => [key, key])]}
            onChange={source => onChange({ ...field, requiredIf: { ...rule, field: source } })}
          />
          <Select
            label="Phép so sánh"
            value={text(rule.op)}
            options={[
              ['==', '='],
              ['!=', '≠'],
              ['>', '>'],
            ]}
            onChange={op => onChange({ ...field, requiredIf: { ...rule, op } })}
          />
          <Field
            label="Giá trị"
            value={text(rule.value)}
            className="mono"
            autoComplete="off"
            onChange={event =>
              onChange({ ...field, requiredIf: { ...rule, value: event.target.value } })
            }
          />
        </>
      )}
      <div className="row">
        <button type="button" className="chip" onClick={onRemove}>
          Xóa trường
        </button>
      </div>
    </div>
  );
}

export function StartEditor({
  config,
  onChange,
}: {
  config: Config;
  onChange: (config: Config) => void;
}) {
  const fields = startFields(config);
  const keys = fields.map(field => text(field.key));
  const moneyKeys = fields.filter(field => field.type === 'money').map(field => text(field.key));
  // Cards hold local input state, so removing one must not hand its state to the next.
  const [generation, setGeneration] = useState(0);
  const set = (next: StartField[]) => onChange({ ...config, fields: next });
  return (
    <>
      {fields.map((field, index) => (
        <StartFieldCard
          key={`${generation}-${index}`}
          field={field}
          index={index}
          keys={keys}
          moneyKeys={moneyKeys}
          onChange={next => set(fields.map((other, i) => (i === index ? next : other)))}
          onRemove={() => {
            setGeneration(value => value + 1);
            set(fields.filter((_, i) => i !== index));
          }}
        />
      ))}
      <div className="row">
        <button
          type="button"
          className="chip"
          onClick={() => set([...fields, { key: '', label: '', type: 'text', required: false }])}
        >
          + Trường
        </button>
      </div>
    </>
  );
}

function ApiEditor({
  config,
  actions,
  onChange,
}: {
  config: Config;
  actions: { name: string; requiredParams: string[] }[];
  onChange: (config: Config) => void;
}) {
  const [name, setName] = useState('');
  const params = record(config.params);
  const action = text(config.action);
  const required = actions.find(item => item.name === action)?.requiredParams ?? [];
  const rows = [...required, ...Object.keys(params).filter(key => !required.includes(key))];
  const set = (next: Record<string, unknown>) => onChange({ ...config, params: next });
  const adding = name.trim();
  return (
    <>
      <Select
        label="Thao tác"
        value={action}
        options={[['', 'Chọn'], ...actions.map((item): [string, string] => [item.name, item.name])]}
        onChange={next => onChange({ ...config, action: next })}
      />
      {rows.map(key => (
        <div key={key} className="col">
          <Field
            label={key}
            value={text(params[key])}
            className="mono"
            autoComplete="off"
            onChange={event => set({ ...params, [key]: event.target.value })}
          />
          {!required.includes(key) && (
            <div className="row">
              <button
                type="button"
                className="chip"
                onClick={() => {
                  const rest = { ...params };
                  delete rest[key];
                  set(rest);
                }}
              >
                Xóa tham số
              </button>
            </div>
          )}
        </div>
      ))}
      <Field
        label="Tham số mới"
        value={name}
        className="mono"
        autoComplete="off"
        onChange={event => setName(event.target.value)}
      />
      <div className="row">
        <button
          type="button"
          className="chip"
          disabled={!/^[a-zA-Z][a-zA-Z0-9]*$/.test(adding) || rows.includes(adding)}
          onClick={() => {
            set({ ...params, [adding]: '' });
            setName('');
          }}
        >
          + Tham số
        </button>
      </div>
    </>
  );
}

/** The properties of the selected node. In a version that is not a draft everything is disabled. */
export function NodePanel({
  node,
  staffKeys,
  fills,
  actions,
  editable,
  onChange,
  onRemove,
}: {
  node: GraphNode;
  /** Keys of the `staff` fields of the Start: who a Human step may be given to. */
  staffKeys: string[];
  /** The fields of the form, for a Human step to choose what it fills. */
  fills: { key: string; label: string; taken: boolean }[];
  actions: { name: string; requiredParams: string[] }[];
  editable: boolean;
  onChange: (patch: { label?: string; config?: Config }) => void;
  onRemove: () => void;
}) {
  const config = node.config;
  const set = (patch: Config) => onChange({ config: { ...config, ...patch } });
  return (
    <fieldset disabled={!editable} data-testid="node-panel">
      <Field
        label="Tên"
        value={node.label}
        maxLength={80}
        autoComplete="off"
        onChange={event => onChange({ label: event.target.value })}
      />
      {node.type === 'guard' && (
        <>
          <Field
            label="Vế trái"
            value={text(config.left)}
            className="mono"
            autoComplete="off"
            onChange={event => set({ left: event.target.value })}
          />
          <Select
            label="Phép so sánh"
            value={text(config.op)}
            options={[
              ['>', '>'],
              ['>=', '≥'],
              ['<', '<'],
              ['<=', '≤'],
              ['==', '='],
              ['!=', '≠'],
            ]}
            onChange={op => set({ op })}
          />
          <Field
            label="Vế phải"
            value={text(config.right)}
            className="mono"
            autoComplete="off"
            onChange={event => set({ right: event.target.value })}
          />
        </>
      )}
      {node.type === 'human' && (
        <>
          <Field
            label="Tiêu đề task"
            value={text(config.title)}
            autoComplete="off"
            onChange={event => set({ title: event.target.value })}
          />
          <Select
            label="Người làm"
            value={text(config.assignee)}
            options={[
              ['', 'Chọn'],
              ['auto:maker', 'Tự giao: maker'],
              ['auto:checker', 'Tự giao: checker'],
              ...staffKeys.map((key): [string, string] => [key, key]),
            ]}
            onChange={assignee => set({ assignee })}
          />
          <fieldset className="wf-fills">
            <legend className="label">Ô điền ở bước này</legend>
            {fills.map(choice => {
              const chosen = Array.isArray(config.fills) ? (config.fills as unknown[]) : [];
              const checked = chosen.includes(choice.key);
              return (
                <label className="wf-check" key={choice.key}>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={choice.taken && !checked}
                    onChange={event => {
                      const next = event.target.checked
                        ? [...chosen, choice.key]
                        : chosen.filter(key => key !== choice.key);
                      set({ fills: next.length > 0 ? next : undefined });
                    }}
                  />
                  {choice.label}
                </label>
              );
            })}
          </fieldset>
          <Field
            label="Nút duyệt"
            value={text(config.approveLabel)}
            maxLength={40}
            autoComplete="off"
            onChange={event => set({ approveLabel: event.target.value || undefined })}
          />
          <Field
            label="Nút từ chối"
            value={text(config.rejectLabel)}
            maxLength={40}
            autoComplete="off"
            onChange={event => set({ rejectLabel: event.target.value || undefined })}
          />
          <Check
            label="Bắt buộc ghi chú"
            checked={config.requireNote === true}
            onChange={requireNote => set({ requireNote })}
          />
          <Check
            label="Bắt buộc ghi chú khi duyệt"
            checked={config.requireApproveNote === true}
            onChange={on => set({ requireApproveNote: on || undefined })}
          />
        </>
      )}
      {node.type === 'api' && (
        <ApiEditor config={config} actions={actions} onChange={c => onChange({ config: c })} />
      )}
      {node.type === 'end' && (
        <Select
          label="Kết quả"
          value={text(config.result)}
          options={[
            ['completed', 'Hoàn tất'],
            ['rejected', 'Từ chối'],
            ['failed', 'Lỗi'],
          ]}
          onChange={result => set({ result })}
        />
      )}
      {editable && node.type !== 'start' && (
        <div className="row">
          <button type="button" className="wf-danger" onClick={onRemove}>
            Xóa node
          </button>
        </div>
      )}
    </fieldset>
  );
}
