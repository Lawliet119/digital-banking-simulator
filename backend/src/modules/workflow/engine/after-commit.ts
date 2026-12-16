import type { EntityManager } from 'typeorm';

export type AfterCommit = (effect: () => Promise<void>) => void;

interface Transactional {
  run<T>(fn: (manager: EntityManager) => Promise<T>): Promise<T>;
}

/**
 * Runs `fn` in a transaction and, once it has committed, the effects it registered. Every attempt of a retried
 * transaction starts with an empty list, so only the attempt that committed has effects. An effect that fails
 * is reported and never rethrown: the answer is already the committed one.
 */
export async function runWithAfterCommit<T>(
  tx: Transactional,
  fn: (manager: EntityManager, afterCommit: AfterCommit) => Promise<T>,
  onEffectError: (error: unknown) => void,
): Promise<T> {
  let effects: (() => Promise<void>)[] = [];
  const result = await tx.run(manager => {
    const mine: (() => Promise<void>)[] = [];
    effects = mine;
    return fn(manager, effect => {
      mine.push(effect);
    });
  });
  for (const effect of effects) {
    try {
      await effect();
    } catch (error) {
      onEffectError(error);
    }
  }
  return result;
}
