import { Effect, Schema } from 'effect';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CheckOutcome, ReviewChange } from '../../types';
import { sampleModel } from '../testing';
import { M, type AppModel } from '../types';
import { transition } from './AppStore';
import { closeGuard } from './close_guard';
import { getOperationTargetPath, proposal, statusToken } from './domain';
import { folderDrift, settleWrites } from './review';
import { sheetState } from './sheet';

/** A folder in memory, the check in flight and what was asked of both. */
const world = vi.hoisted(() => ({
  disk: new Map<string, string>(),
  backup: new Map<string, string>(),
  finish: null as ((outcome: unknown) => void) | null,
  /** When set, writing a file waits for it. */
  gate: null as Promise<void> | null,
  writing: 0,
  checks: [] as string[],
  cancels: [] as string[],
}));
vi.mock('../../services/tauriApi', async original => ({
  ...(await original<typeof import('../../services/tauriApi')>()),
  hasTauriIpc: () => true,
  readFileContent: async (path: string) => {
    const text = world.disk.get(path);
    if (text === undefined) throw Error('No such file or directory: ' + path);
    return text;
  },
}));
vi.mock('../../services/reviewService', () => {
  const target = (change: ReviewChange, root: string) =>
    root + '/' + (change.operation as { filePath: string }).filePath;
  return {
    startReviewFromOperations: vi.fn(),
    cleanupBackup: vi.fn(),
    applyChange: async (change: ReviewChange, root: string) => {
      world.writing++;
      await world.gate;
      world.disk.set(
        target(change, root),
        (change.operation as { content: string }).content
      );
    },
    revertChange: async (change: ReviewChange, _id: string, root: string) => {
      world.disk.set(
        target(change, root),
        world.backup.get(target(change, root))!
      );
    },
  };
});
vi.mock('../terminal/check', async original => ({
  ...(await original<typeof import('../terminal/check')>()),
  runCheck: (runId: string) =>
    new Promise(resolve => {
      world.checks.push(runId);
      world.finish = resolve;
    }),
  cancelCheck: async (runId: string) => {
    world.cancels.push(runId);
    world.finish?.(outcome(null, { cancelled: true }));
    world.finish = null;
  },
}));

const outcome = (
  exitCode: number | null,
  more: Partial<CheckOutcome> = {}
): CheckOutcome => ({
  passed: exitCode === 0,
  exitCode,
  elapsedMs: 5,
  timedOut: false,
  cancelled: false,
  tail: '',
  ...more,
});
const root = '/repo';
const sample = sampleModel({ state: 'ready' });
/** The sample change staged in a real folder, with a current passing verdict. */
const ready: AppModel = {
  ...sample,
  rootPath: root,
  projectRoot: root,
  verifyCmd: 'npm test',
  worktrees: sample.worktrees.map(w =>
    w.path === sample.rootPath ? { ...w, path: root } : w
  ),
  threads: sample.threads.map(s => ({
    ...s,
    projectRoot: root,
    worktreePath: s.id === sample.activeThreadId ? root : root + '-' + s.id,
  })),
  review: {
    ...sample.review!,
    backupId: 'native-backup',
    harnessVerification: {
      ...sample.review!.harnessVerification!,
      checked: true,
      verified: true,
      stale: false,
    },
  },
};
const review = ready.review!;
const files = review.changes.map(c => ({
  path: root + '/' + getOperationTargetPath(c.operation),
  original: new Map(review.originals).get(c.id)!,
  proposal: proposal(c.operation),
}));
const onDisk = () => files.map(f => world.disk.get(f.path));
const originals = files.map(f => f.original),
  proposals = files.map(f => f.proposal);

/** Presses Check again and starts its command. */
function startTrial() {
  const started = transition(ready, M.CheckAgain());
  const job = started.jobs.find(j => j.name === 'TrialCheck');
  if (job?._tag !== 'Effect') throw Error('Expected the trial command');
  const done = Effect.runPromise(job.effect).then(message => {
    if (!Schema.is(M)(message)) throw Error('Expected a message');
    return transition(started.model, message);
  });
  return { started, done, runId: started.model.checkRun!.runId };
}
const checking = () => vi.waitFor(() => expect(world.finish).not.toBeNull());
function window() {
  const seen: (string | undefined)[][] = [];
  const destroy = vi.fn(async () => {
    seen.push(onDisk());
  });
  return {
    seen,
    destroy,
    close: closeGuard({ settle: settleWrites, destroy }),
    event: { preventDefault: vi.fn() },
  };
}

beforeEach(() => {
  world.disk.clear();
  world.backup.clear();
  world.finish = null;
  world.gate = null;
  world.writing = 0;
  world.checks.length = 0;
  world.cancels.length = 0;
  for (const f of files) {
    world.disk.set(f.path, f.original);
    world.backup.set(f.path, f.original);
  }
});

