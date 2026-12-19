/** The graph of a workflow and the configuration of its nodes (ADR-25, spec §3). */
export type NodeType = 'start' | 'guard' | 'human' | 'api' | 'end';
export type EdgeLabel = 'next' | 'true' | 'false' | 'approved' | 'rejected' | 'success' | 'failure';

/** The outgoing edges every node of a type must have, and nothing else. */
export const OUT_LABELS: Record<NodeType, readonly EdgeLabel[]> = {
  start: ['next'],
  guard: ['true', 'false'],
  human: ['approved', 'rejected'],
  api: ['success', 'failure'],
  end: [],
};

export type FieldType =
  | 'text'
  | 'email'
  | 'money'
  | 'account_number'
  | 'select'
  | 'staff'
  /** A citizen id: stored sealed, shown masked. */
  | 'id_number'
  /** An attachment: the id of a file the starter uploaded. */
  | 'file'
  /** A fraud flag of the account the form names, by transfer id. */
  | 'fraud_flag'
  /** A money-laundering alert the account the form names is part of. */
  | 'graph_alert'
  /** The notes handed over, `500000:10,100000:2`; their total is the money field named by `matches`. */
  | 'cash_count'
  /** The transfer a customer complains about (ADR-28); set by the server, never typed by staff. */
  | 'transfer_ref';

export interface StaffFilter {
  role: 'operator';
  kind: 'maker' | 'checker';
}

/** A field is required, or required when another field has a value (`>` compares whole numbers). */
export interface RequiredIf {
  field: string;
  op: '==' | '!=' | '>';
  value: string;
}

export interface StartField {
  key: string;
  label: string;
  type: FieldType;
  required: boolean;
  requiredIf?: RequiredIf;
  options?: string[];
  staffFilter?: StaffFilter;
  /** A `cash_count` only: the key of the required money field its notes must add up to. */
  matches?: string;
  /** The heading the field is shown under, when one step has more than one block of fields. */
  section?: string;
}

export interface StartConfig {
  fields: StartField[];
}
export interface GuardConfig {
  left: string;
  op: '>' | '>=' | '<' | '<=' | '==' | '!=';
  right: string;
}
export interface HumanConfig {
  title: string;
  /** The key of a `staff` field, or `auto:maker` / `auto:checker` for the system to pick. */
  assignee: string;
  /** The fields of the form that are filled while this step is done; read only afterwards. */
  fills?: string[];
  requireNote: boolean;
  /** A note is required to approve but not to reject. `requireNote` asks for one either way. */
  requireApproveNote?: boolean;
  /** What the two decision buttons say; without them the screen says "Duyệt" and "Từ chối". */
  approveLabel?: string;
  rejectLabel?: string;
}
export interface ApiConfig {
  action: string;
  params: Record<string, string>;
}
export interface EndConfig {
  result: 'completed' | 'rejected' | 'failed';
}

export interface GraphNode {
  id: string;
  type: NodeType;
  label: string;
  position: { x: number; y: number };
  config: unknown;
}
export interface GraphEdge {
  id: string;
  from: string;
  to: string;
  label: EdgeLabel;
}
export interface WorkflowGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
}
