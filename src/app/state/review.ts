import { Effect, Schema as S } from 'effect';
import { Command } from 'effect/ui';
import * as api from '../../services/tauriApi';
import * as review from '../../services/reviewService';
import { errorText } from '#lib/errorHandler';
import { isFileNotFoundError } from '#lib/error';
import { isDemoPath } from '#lib/demo_sentinel';
import {
  M,
  ReviewItems,
  ReviewSession,
  type ReviewSessionState,
} from '../types';
import {
  getOperationTargetPath,
  proposal,
  compareReviewChanges,
  statusToken,
  validateReviewItems,
} from './domain';
import { task } from './commands';
import { cancelCheck, runCheck } from '../terminal/check';
import type { CheckOutcome } from '../../types';

const rootPath = S.String;
async function stage(root: string, items: typeof ReviewItems.Type) {
  validateReviewItems(items);
  if (isDemoPath(root)) {
    const { stageDemoReview } = await import('#lib/demo_workspace');
    return M.ReviewReady({ review: stageDemoReview(items) });
  }
  if (!api.hasTauriIpc())
    throw Error(
      'Open Repo Wizard on desktop to stage changes against local files.'
    );
  const { backupId, changes } = await review.startReviewFromOperations(
    [...items],
    root
  );
  if (!backupId) throw Error('Could not snapshot the workspace.');
  try {
    changes.sort(compareReviewChanges);
    const originals = await Promise.all(
      changes.map(async c => {
        const path = getOperationTargetPath(c.operation);
        const text =
          'isNewFile' in c.operation && c.operation.isNewFile
            ? ''
            : await api.readFileFromBackup(backupId, path);
        return [c.id, text] as const;
      })
    );
    return M.ReviewReady({
      review: {
        backupId,
        origin: 'task',
        errorChangeId: null,
        changes,
        activeId: (changes.find(c => c.status === 'pending') ?? changes[0]).id,
        combo: 0,
        sideBySide: true,
        originals,
        error: null,
      },
    });
  } catch (e) {
    await review.cleanupBackup(backupId).catch(err => console.warn(err));
    throw e;
  }
}
export const StartReviewFromMarkdown = Command.make(
  'StartReviewFromMarkdown',
  { args: { rootPath, markdown: S.String, sourceModel: S.String } },
  ({ rootPath, markdown, sourceModel }) =>
    task('review', async () => {
      if (isDemoPath(rootPath)) {
        const { sampleResponse } = await import('#lib/demo_workspace');
        return stage(rootPath, sampleResponse(markdown, sourceModel));
      }
      if (!api.hasTauriIpc())
        throw Error(
          'Open Repo Wizard on desktop to parse and stage patches against local files.'
        );
      return stage(
        rootPath,
        (await api.parseChangesFromMarkdown(markdown, rootPath)).map(
          operation => ({ operation, sourceModel })
        )
      );
    })
);
export const StartReviewFromOps = Command.make(
  'StartReviewFromOps',
  { args: { rootPath, items: ReviewItems } },
  ({ rootPath, items }) => task('review', () => stage(rootPath, items))
);