describe('Closing the window during a trial check', () => {
  it('uses a change that edits existing files', () => {
    expect(files.length).toBeGreaterThan(1);
    for (const f of files) expect(f.proposal).not.toBe(f.original);
  });

  it('stops the check, puts every file back and only then destroys the window', async () => {
    const { done, runId } = startTrial();
    await checking();
    // The trial has written the change into the folder for the check.
    expect(onDisk()).toEqual(proposals);

    const w = window();
    const first = w.close(w.event);
    // A second request while the first is settling joins it.
    expect(w.close(w.event)).toBe(first);
    expect(w.destroy).not.toHaveBeenCalled();
    await first;

    expect(w.event.preventDefault).toHaveBeenCalledTimes(2);
    expect(world.cancels).toContain(runId);
    expect(w.destroy).toHaveBeenCalledTimes(1);
    // The folder was already back when the window went away.
    expect(w.seen).toEqual([originals]);
    const after = await done;
    expect(after.model).toMatchObject({ reviewBusy: false, checkRun: null });
    expect(after.model.review!.error).toBeNull();
    expect(after.model.review!.changes.map(c => c.status)).toEqual(
      review.changes.map(() => 'pending')
    );
    // A stopped check is no result: the earlier verdict stands as it was.
    expect(after.toasts[0]).toMatchObject({ type: 'warning' });
  });

  it('skips the check when the close request arrives before it started', async () => {
    let release = () => {};
    world.gate = new Promise(resolve => (release = resolve));
    const { done } = startTrial();
    // The trial is still writing its first file.
    await vi.waitFor(() => expect(world.writing).toBe(1));
    const w = window();
    const closing = w.close(w.event);
    release();
    await closing;
    expect(world.checks).toEqual([]);
    expect(w.seen).toEqual([originals]);
    expect((await done).model.review!.error).toBeNull();
  });

  it('keeps the window open when the folder could not be put back', async () => {
    const { done } = startTrial();
    await checking();
    world.disk.set(files[0].path, 'edited by someone else');
    const w = window();
    await w.close(w.event);
    expect(w.destroy).not.toHaveBeenCalled();
    const after = await done;
    expect(after.model.review!.error).toMatch(/has changed since/);
    expect(after.toasts[0]).toMatchObject({ type: 'error' });
    // With nothing in flight the next request closes the window.
    await w.close(w.event);
    expect(w.destroy).toHaveBeenCalledTimes(1);
  });

  it('closes at once when nothing is being written, and never traps the window', async () => {
    const w = window();
    await w.close(w.event);
    expect(w.destroy).toHaveBeenCalledTimes(1);
    expect(world.cancels).toEqual([]);

    const destroy = vi.fn(async () => {});
    const broken = closeGuard({
      settle: () => Promise.reject(Error('lost the backend')),
      destroy,
    });
    await broken({ preventDefault() {} });
    expect(destroy).toHaveBeenCalledTimes(1);
    const held = closeGuard({ settle: async () => false, destroy });
    await held({ preventDefault() {} });
    expect(destroy).toHaveBeenCalledTimes(1);
  });
});

describe('A trial whose file was edited during the check', () => {
  it('cannot end green on exit 0', async () => {
    const { done } = startTrial();
    await checking();
    world.disk.set(files[0].path, files[0].proposal + '\n// edited outside');
    world.finish!(outcome(0));
    const after = await done;
    // Putting the files back refuses to overwrite the edit and reports it.
    expect(after.model.review!.error).toMatch(/has changed since/);
    expect(after.model.review!.harnessVerification).toMatchObject({
      stale: true,
    });
    expect(sheetState(after.model)).not.toBe('Ready');
    expect(after.toasts.map(t => t.title)).not.toContain(
      'The change passed your check.'
    );
  });

  it('ends green when nothing else touched the folder, then loses it to a later edit', async () => {
    const { done } = startTrial();
    await checking();
    world.finish!(outcome(0));
    const after = await done;
    expect(onDisk()).toEqual(originals);
    expect(sheetState(after.model)).toBe('Ready');
    // The trial asks for one read of its files once they are back.
    const verify = after.jobs.find(j => j.name === 'VerifyFolder');
    if (verify?._tag !== 'Effect') throw Error('Expected the folder check');
    const clean = await Effect.runPromise(verify.effect);
    expect(clean).toMatchObject({ _tag: 'FolderVerified', drift: [] });

    world.disk.set(files[1].path, 'edited after the check');
    const path = getOperationTargetPath(review.changes[1].operation);
    expect(await folderDrift(root, after.model.review!)).toEqual([path]);
    const edited = transition(
      after.model,
      M.FolderVerified({
        backupId: review.backupId,
        token: statusToken(after.model.review!),
        drift: [path],
      })
    ).model;
    expect(sheetState(edited)).toBe('Stale');
    // A deleted file is drift too.
    world.disk.delete(files[0].path);
    expect(await folderDrift(root, after.model.review!)).toHaveLength(2);
  });

  it('generates globally unique check runIds so closing a trial never cancels another window', async () => {
    const first = transition(ready, M.CheckAgain()).model.checkRun!.runId;
    const second = transition(ready, M.CheckAgain()).model.checkRun!.runId;
    expect(first).not.toBe(second);
    expect(first).toMatch(/^check-[0-9a-f-]{36}-\d+$/);

    const reviewA = transition(ready, M.RunReviewCheck()).model.checkRun!.runId;
    const reviewB = transition(ready, M.RunReviewCheck()).model.checkRun!.runId;
    expect(reviewA).not.toBe(reviewB);
    expect(reviewA).toMatch(/^check-[0-9a-f-]{36}-\d+$/);
  });
});
