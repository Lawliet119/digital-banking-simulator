/**
 * The two workflows the migration plants (ADR-25), as the graph JSON the engine reads. Plain data with no
 * import from a module: a migration must not depend on application code. The graph validator's test
 * reads the same constants, so what is planted is always a graph that publishes.
 */
type Json = Record<string, unknown>;

interface SeedNode {
  id: string;
  type: 'start' | 'guard' | 'human' | 'api' | 'end';
  label: string;
  position: { x: number; y: number };
  config: Json;
}
interface SeedEdge {
  id: string;
  from: string;
  to: string;
  label: string;
}
export interface SeedGraph {
  nodes: SeedNode[];
  edges: SeedEdge[];
}

const edge = (from: string, label: string, to: string): SeedEdge => ({
  id: `${from}:${label}`,
  from,
  to,
  label,
});

export const CREATE_STAFF_GRAPH: SeedGraph = {
  nodes: [
    {
      id: 'start',
      type: 'start',
      label: 'Tạo tài khoản nhân viên',
      position: { x: 20, y: 200 },
      config: {
        fields: [
          { key: 'email', label: 'Email', type: 'email', required: true },
          {
            key: 'role',
            label: 'Vai trò',
            type: 'select',
            required: true,
            options: ['operator', 'auditor', 'admin'],
          },
          {
            key: 'kind',
            label: 'Loại operator',
            type: 'select',
            required: false,
            options: ['maker', 'checker'],
            requiredIf: { field: 'role', op: '==', value: 'operator' },
          },
        ],
      },
    },
    {
      id: 'create',
      type: 'api',
      label: 'Tạo tài khoản',
      position: { x: 290, y: 200 },
      config: {
        action: 'create_staff_account',
        params: { email: '{{email}}', role: '{{role}}', kind: '{{kind}}' },
      },
    },
    {
      id: 'ok',
      type: 'end',
      label: 'Hoàn tất',
      position: { x: 560, y: 120 },
      config: { result: 'completed' },
    },
    {
      id: 'err',
      type: 'end',
      label: 'Lỗi',
      position: { x: 560, y: 290 },
      config: { result: 'failed' },
    },
  ],
  edges: [
    edge('start', 'next', 'create'),
    edge('create', 'success', 'ok'),
    edge('create', 'failure', 'err'),
  ],
};

const DEPOSIT_PARAMS = {
  accountNumber: '{{accountNumber}}',
  amount: '{{amount}}',
  note: '{{note}}',
};

export const COUNTER_DEPOSIT_GRAPH: SeedGraph = {
  nodes: [
    {
      id: 'start',
      type: 'start',
      label: 'Nạp tiền tại quầy',
      position: { x: 20, y: 200 },
      config: {
        fields: [
          { key: 'accountNumber', label: 'Số tài khoản', type: 'account_number', required: true },
          { key: 'amount', label: 'Số tiền (₫)', type: 'money', required: true },
          {
            key: 'approver',
            label: 'Người duyệt',
            type: 'staff',
            required: false,
            requiredIf: { field: 'amount', op: '>', value: '{{limits.depositApprovalThreshold}}' },
            staffFilter: { role: 'operator', kind: 'checker' },
          },
          { key: 'note', label: 'Ghi chú', type: 'text', required: false },
        ],
      },
    },
    {
      id: 'big',
      type: 'guard',
      label: 'Vượt ngưỡng?',
      position: { x: 230, y: 200 },
      config: { left: '{{amount}}', op: '>', right: '{{limits.depositApprovalThreshold}}' },
    },
    {
      id: 'approve',
      type: 'human',
      label: 'Duyệt nạp tiền',
      position: { x: 440, y: 60 },
      config: { title: 'Duyệt nạp tiền', assignee: 'approver', requireNote: false },
    },
    {
      id: 'pay_approved',
      type: 'api',
      label: 'Nạp tiền (đã duyệt)',
      position: { x: 700, y: 60 },
      config: { action: 'deposit', params: DEPOSIT_PARAMS },
    },
    {
      id: 'pay_direct',
      type: 'api',
      label: 'Nạp tiền',
      position: { x: 440, y: 340 },
      config: { action: 'deposit', params: DEPOSIT_PARAMS },
    },
    {
      id: 'ok',
      type: 'end',
      label: 'Hoàn tất',
      position: { x: 940, y: 200 },
      config: { result: 'completed' },
    },
    {
      id: 'rejected',
      type: 'end',
      label: 'Từ chối',
      position: { x: 700, y: 200 },
      config: { result: 'rejected' },
    },
    {
      id: 'err',
      type: 'end',
      label: 'Lỗi',
      position: { x: 940, y: 380 },
      config: { result: 'failed' },
    },
  ],
  edges: [
    edge('start', 'next', 'big'),
    edge('big', 'true', 'approve'),
    edge('big', 'false', 'pay_direct'),
    edge('approve', 'approved', 'pay_approved'),
    edge('approve', 'rejected', 'rejected'),
    edge('pay_approved', 'success', 'ok'),
    edge('pay_approved', 'failure', 'err'),
    edge('pay_direct', 'success', 'ok'),
    edge('pay_direct', 'failure', 'err'),
  ],
};

