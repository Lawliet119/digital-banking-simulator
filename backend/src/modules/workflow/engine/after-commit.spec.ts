import { runWithAfterCommit } from './after-commit';

describe('runWithAfterCommit', () => {
  it('runs only the effects of the attempt that committed, after it committed', async () => {
    const events: string[] = [];
    const tx = {
      async run<T>(fn: (manager: never) => Promise<T>): Promise<T> {
        await fn(undefined as never).catch(() => events.push('rolled back'));
        const result = await fn(undefined as never);
        events.push('committed');
        return result;
      },
    };
    let attempt = 0;
    const result = await runWithAfterCommit(
      tx,
      (_manager, afterCommit) => {
        attempt += 1;
        const mine = attempt;
        afterCommit(() => {
          events.push(`effect of attempt ${mine}`);
          return Promise.resolve();
        });
        if (mine === 1) return Promise.reject(new Error('40001'));
        return Promise.resolve('ok');
      },
      () => undefined,
    );
    expect(result).toBe('ok');
    expect(events).toEqual(['rolled back', 'committed', 'effect of attempt 2']);
  });

  it('runs nothing when the transaction fails', async () => {
    const ran: string[] = [];
    const tx = {
      run: <T>(fn: (manager: never) => Promise<T>): Promise<T> => fn(undefined as never),
    };
    await expect(
      runWithAfterCommit(
        tx,
        (_manager, afterCommit) => {
          afterCommit(() => {
            ran.push('effect');
            return Promise.resolve();
          });
          return Promise.reject(new Error('boom'));
        },
        () => undefined,
      ),
    ).rejects.toThrow('boom');
    expect(ran).toEqual([]);
  });

  it('reports an effect that throws, runs the next one and still answers', async () => {
    const ran: string[] = [];
    const reported: unknown[] = [];
    const tx = {
      run: <T>(fn: (manager: never) => Promise<T>): Promise<T> => fn(undefined as never),
    };
    const result = await runWithAfterCommit(
      tx,
      (_manager, afterCommit) => {
        afterCommit(() => Promise.reject(new Error('redis down')));
        afterCommit(() => {
          ran.push('second');
          return Promise.resolve();
        });
        return Promise.resolve(42);
      },
      error => reported.push(error),
    );
    expect(result).toBe(42);
    expect(ran).toEqual(['second']);
    expect(reported).toEqual([new Error('redis down')]);
  });
});