async function verify(root: string, path: string, expected: string | null) {
  let current: string | null;
  try {
    current = await api.readFileContent(root + '/' + path);
  } catch (e) {
    if (!isFileNotFoundError(e)) throw e;
    current = null;
  }
  if (current !== expected)
    throw Error(path + ' has changed since the change was staged.');
}
/** Applies or reverts changes in order and stops at the first failure. */
async function write(
  root: string,
  state: ReviewSessionState,
  revert: boolean,
  only?: ReadonlySet<string>
): Promise<ReviewSessionState> {
  const isDemo = isDemoPath(root);
  if (isDemo !== (state.backupId === 'demo-backup'))
    throw Error('Review workspace mismatch.');
  if (!isDemo && !api.hasTauriIpc())
    throw Error('Open Repo Wizard on desktop to apply or revert local files.');
  const changes = state.changes.slice();
  const originals = new Map(state.originals);
  let errorChangeId: string | null = null,
    error: string | null = null,
    combo = state.combo;
  for (const [i, c] of changes.entries()) {
    if (
      (only && !only.has(c.id)) ||
      c.status === 'identical' ||
      (c.status === 'applied') !== revert
    )
      continue;
    const op = c.operation,
      path = getOperationTargetPath(op),
      original = originals.get(c.id) ?? '';
    try {
      if (!isDemo) {
        if (op.type === 'move') {
          await verify(root, revert ? op.toPath : op.fromPath, original);
          await verify(root, revert ? op.fromPath : op.toPath, null);
        } else {
          const before = 'isNewFile' in op && op.isNewFile ? null : original;
          await verify(
            root,
            path,
            revert ? (op.type === 'delete' ? null : proposal(op)) : before
          );
        }
        if (revert) await review.revertChange(c, state.backupId, root);
        else await review.applyChange(c, root);
      }
      changes[i] = { ...c, status: revert ? 'pending' : 'applied' };
      combo = revert ? 0 : combo + 1;
    } catch (e) {
      error = errorText(e);
      errorChangeId = c.id;
      if (!revert) changes[i] = { ...c, status: 'error' };
      combo = 0;
      break;
    }
  }
  const activeId =
    !revert && !error
      ? (changes.find(c => c.status === 'pending')?.id ?? state.activeId)
      : (errorChangeId ?? state.activeId);
  return { ...state, changes, activeId, error, errorChangeId, combo };
}
const mutate = async (
  root: string,
  state: ReviewSessionState,
  revert: boolean,
  id?: string
) =>
  M.ReviewUpdated({
    review: await write(root, state, revert, id ? new Set([id]) : undefined),
  });
const appliedSet = (s: ReviewSessionState) =>
  new Set(s.changes.filter(c => c.status === 'applied').map(c => c.id));
/**
 * Writes every pending change. If one write fails, the files this batch
 * already wrote are put back, so a failed Accept leaves the folder as it was.
 * Files stay written only when that rollback fails too.
 */
async function writeAll(root: string, state: ReviewSessionState) {
  const before = appliedSet(state);
  const next = await write(root, state, false);
  if (!next.error) return next;
  const batch = new Set([...appliedSet(next)].filter(id => !before.has(id)));
  if (!batch.size) return next;
  const undone = await write(root, { ...next, error: null }, true, batch);
  return undone.error
    ? undone
    : {
        ...undone,
        error: next.error + ' Nothing was written.',
        errorChangeId: next.errorChangeId,
        activeId: next.errorChangeId ?? undone.activeId,
      };
}
/** What each path of the change must hold on disk for its current status. */
function expectedFiles(state: ReviewSessionState) {
  const originals = new Map(state.originals);
  return state.changes.flatMap((c): [string, string | null][] => {
    const op = c.operation,
      original = originals.get(c.id) ?? '',
      applied = c.status === 'applied';
    if (op.type === 'move')
      return applied
        ? [
            [op.fromPath, null],
            [op.toPath, original],
          ]
        : [
            [op.fromPath, original],
            [op.toPath, null],
          ];
    const before = 'isNewFile' in op && op.isNewFile ? null : original;
    return [
      [
        op.filePath,
        applied ? (op.type === 'delete' ? null : proposal(op)) : before,
      ],
    ];
  });
}
/** Paths of the change whose content on disk is not what its status says. */
export async function folderDrift(root: string, state: ReviewSessionState) {
  if (isDemoPath(root) || !api.hasTauriIpc()) return [];
  const drift: string[] = [];
  for (const [path, expected] of expectedFiles(state))
    try {
      await verify(root, path, expected);
    } catch {
      // A file that cannot be read cannot be vouched for either.
      drift.push(path);
    }
  return drift;
}

// Folder writes in flight and the trial among them. A closing window waits
// for these, so it never leaves a half-written or tried change behind.
const inFlight = new Set<Promise<void>>();
let trial: { runId: string; stopped: boolean; restored: boolean } | null = null;
function tracked<T>(work: Promise<T>) {
  const settled = work.then(
    () => {},
    () => {}
  );
  inFlight.add(settled);
  void settled.then(() => inFlight.delete(settled));
  return work;
}
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
/**
 * For a closing window. Stops a trial check and waits until no file write is
 * in flight. Resolves false when the trial could not put the folder back, so
 * the window can stay open and show it.
 */
