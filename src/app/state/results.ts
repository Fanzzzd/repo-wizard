import { isDemoPath } from '#lib/demo_sentinel';
import { Effect, Schema as S } from 'effect';
import { Command, Component } from 'effect/ui';
import * as api from '../../services/tauriApi';
import type { TrialFile, TrialReceipt } from '../../types';
import {
  M,
  type AppMessage,
  type AppModel,
  type ReviewSessionState,
} from '../types';
import type { Transition } from './AppStore';
import type { Job } from './commands';
import { idle } from './domain';
import {
  appliedLocally,
  canAccept,
  cardActions,
  engineError,
  fileAcceptBlock,
  inertLine,
  isApplied,
} from './trial';

const str = S.String,
  bool = S.Boolean;
const target = { owner: str, rootPath: str, trialId: str };

// A failed engine call ends up on the card of the task that asked.
const engine = (
  owner: string,
  run: () => Promise<AppMessage | Component.Noop>
) =>
  Effect.tryPromise({ try: run, catch: engineError }).pipe(
    Effect.catch(error =>
      Effect.succeed(M.Failed({ scope: 'trial', error, owner }))
    )
  );

/**
 * After a refused request the engine's receipt says what state the change is
 * in: unchanged, out of date, or rolled back. The card shows that receipt
 * next to the reason.
 */
const afterRefusal = async (
  owner: string,
  rootPath: string,
  trialId: string,
  error: unknown
) => {
  const receipt = await api.getTrial(rootPath, trialId).catch(() => {
    throw error;
  });
  return M.TrialUpdated({ owner, receipt, error: engineError(error) });
};

export const Accept = Command.make(
  'AcceptTrial',
  {
    args: {
      ...target,
      allowNonGreen: bool,
      subset: S.NullOr(S.Array(str)),
    },
  },
  ({ owner, rootPath, trialId, allowNonGreen, subset }) =>
    engine(owner, async () => {
      try {
        const receipt = await api.acceptTrial(
          rootPath,
          trialId,
          allowNonGreen,
          subset ? [...subset] : null
        );
        // A subset keeps only its own files in the receipt.
        const files = subset
          ? await api.trialFiles(rootPath, trialId).catch(() => undefined)
          : undefined;
        return M.TrialUpdated({ owner, receipt, ...(files ? { files } : {}) });
      } catch (error) {
        return afterRefusal(owner, rootPath, trialId, error);
      }
    })
);

export const Undo = Command.make('UndoTrial', { args: target }, a =>
  engine(a.owner, async () => {
    try {
      const result = await api.undoTrial(a.rootPath, a.trialId);
      return M.TrialUndone({ owner: a.owner, restored: result.restored_files });
    } catch (error) {
      return afterRefusal(a.owner, a.rootPath, a.trialId, error);
    }
  })
);

/** Done keeps an applied change's undo journal. Discard deletes an unwritten change. */
export const Dismiss = Command.make(
  'DismissTrial',
  { args: { ...target, applied: bool, rerun: bool } },
  ({ owner, rootPath, trialId, applied, rerun }) =>
    Effect.promise(async () => {
      // A result the engine no longer holds is already gone, so the card
      // closes either way.
      await (applied ? api.finishTrial : api.discardTrial)(
        rootPath,
        trialId
      ).catch(() => {});
      return M.ReviewFinished({ owner, rerun });
    })
);

/** Removes a trial a refine replaced. Nothing waits for it. */
export const Forget = Command.make(
  'ForgetTrial',
  { args: { rootPath: str, trialId: str } },
  ({ rootPath, trialId }) =>
    Effect.promise(async () => {
      await api.discardTrial(rootPath, trialId).catch(() => {});
      return Component.noop;
    })
);

const RECHECK_DELAY_MS = 250;
/** Asks the engine whether the folder still matches the result. */
export const Recheck = Command.make('RecheckTrial', { args: target }, a =>
  engine(a.owner, async () => {
    // Editors and our own writes arrive as bursts of file events.
    await new Promise(resolve => setTimeout(resolve, RECHECK_DELAY_MS));
    return M.TrialUpdated({
      owner: a.owner,
      receipt: await api.getTrial(a.rootPath, a.trialId),
    });
  })
);

