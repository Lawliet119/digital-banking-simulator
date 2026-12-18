/**
 * One form, filled along the way (ADR-25): every field is declared by the Start, and a Human step may name
 * the fields that are filled while it is done (`fills`). The other fields are filled by whoever starts.
 */
import type { HumanConfig, StartConfig, StartField, WorkflowGraph } from './graph.types';

export type OperatorKind = 'maker' | 'checker';

/** `auto:maker` or `auto:checker` as the person of a step: the system picks. A field key holds no `:`. */
export function autoKind(assignee: unknown): OperatorKind | null {
  return assignee === 'auto:maker' ? 'maker' : assignee === 'auto:checker' ? 'checker' : null;
}

const fillsOf = (config: unknown): string[] => (config as HumanConfig | undefined)?.fills ?? [];

/** Every field of the form, whenever it is filled. */
export const formFields = (graph: WorkflowGraph): StartField[] =>
  (graph.nodes.find(node => node.type === 'start')?.config as StartConfig | undefined)?.fields ??
  [];

/** The fields asked of whoever starts a run: those no step fills. */
export function startFields(graph: WorkflowGraph): StartField[] {
  const later = new Set(
    graph.nodes.flatMap(node => (node.type === 'human' ? fillsOf(node.config) : [])),
  );
  return formFields(graph).filter(field => !later.has(field.key));
}

/** The fields filled while the step `nodeId` is done, in the order of the form. */
export function stepFields(graph: WorkflowGraph, nodeId: string): StartField[] {
  const fills = new Set(fillsOf(graph.nodes.find(node => node.id === nodeId)?.config));
  return formFields(graph).filter(field => fills.has(field.key));
}

/**
 * A maker's step whose two ways lead to one place: there is nothing to turn down to, so only completing it
 * is heard (ADR-28). A checker's step keeps both answers: the decision is a statement of its own.
 */
export function cannotReject(graph: WorkflowGraph, nodeId: string): boolean {
  const config = graph.nodes.find(node => node.id === nodeId)?.config as HumanConfig | undefined;
  if (!config) return false;
  const byMaker =
    autoKind(config.assignee) === 'maker' ||
    formFields(graph).find(field => field.key === config.assignee)?.staffFilter?.kind === 'maker';
  const targets = new Set(graph.edges.filter(edge => edge.from === nodeId).map(edge => edge.to));
  return byMaker && targets.size === 1;
}