const ACCOUNT_PARAMS = { accountNumber: '{{accountNumber}}' };

/** Locking a customer account (ADR-26): planted by its own migration, after the two above. */
export const FRAUD_REVIEW_GRAPH: SeedGraph = {
  nodes: [
    {
      id: 'start',
      type: 'start',
      label: 'Khóa tài khoản',
      position: { x: 20, y: 200 },
      config: {
        fields: [
          { key: 'accountNumber', label: 'Số tài khoản', type: 'account_number', required: true },
          {
            key: 'checker',
            label: 'Người quyết định',
            type: 'staff',
            required: true,
            staffFilter: { role: 'operator', kind: 'checker' },
          },
          { key: 'note', label: 'Ghi chú', type: 'text', required: false },
        ],
      },
    },
    {
      id: 'lock',
      type: 'api',
      label: 'Khóa xem xét',
      position: { x: 250, y: 200 },
      config: { action: 'review_lock', params: ACCOUNT_PARAMS },
    },
    {
      id: 'decide',
      type: 'human',
      label: 'Quyết định khóa',
      position: { x: 480, y: 120 },
      config: {
        title: 'Quyết định khóa',
        assignee: 'checker',
        requireNote: false,
        approveLabel: 'Khóa thật',
        rejectLabel: 'Bỏ khóa',
      },
    },
    {
      id: 'confirm',
      type: 'api',
      label: 'Khóa thật',
      position: { x: 720, y: 40 },
      config: { action: 'confirm_lock', params: ACCOUNT_PARAMS },
    },
    {
      id: 'release',
      type: 'api',
      label: 'Bỏ khóa',
      position: { x: 720, y: 240 },
      config: { action: 'release_lock', params: ACCOUNT_PARAMS },
    },
    {
      id: 'locked',
      type: 'end',
      label: 'Đã khóa',
      position: { x: 960, y: 40 },
      config: { result: 'completed' },
    },
    {
      id: 'released',
      type: 'end',
      label: 'Đã bỏ khóa',
      position: { x: 960, y: 240 },
      config: { result: 'rejected' },
    },
    {
      id: 'err',
      type: 'end',
      label: 'Lỗi',
      position: { x: 720, y: 400 },
      config: { result: 'failed' },
    },
  ],
  edges: [
    edge('start', 'next', 'lock'),
    edge('lock', 'success', 'decide'),
    edge('lock', 'failure', 'err'),
    edge('decide', 'approved', 'confirm'),
    edge('decide', 'rejected', 'release'),
    edge('confirm', 'success', 'locked'),
    edge('confirm', 'failure', 'err'),
    edge('release', 'success', 'released'),
    edge('release', 'failure', 'err'),
  ],
};

