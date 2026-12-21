import { afterEach, describe, expect, it, vi } from 'vitest';
import * as api from '../../services/tauriApi';
import { closeGuard } from './close_guard';

const event = () => ({ preventDefault: vi.fn() });
const deferred = <T>() => {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};
/** Lets every queued microtask and the next timer tick run. */
const settled = () => new Promise(resolve => setTimeout(resolve, 0));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Closing the window', () => {
  it('waits for the write in flight and only then destroys the window', async () => {
    const write = deferred<boolean>();
    const destroy = vi.fn(async () => {});
    const close = closeGuard({ settle: () => write.promise, destroy });
    const request = event();
    const closing = close(request);
    // Without this the webview is gone before the write finished.
    expect(request.preventDefault).toHaveBeenCalledOnce();
    await settled();
    expect(destroy).not.toHaveBeenCalled();
    write.resolve(true);
    await closing;
    expect(destroy).toHaveBeenCalledOnce();
  });

  it('joins a second request instead of destroying twice', async () => {
    const write = deferred<boolean>();
    const destroy = vi.fn(async () => {});
    const close = closeGuard({ settle: () => write.promise, destroy });
    const first = close(event()),
      second = close(event());
    expect(second).toBe(first);
    write.resolve(true);
    await first;
    expect(destroy).toHaveBeenCalledOnce();
    // A later request starts over.
    await close(event());
    expect(destroy).toHaveBeenCalledTimes(2);
  });

  it('keeps the window open when the wait says it is not safe', async () => {
    const destroy = vi.fn(async () => {});
    await closeGuard({ settle: async () => false, destroy })(event());
    expect(destroy).not.toHaveBeenCalled();
  });

  it('never traps the window when the wait itself fails', async () => {
    const destroy = vi.fn(async () => {});
    await closeGuard({
      settle: async () => {
        throw Error('ipc closed');
      },
      destroy,
    })(event());
    expect(destroy).toHaveBeenCalledOnce();
  });
});

describe('Writes a closing window waits for', () => {
  const stub = () => {
    const calls: {
      name: string;
      done: ReturnType<typeof deferred<unknown>>;
    }[] = [];
    const invoke = vi.fn((name: string) => {
      const done = deferred<unknown>();
      calls.push({ name, done });
      return done.promise;
    });
    vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke } });
    return calls;
  };

  it('settles at once when nothing is being written', async () => {
    expect(await api.settleWrites()).toBe(true);
  });

  it('holds until Accept and Undo have answered, whether they succeed or fail', async () => {
    const calls = stub();
    const accept = api.taskAccept({
      rootPath: '/repo',
      taskId: 'one',
      expectedGeneration: 2,
      stepId: 's',
      diffSha256: 'hash',
      allowNonGreen: false,
      subsetPaths: null,
    });
    const undo = api
      .taskUndoWrite({
        rootPath: '/other',
        taskId: 'two',
        expectedGeneration: 3,
      })
      .catch(error => error);
    await settled();
    expect(calls.map(c => c.name)).toEqual(['task_accept', 'task_undo_write']);
    let free = false;
    const waiting = api.settleWrites().then(() => {
      free = true;
    });
    await settled();
    expect(free).toBe(false);
    calls[0].done.resolve({ verdict_id: 'applied' });
    await accept;
    await settled();
    expect(free).toBe(false);
    calls[1].done.reject('The folder changed since Accept.');
    expect(await undo).toBe('The folder changed since Accept.');
    await waiting;
    expect(free).toBe(true);
  });

  it('does not hold the window for a run, a recheck or a discard', async () => {
    const calls = stub();
    void api.taskResult({
      rootPath: '/repo',
      taskId: 'one',
      expectedGeneration: 2,
    });
    void api.taskClearPending({
      rootPath: '/elsewhere',
      taskId: 'two',
      expectedGeneration: 3,
    });
    void api.cancelTrial('run-1');
    await settled();
    expect(calls.map(c => c.name).sort()).toEqual([
      'cancel_trial',
      'task_clear_pending',
      'task_result',
    ]);
    // None of these writes the folder, so the window may close.
    expect(await api.settleWrites()).toBe(true);
    for (const call of calls) call.done.resolve(null);
  });
});
