import type { InputIssue } from '../graph/input-validator';
import { refsIn, resolveRef } from '../graph/expression';
import type { ApiConfig, StartConfig, WorkflowGraph } from '../graph/graph.types';

/** The length a transfer description may have (ADR-18, the CHECK of `donation_notes.message`). */
const MAX_NOTE = 140;

/**
 * What a `deposit` node's `note` becomes on the transfer, or `null` for none. Cut to the column's
 * length: a longer one is refused at the start, this only serves a run that started before that.
 */
export function transferNote(raw: string | undefined): string | null {
  const clean = (raw ?? '')
    .normalize('NFC')
    .replace(/\p{Cc}/gu, ' ')
    .trim();
  const cut = Array.from(clean).slice(0, MAX_NOTE).join('').trim();
  return cut === '' ? null : cut;
}

/** The fields whose value would become a description too long for a transfer. */
export function noteIssues(graph: WorkflowGraph, input: Record<string, string>): InputIssue[] {
  const fields =
    (graph.nodes.find(node => node.type === 'start')?.config as StartConfig | undefined)?.fields ??
    [];
  const values: Record<string, string> = Object.fromEntries(fields.map(field => [field.key, '']));
  Object.assign(values, input);
  const issues = new Map<string, InputIssue>();
  for (const node of graph.nodes) {
    if (node.type !== 'api') continue;
    const config = node.config as ApiConfig;
    const template = config.action === 'deposit' ? config.params.note : undefined;
    if (!template) continue;
    const field = refsIn(template).find(name => Object.prototype.hasOwnProperty.call(values, name));
    if (!field) continue;
    let text: string;
    try {
      text = resolveRef(template, {
        input: values,
        limits: { depositApprovalThreshold: '0' },
        actor: '',
      });
    } catch {
      continue;
    }
    if (Array.from(text.trim()).length > MAX_NOTE) issues.set(field, { field, code: 'TOO_LONG' });
  }
  return [...issues.values()];
}