const clone = (graph: SeedGraph): SeedGraph => JSON.parse(JSON.stringify(graph)) as SeedGraph;
const nodeOf = (graph: SeedGraph, id: string): SeedNode => {
  const node = graph.nodes.find(item => item.id === id);
  if (!node) throw new Error(`Seed graph has no node ${id}`);
  return node;
};
const fieldsIn = (graph: SeedGraph): Json[] => nodeOf(graph, 'start').config.fields as Json[];

const text = (key: string, label: string): Json => ({ key, label, type: 'text', required: true });
/** Puts fields into the Start form right before the field named. */
const addFields = (graph: SeedGraph, before: string, fields: Json[]): void => {
  const all = fieldsIn(graph);
  all.splice(
    all.findIndex(field => field.key === before),
    0,
    ...fields,
  );
};

/**
 * `counter-deposit` with the threshold held against the account's day: the Guard and the rule of the
 * approver field compare with what is left today, not with the whole threshold.
 */
export const COUNTER_DEPOSIT_DAILY_GRAPH: SeedGraph = (() => {
  const graph = clone(COUNTER_DEPOSIT_GRAPH);
  const approver = fieldsIn(graph).find(field => field.key === 'approver') as Json;
  approver.requiredIf = { field: 'amount', op: '>', value: '{{limits.depositApprovalRemaining}}' };
  nodeOf(graph, 'big').config.right = '{{limits.depositApprovalRemaining}}';
  return graph;
})();

/** `counter-deposit` asking who paid in and, when a checker must approve, where the money is from. */
export const COUNTER_DEPOSIT_PAYER_GRAPH: SeedGraph = (() => {
  const graph = clone(COUNTER_DEPOSIT_DAILY_GRAPH);
  addFields(graph, 'approver', [
    text('payerName', 'Họ tên người nộp'),
    { key: 'payerIdNumber', label: 'CCCD người nộp', type: 'id_number', required: true },
    {
      key: 'fundsSource',
      label: 'Nguồn tiền',
      type: 'select',
      required: false,
      requiredIf: { field: 'amount', op: '>', value: '{{limits.depositApprovalRemaining}}' },
      options: ['salary', 'business', 'savings', 'asset_sale', 'gift', 'other'],
    },
  ]);
  return graph;
})();

/** `fraud-review` with a reason from a closed list, what the reason is about, and a note to lock for good. */
export const FRAUD_REVIEW_REASON_GRAPH: SeedGraph = (() => {
  const graph = clone(FRAUD_REVIEW_GRAPH);
  const when = (value: string) => ({ field: 'reason', op: '==', value });
  addFields(graph, 'checker', [
    {
      key: 'reason',
      label: 'Lý do',
      type: 'select',
      required: true,
      options: ['customer_report', 'police_request', 'fraud_flag', 'aml', 'other'],
    },
    {
      key: 'fraudFlag',
      label: 'Cờ gian lận',
      type: 'fraud_flag',
      required: false,
      requiredIf: when('fraud_flag'),
    },
    {
      key: 'graphAlert',
      label: 'Cảnh báo rửa tiền',
      type: 'graph_alert',
      required: false,
      requiredIf: when('aml'),
    },
    {
      key: 'policeRef',
      label: 'Số công văn',
      type: 'text',
      required: false,
      requiredIf: when('police_request'),
    },
  ]);
  nodeOf(graph, 'decide').config.requireApproveNote = true;
  return graph;
})();

const file = (key: string, label: string, requiredIf?: Json): Json =>
  requiredIf
    ? { key, label, type: 'file', required: false, requiredIf }
    : { key, label, type: 'file', required: true };