/** Each folder the project's tasks work in, with the results they hold. */
export const reclaimTargets = (m: AppModel) => {
  const folders = new Map<string, string[]>();
  for (const s of m.threads) {
    if (isDemoPath(s.worktreePath)) continue;
    const known = folders.get(s.worktreePath) ?? [];
    if (s.review && !s.review.sample) known.push(s.review.receipt.run_id);
    folders.set(s.worktreePath, known);
  }
  return [...folders].map(([rootPath, known]) => ({ rootPath, known }));
};

/**
 * Runs when a folder opens. The engine first settles any interrupted session,
 * then answers for the folder's last open result and for every result a task
 * saved. A result the engine no longer holds is reported as gone.
 */
export const Reclaim = Command.make(
  'ReclaimTrials',
  {
    args: {
      folders: S.Array(S.Struct({ rootPath: str, known: S.Array(str) })),
    },
  },
  ({ folders }) =>
    Effect.promise(async () => {
      if (!api.hasTauriIpc()) return Component.noop;
      const found: {
        rootPath: string;
        receipt: TrialReceipt;
        files: TrialFile[];
      }[] = [];
      const gone: string[] = [];
      for (const { rootPath, known } of folders) {
        const seen = new Set<string>();
        const keep = async (receipt: TrialReceipt) => {
          if (seen.has(receipt.run_id)) return;
          seen.add(receipt.run_id);
          const files = receipt.operations.length
            ? await api.trialFiles(rootPath, receipt.run_id).catch(() => [])
            : [];
          found.push({ rootPath, receipt, files });
        };
        let last: TrialReceipt | null;
        try {
          last = await api.reclaimTrialState(rootPath);
        } catch {
          // Another session holds this folder. Its results stay as saved.
          continue;
        }
        for (const id of known) {
          try {
            await keep(await api.getTrial(rootPath, id));
          } catch {
            gone.push(id);
          }
        }
        if (last) await keep(last);
      }
      return M.TrialsReclaimed({ found, gone });
    })
);

/** Asks the engine whether this folder's trust notice was acknowledged. */
export const CheckTrust = Command.make(
  'CheckTrust',
  { args: { rootPath: str, run: bool } },
  ({ rootPath, run }) =>
    Effect.tryPromise({
      try: async () => {
        const [trusted, notice] = await Promise.all([
          api.getFolderTrust(rootPath),
          api.trialTrustNotice(),
        ]);
        return M.TrustChecked({ rootPath, trusted, notice, run });
      },
      catch: engineError,
    }).pipe(
      Effect.catch(error => Effect.succeed(M.Failed({ scope: 'trust', error })))
    )
);

/** Records the acknowledgment. The run starts only after the engine has it. */
export const AcknowledgeTrust = Command.make(
  'AcknowledgeTrust',
  { args: { rootPath: str } },
  ({ rootPath }) =>
    Effect.tryPromise({
      try: async () => {
        await api.acknowledgeFolderTrust(rootPath);
        return M.TrustChecked({
          rootPath,
          trusted: true,
          notice: '',
          run: true,
        });
      },
      catch: engineError,
    }).pipe(
      Effect.catch(error => Effect.succeed(M.Failed({ scope: 'trust', error })))
    )
);

const firstPath = (files: readonly TrialFile[], wanted: string) =>
  files.some(f => f.path === wanted) ? wanted : (files[0]?.path ?? '');

export const freshReview = (
  receipt: TrialReceipt,
  files: readonly TrialFile[],
  answer = ''
): ReviewSessionState => ({
  receipt,
  files,
  activeId: files[0]?.path ?? '',
  sideBySide: false,
  error: null,
  answer,
});

const SAMPLE_WRITE = 'Sample: applied in memory. Your disk is untouched.';

