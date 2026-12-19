import { Schema as S } from 'effect';
import { Command } from 'effect/ui';
import * as api from '../../services/tauriApi';
import * as review from '../../services/reviewService';
import { errorText } from '#lib/errorHandler';
import { isFileNotFoundError } from '#lib/error';
import { computeChangeRiskScore } from '#lib/prompt_optimizer';
import {
  M,
  ReviewItems,
  ReviewSession,
  type ReviewSessionState,
} from '../types';
import { getOperationTargetPath, proposal } from './domain';
import { task } from './commands';

const rootPath = S.String;
async function stage(root: string, items: typeof ReviewItems.Type) {
  if (!items.length)
    throw Error('No patch operations found. Check the response format.');
  if (!api.hasTauriIpc() && root === '/demo/repo-wizard-demo') {
    const { readDemoFile } = await import('#lib/demo_workspace');
    const changes = items.map((item, idx) => ({
      id: `demo-staged-${idx + 1}`,
      status: 'pending' as const,
      ...(item.sourceModel ? { sourceModel: item.sourceModel } : {}),
      operation: item.operation,
    }));
    changes.sort(
      (a, b) => computeChangeRiskScore(b) - computeChangeRiskScore(a)
    );
    const originals = changes.map(c => {
      const rel = getOperationTargetPath(c.operation);
      const text =
        'isNewFile' in c.operation && c.operation.isNewFile
          ? ''
          : (readDemoFile(rel) ?? '');
      return [c.id, text] as const;
    });
    return M.ReviewReady({
      review: {
        backupId: 'demo-backup',
        changes,
        activeId: changes[0].id,
        combo: 0,
        sideBySide: true,
        originals,
        error: null,
      },
    });
  }
  if (!api.hasTauriIpc())
    throw Error(
      'Open Repo Wizard on desktop to stage patches against local files.'
    );
  const seen = new Set<string>();
  for (const { operation: op } of items) {
    const paths = op.type === 'move' ? [op.fromPath, op.toPath] : [op.filePath];
    for (const path of paths) {
      if (!path || /^(?:[\\/]|[A-Za-z]:)|(^|[\\/])\.\.([\\/]|$)/.test(path))
        throw Error('Expected a workspace-relative path · ' + path);
      if (seen.has(path))
        throw Error(
          'Multiple operations target ' + path + '. Review separately.'
        );
      seen.add(path);
    }
  }
  const { backupId, changes } = await review.startReviewFromOperations(
    [...items],
    root
  );
  if (!backupId) throw Error('Could not snapshot the workspace.');
  try {
    changes.sort(
      (a, b) => computeChangeRiskScore(b) - computeChangeRiskScore(a)
    );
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
    throw Error(path + ' has changed since staging. Review a fresh patch.');
}
async function mutate(
  root: string,
  state: ReviewSessionState,
  revert: boolean,
  id?: string
) {
  const isDemo = state.backupId === 'demo-backup';
  if (!isDemo && !api.hasTauriIpc())
    throw Error('Open Repo Wizard on desktop to apply or revert local files.');
  const changes = state.changes.slice();
  const originals = new Map(state.originals);
  let error: string | null = null,
    combo = state.combo;
  for (const [i, c] of changes.entries()) {
    if (
      (id && c.id !== id) ||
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
      if (!revert) changes[i] = { ...c, status: 'error' };
      combo = 0;
      break;
    }
  }
  const activeId =
    !revert && !error
      ? (changes.find(c => c.status === 'pending')?.id ?? state.activeId)
      : state.activeId;
  return M.ReviewUpdated({
    review: { ...state, changes, activeId, error, combo },
  });
}
const batch = { rootPath, session: ReviewSession },
  one = { ...batch, id: S.String };
export const ApplyChange = Command.make(
  'ApplyChange',
  { args: one },
  ({ rootPath, session, id }) =>
    task('review', () => mutate(rootPath, session, false, id))
);
export const RevertChange = Command.make(
  'RevertChange',
  { args: one },
  ({ rootPath, session, id }) =>
    task('review', () => mutate(rootPath, session, true, id))
);
export const ApplyAllChanges = Command.make(
  'ApplyAllChanges',
  { args: batch },
  ({ rootPath, session }) =>
    task('review', () => mutate(rootPath, session, false))
);
export const ResetAllChanges = Command.make(
  'ResetAllChanges',
  { args: batch },
  ({ rootPath, session }) =>
    task('review', () => mutate(rootPath, session, true))
);
export const FinishReview = Command.make(
  'FinishReview',
  { args: { backupId: S.String } },
  ({ backupId }) =>
    task('review', async () => {
      if (backupId !== 'demo-backup' && api.hasTauriIpc())
        await review.cleanupBackup(backupId);
      return M.ReviewFinished();
    })
);