/** `counter-deposit` with the signed slip and, when a checker must approve, the source-of-funds document. */
export const COUNTER_DEPOSIT_FILES_GRAPH: SeedGraph = (() => {
  const graph = clone(COUNTER_DEPOSIT_PAYER_GRAPH);
  addFields(graph, 'approver', [
    file('depositSlip', 'Giấy nộp tiền có chữ ký'),
    file('fundsDocument', 'Chứng từ nguồn tiền', {
      field: 'amount',
      op: '>',
      value: '{{limits.depositApprovalRemaining}}',
    }),
  ]);
  return graph;
})();

/** `counter-deposit` with the notes counted at the counter, which must add up to the amount. */
export const COUNTER_DEPOSIT_CASH_GRAPH: SeedGraph = (() => {
  const graph = clone(COUNTER_DEPOSIT_FILES_GRAPH);
  const all = fieldsIn(graph);
  all.splice(all.findIndex(field => field.key === 'amount') + 1, 0, {
    key: 'cashCount',
    label: 'Bảng kê tiền',
    type: 'cash_count',
    required: true,
    matches: 'amount',
  });
  return graph;
})();

/** `fraud-review` with the document a reason rests on: the customer's report or the police letter. */
export const FRAUD_REVIEW_FILES_GRAPH: SeedGraph = (() => {
  const graph = clone(FRAUD_REVIEW_REASON_GRAPH);
  const when = (value: string) => ({ field: 'reason', op: '==', value });
  addFields(graph, 'checker', [
    file('complaintFile', 'Đơn tố cáo', when('customer_report')),
    file('policeFile', 'Công văn', when('police_request')),
  ]);
  return graph;
})();

/** `create-staff` with who the employee is: name, employee code and branch. */
export const CREATE_STAFF_PROFILE_GRAPH: SeedGraph = (() => {
  const graph = clone(CREATE_STAFF_GRAPH);
  fieldsIn(graph).push(
    text('fullName', 'Họ tên'),
    text('employeeCode', 'Mã nhân viên'),
    text('branch', 'Chi nhánh'),
  );
  const create = nodeOf(graph, 'create');
  create.config.params = {
    ...(create.config.params as Json),
    fullName: '{{fullName}}',
    employeeCode: '{{employeeCode}}',
    branch: '{{branch}}',
  };
  return graph;
})();

/** A maker's step of the dispute: it cannot be turned down, so both ways lead on. */
const makerStep = (
  id: string,
  label: string,
  x: number,
  y: number,
  fills: string[],
  approveLabel: string,
): SeedNode => ({
  id,
  type: 'human',
  label,
  position: { x, y },
  config: { title: label, assignee: 'auto:maker', fills, requireNote: false, approveLabel },
});
const checkerStep = (
  id: string,
  label: string,
  x: number,
  y: number,
  rejectLabel: string,
): SeedNode => ({
  id,
  type: 'human',
  label,
  position: { x, y },
  config: {
    title: label,
    assignee: 'auto:checker',
    requireNote: true,
    approveLabel: 'Đồng ý',
    rejectLabel,
  },
});
const bothWays = (from: string, to: string): SeedEdge[] => [
  edge(from, 'approved', to),
  edge(from, 'rejected', to),
];

/**
 * A customer's complaint about a transfer they sent. It moves no money: a maker investigates and asks the
 * recipient, a checker concludes (and may send it back once), and the maker answers the customer.
 */