/** Handles the messages of an open result. Returns false for any other message. */
export function updateResult(t: Transition, msg: AppMessage): boolean {
  const { model: m, patch, issue, send, notice, sound } = t;
  const session = m.review,
    owner = m.activeThreadId ?? '',
    rootPath = m.rootPath;
  const warn = (title: string) => notice(title, 'warning');
  const ids = { owner, rootPath, trialId: session?.receipt.run_id ?? '' };
  const ask = (job: Job) => {
    patch({ reviewBusy: true });
    if (session) patch({ review: { ...session, error: null } });
    issue(job);
  };
  switch (msg._tag) {
    case 'AcceptTrial':
    case 'AcceptFile': {
      if (!session || m.reviewBusy || m.runs.length) break;
      const r = session.receipt,
        one = msg._tag === 'AcceptFile' ? msg.path : null;
      const block = one
        ? fileAcceptBlock(r)
        : canAccept(r)
          ? null
          : (cardActions(r).find(a => a.id === 'accept')?.disabled ??
            'This result cannot be accepted.');
      if (block) return (warn(block), true);
      // The diff lists sanitized names. The engine wants the recorded path.
      const op = one
        ? r.operations.find(
            o => o.path === one || inertLine(o.path) === inertLine(one)
          )
        : null;
      if (one && !op) break;
      if (session.sample) {
        const receipt = appliedLocally(r, op ? [op.path] : null);
        const files = one
          ? session.files.filter(f => f.path === one)
          : session.files;
        patch({
          review: {
            ...session,
            receipt,
            files,
            activeId: firstPath(files, session.activeId),
            error: null,
          },
          view: 'workspace',
        });
        notice(SAMPLE_WRITE, 'info');
        break;
      }
      ask(
        Accept.make({
          ...ids,
          // One file was never checked by itself, so it needs explicit approval.
          allowNonGreen: !!one || !r.green,
          subset: op ? [op.path] : null,
        })
      );
      break;
    }
    case 'UndoTrial':
      if (!session || m.reviewBusy || m.runs.length) break;
      if (session.receipt.verdict_id !== 'applied') {
        warn(
          cardActions(session.receipt).find(a => a.id === 'undo')?.disabled ??
            'Nothing was applied, so there is nothing to undo.'
        );
        break;
      }
      if (session.sample) {
        patch({ review: null, view: 'workspace', single: idle });
        notice('Sample: undone in memory. Your disk is untouched.', 'info');
        break;
      }
      ask(Undo.make(ids));
      break;
    case 'DiscardTrial':
    case 'FinishReview': {
      if (!session || m.reviewBusy || m.runs.length) break;
      const applied = isApplied(session.receipt);
      // Discard is for a change that was never written.
      if (msg._tag === 'DiscardTrial' && applied) break;
      if (session.sample) {
        send(M.ReviewFinished({ owner }));
        break;
      }
      patch({ reviewBusy: true });
      issue(Dismiss.make({ ...ids, applied, rerun: false }));
      break;
    }
    case 'RecheckTrial': {
      if (!session || session.sample || m.runs.length || !rootPath) break;
      if (m.reviewBusy || (m.recheck ?? 'idle') !== 'idle') {
        // One more look once the request in flight has answered.
        if (m.recheck === 'busy') patch({ recheck: 'dirty' });
        break;
      }
      patch({ recheck: 'busy' });
      issue(Recheck.make(ids));
      break;
    }
    case 'TrialUpdated': {
      const again = m.recheck === 'dirty';
      patch({ reviewBusy: false, recheck: 'idle' });
      if (!session || session.receipt.run_id !== msg.receipt.run_id) break;
      const was = session.receipt,
        now = msg.receipt,
        files = msg.files ?? session.files;
      patch({
        review: {
          ...session,
          receipt: now,
          files,
          activeId: firstPath(files, session.activeId),
          // A reason stays until the verdict it explains changes.
          error:
            msg.error ??
            (now.verdict_id === was.verdict_id ? session.error : null),
        },
      });
      if (msg.error) notice(msg.error, 'error');
      else if (!isApplied(was) && isApplied(now)) {
        patch({ view: 'workspace', drawer: null });
        notice(now.verdict_sentence, now.green ? 'success' : 'info');
        if (now.green) sound('victory');
      } else if (now.verdict_id === 'stale' && was.verdict_id !== 'stale')
        warn(now.verdict_sentence);
      if (again) send(M.RecheckTrial());
      break;
    }
    case 'TrialUndone': {
      patch({ reviewBusy: false, recheck: 'idle' });
      if (!session) break;
      patch({
        review: null,
        view: 'workspace',
        single: idle,
        harness: null,
        drawer: null,
        confirmation: null,
      });
      notice(
        'Undo restored ' +
          msg.restored +
          (msg.restored === 1 ? ' file.' : ' files.')
      );
      send(M.RefreshFiles());
      break;
    }
    case 'ReviewFinished': {
      if (!session) break;
      const applied = isApplied(session.receipt);
      patch({
        review: null,
        reviewBusy: false,
        recheck: 'idle',
        view: 'workspace',
        legacy: '',
        refine: '',
        harness: null,
        single: idle,
        drawer: null,
        confirmation: null,
      });
      if (applied && !session.sample) send(M.RefreshFiles());
      if (msg.rerun) send(M.RunAcpSingle());
      break;
    }
    case 'ReviewReady':
      // The recorded sample result. Nothing ran here.
      if (!m.reviewBusy || session) break;
      patch({
        review: msg.review,
        reviewBusy: false,
        modal: null,
        view: 'workspace',
        drawer: null,
        reviewError: '',
      });
      notice('Sample: recorded result. Nothing ran here.', 'info');
      break;
    case 'TrialsReclaimed': {
      const found = new Map(msg.found.map(f => [f.receipt.run_id, f])),
        gone = new Set(msg.gone),
        claimed = new Set<string>();
      const settle = (review: AppModel['review']): AppModel['review'] => {
        if (!review || review.sample) return review;
        const id = review.receipt.run_id,
          hit = found.get(id);
        if (!hit) return gone.has(id) ? null : review;
        claimed.add(id);
        return {
          ...review,
          receipt: hit.receipt,
          files: hit.files,
          activeId: firstPath(hit.files, review.activeId),
        };
      };
      let threads = m.threads.map(s => {
        const review = settle(s.review);
        return review === s.review ? s : { ...s, review };
      });
      // A result no task holds goes to an idle task of its folder, so a
      // session that ended mid-run or after Accept is back on screen.
      for (const f of msg.found) {
        if (claimed.has(f.receipt.run_id)) continue;
        const free = (s: (typeof threads)[number]) =>
          s.worktreePath === f.rootPath &&
          !s.review &&
          !s.runs.length &&
          !s.reviewBusy;
        const taker =
          threads.find(s => s.id === m.activeThreadId && free(s)) ??
          threads.find(free);
        if (!taker) continue;
        claimed.add(f.receipt.run_id);
        threads = threads.map(s =>
          s === taker ? { ...s, review: freshReview(f.receipt, f.files) } : s
        );
      }
      const active = threads.find(s => s.id === m.activeThreadId);
      patch({ threads });
      if (active && active.review !== session)
        patch({
          review: active.review,
          ...(active.review ? {} : { view: 'workspace' as const }),
        });
      break;
    }
    case 'SelectChange':
      patch({ drawer: null });
      if (session?.files.some(f => f.path === msg.id))
        patch({ review: { ...session, activeId: msg.id } });
      break;
    case 'StepReviewChange': {
      if (!session || !session.files.length) break;
      const files = session.files,
        idx = Math.max(
          0,
          files.findIndex(f => f.path === session.activeId)
        );
      const next = files[(idx + msg.delta + files.length) % files.length];
      if (next && next.path !== session.activeId)
        send(M.SelectChange({ id: next.path }));
      break;
    }
    case 'ToggleDiff':
      if (session)
        patch({ review: { ...session, sideBySide: !session.sideBySide } });
      break;
    default:
      return false;
  }
  return true;
}