export async function settleWrites(): Promise<boolean> {
  const closing = trial;
  if (closing) closing.stopped = true;
  let idle = false;
  const pending = Promise.all([...inFlight]).then(() => {
    idle = true;
  });
  // The stop is repeated: the first one can arrive before the check started.
  while (closing && !idle) {
    await cancelCheck(closing.runId).catch(() => {});
    await Promise.race([pending, pause(200)]);
  }
  await pending;
  return closing ? closing.restored : true;
}

/**
 * Checks a staged change without accepting it: the change is tried in the
 * folder, the check runs with no TTY, then the files are put back.
 */
export async function runTrial(
  rootPath: string,
  session: ReviewSessionState,
  runId: string,
  command: string
) {
  const self = { runId, stopped: false, restored: true };
  trial = self;
  const before = appliedSet(session);
  const settle = (review: ReviewSessionState) => {
    self.restored =
      !review.error && [...appliedSet(review)].every(id => before.has(id));
    return review;
  };
  try {
    const tried = await writeAll(rootPath, session);
    if (tried.error)
      return M.TrialChecked({
        runId,
        review: settle(tried),
        outcome: null,
        error: tried.error,
      });
    let outcome: CheckOutcome | null = null,
      error: string | null = null;
    try {
      // A window that is closing skips the check and only puts the files back.
      if (self.stopped) error = 'The check was stopped.';
      else outcome = await runCheck(runId, rootPath, command);
    } catch (e) {
      error = errorText(e);
    }
    const batch = new Set([...appliedSet(tried)].filter(id => !before.has(id)));
    const review = settle(await write(rootPath, tried, true, batch));
    return M.TrialChecked({ runId, review, outcome, error });
  } catch (e) {
    self.restored = false;
    throw e;
  } finally {
    if (trial === self) trial = null;
  }
}

const batch = { rootPath, session: ReviewSession },
  one = { ...batch, id: S.String };
export const ApplyChange = Command.make(
  'ApplyChange',
  { args: one },
  ({ rootPath, session, id }) =>
    task('review', () => tracked(mutate(rootPath, session, false, id)))
);
export const RevertChange = Command.make(
  'RevertChange',
  { args: one },
  ({ rootPath, session, id }) =>
    task('review', () => tracked(mutate(rootPath, session, true, id)))
);
export const ApplyAllChanges = Command.make(
  'ApplyAllChanges',
  { args: batch },
  ({ rootPath, session }) =>
    task('review', async () =>
      M.ReviewUpdated({ review: await tracked(writeAll(rootPath, session)) })
    )
);
export const TrialCheck = Command.make(
  'TrialCheck',
  {
    args: { ...batch, runId: S.String, command: S.String },
  },
  ({ rootPath, session, runId, command }) =>
    task('review', () => tracked(runTrial(rootPath, session, runId, command)))
);
export const ResetAllChanges = Command.make(
  'ResetAllChanges',
  { args: batch },
  ({ rootPath, session }) =>
    task('review', () => tracked(mutate(rootPath, session, true)))
);
/**
 * Compares the change's files with what its statuses say is on disk. This is
 * how a watcher event on one of our own paths is told apart from an edit.
 */
export const VerifyFolder = Command.make(
  'VerifyFolder',
  { args: batch },
  ({ rootPath, session }) =>
    Effect.promise(async () =>
      M.FolderVerified({
        backupId: session.backupId,
        token: statusToken(session),
        drift: await folderDrift(rootPath, session).catch(() =>
          session.changes.map(c => getOperationTargetPath(c.operation))
        ),
      })
    )
);
export const FinishReview = Command.make(
  'FinishReview',
  { args: { backupId: S.String } },
  ({ backupId }) =>
    task('review', async () => {
      if (backupId !== 'demo-backup') {
        if (!api.hasTauriIpc())
          throw Error('Open Repo Wizard on desktop to release this backup.');
        await review.cleanupBackup(backupId);
      }
      return M.ReviewFinished();
    })
);