export const DISPUTE_GRAPH: SeedGraph = {
  nodes: [
    {
      id: 'start',
      type: 'start',
      label: 'Yêu cầu tra soát',
      position: { x: 20, y: 200 },
      config: {
        fields: [
          { key: 'transferId', label: 'Giao dịch', type: 'transfer_ref', required: true },
          {
            key: 'reason',
            label: 'Lý do',
            type: 'select',
            required: true,
            options: ['WRONG_RECIPIENT', 'NOT_RECEIVED', 'WRONG_AMOUNT', 'SCAM_SUSPECTED', 'OTHER'],
          },
          { key: 'description', label: 'Mô tả', type: 'text', required: true },
          { key: 'attachment', label: 'Tệp đính kèm', type: 'file', required: false },
          { key: 'findings', label: 'Kết quả điều tra', type: 'text', required: true },
          { key: 'proposal', label: 'Đề xuất xử lý', type: 'text', required: true },
          {
            key: 'contactResult',
            label: 'Phản hồi của người nhận',
            type: 'select',
            required: true,
            options: ['AGREED_TO_RETURN', 'REFUSED', 'UNREACHABLE'],
          },
          { key: 'contactNote', label: 'Ghi chú liên hệ', type: 'text', required: false },
          { key: 'findings2', label: 'Kết quả điều tra bổ sung', type: 'text', required: true },
          { key: 'proposal2', label: 'Đề xuất bổ sung', type: 'text', required: true },
          { key: 'reply', label: 'Nội dung trả lời khách', type: 'text', required: true },
        ],
      },
    },
    makerStep('investigate', 'Điều tra', 260, 200, ['findings', 'proposal'], 'Hoàn tất'),
    {
      id: 'received',
      type: 'guard',
      label: 'Người nhận chưa nhận được tiền?',
      position: { x: 500, y: 200 },
      config: { left: '{{reason}}', op: '==', right: 'NOT_RECEIVED' },
    },
    makerStep(
      'contact',
      'Liên hệ người nhận',
      740,
      320,
      ['contactResult', 'contactNote'],
      'Hoàn tất',
    ),
    checkerStep('conclude', 'Kết luận', 980, 200, 'Trả lại'),
    makerStep(
      'investigate2',
      'Điều tra bổ sung',
      1220,
      320,
      ['findings2', 'proposal2'],
      'Hoàn tất',
    ),
    checkerStep('conclude2', 'Kết luận lại', 1460, 320, 'Không đồng ý'),
    makerStep('reply', 'Trả lời khách', 1700, 200, ['reply'], 'Gửi trả lời'),
    {
      id: 'done',
      type: 'end',
      label: 'Đã trả lời',
      position: { x: 1940, y: 200 },
      config: { result: 'completed' },
    },
  ],
  edges: [
    edge('start', 'next', 'investigate'),
    ...bothWays('investigate', 'received'),
    edge('received', 'true', 'conclude'),
    edge('received', 'false', 'contact'),
    ...bothWays('contact', 'conclude'),
    edge('conclude', 'approved', 'reply'),
    edge('conclude', 'rejected', 'investigate2'),
    ...bothWays('investigate2', 'conclude2'),
    ...bothWays('conclude2', 'reply'),
    ...bothWays('reply', 'done'),
  ],
};

/**
 * `dispute` with the maker's two steps in one form: the findings and what the recipient said are entered
 * together. The recipient is not asked about when the money never reached them.
 */
export const DISPUTE_ONE_STEP_GRAPH: SeedGraph = (() => {
  const graph = clone(DISPUTE_GRAPH);
  graph.nodes = graph.nodes.filter(node => node.id !== 'received' && node.id !== 'contact');
  graph.edges = [
    ...graph.edges.filter(
      edge => ![edge.from, edge.to].some(id => id === 'received' || id === 'contact'),
    ),
    ...bothWays('investigate', 'conclude'),
  ];
  const investigate = nodeOf(graph, 'investigate');
  investigate.label = 'Xử lý tra soát';
  investigate.config.title = 'Xử lý tra soát';
  investigate.config.fills = ['findings', 'proposal', 'contactResult', 'contactNote'];
  for (const field of fieldsIn(graph) as (Json & { key: string })[]) {
    if (field.key === 'findings' || field.key === 'proposal') field.section = 'Điều tra';
    if (field.key === 'contactNote') field.section = 'Liên hệ người nhận';
    if (field.key === 'contactResult') {
      field.section = 'Liên hệ người nhận';
      field.required = false;
      field.requiredIf = { field: 'reason', op: '!=', value: 'NOT_RECEIVED' };
    }
  }
  return graph;
})();
