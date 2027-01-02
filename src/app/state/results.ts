import type { TrialTask, TaskTarget, WriteTarget } from '../../types';
import {
  baseStep,
  locate,
  repeatStep,
  sameTask,
  scopeOf,
  targetOf,
  writeBlock,
  writeTarget,
} from './steps';
import { Confirmation, TaskIndex } from '../types';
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

import { idle } from './domain';
import { appliedLocally, engineError, inertLine } from './trial';

const str = S.String,
  bool = S.Boolean;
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

const address = { rootPath: str, taskId: str, expectedGeneration: S.Number };
const writeArgs = {
  ...address,
  stepId: str,
  diffSha256: str,
  allowNonGreen: bool,
  subsetPaths: S.NullOr(S.Array(str)),
};
export async function deltaFiles(task: TrialTask, id = task.pointer) {
  const s = locate(task, id);
  return s
    ? api.stepFiles(task.root, task.id, baseStep(task, s)?.id ?? null, s.id)
    : [];
}
async function readTask(
  task: TrialTask,
  viewing: string | null = null,
  error?: string,
  refresh = false
) {
  const { id, root } = task;
  const result = viewing
    ? await api.viewStep(root, id, viewing)
    : await api.taskResult(targetOf(task));
  const review = result
    ? {
        ...freshReview(result.receipt, result.files),
        ...('usable' in result ? { usable: result.usable === true } : {}),
        delta:
          !viewing && (task.last_attempt || !task.pointer)
            ? result.files
            : await deltaFiles(task, viewing ?? task.pointer),
      }
    : null;
  const marks: Record<string, string> = {};
  // Each view reads the whole folder, so ask for all of them at once.
  await Promise.all(
    task.steps.map(async step => {
      if (step.state !== 'published') return;
      if (step.id === (viewing ?? task.pointer) && result && !task.last_attempt)
        marks[step.id] = result.receipt.verdict_sentence;
      else if (step.verdict_at_publish !== 'passed' || step.checks?.length)
        marks[step.id] = (
          await api.viewStep(root, id, step.id)
        ).receipt.verdict_sentence;
    })
  );
  return M.TaskLoaded({
    owner: id,
    task,
    viewing,
    review,
    marks,
    refresh,
    ...(error ? { error } : {}),
  });
}
// Only unsolicited reads can be superseded. A failed write may also reload
// the result, but its conflict still belongs to the action the user took.
async function backgroundRead(task: TrialTask, refresh: boolean) {
  try {
    return await readTask(task, null, undefined, refresh);
  } catch (error) {
    const { id, root, generation } = task;
    return M.Failed({
      scope: 'trial',
      owner: id,
      error: engineError(error),
      backgroundRead: { id, root, generation },
    });
  }
}

export function superseded(
  m: AppModel,
  requested: Pick<TrialTask, 'id' | 'root' | 'generation'>
) {
  return (
    m.runs.length > 0 ||
    (!!m.task &&
      sameTask(m.task, requested) &&
      m.task.generation > requested.generation)
  );
}

export const OpenTask = Command.make(
  'OpenTask',
  { args: { rootPath: str, owner: str, error: S.optionalKey(str) } },
  a =>
    engine(a.owner, async () => {
      if (!api.hasTauriIpc()) return Component.noop;
      const task = await api.openOrCreateTask(a.rootPath, a.owner);
      return a.error
        ? readTask(task, null, a.error)
        : backgroundRead(task, false);
    })
);
export const Inspect = Command.make(
  'InspectStep',
  { args: { task: TaskIndex, stepId: str } },
  a => engine(a.task.id, () => readTask(a.task, a.stepId))
);
export const Recheck = Command.make(
  'RecheckTrial',
  { args: { task: TaskIndex } },
  ({ task }) =>
    engine(task.id, async () => {
      await new Promise(resolve => setTimeout(resolve, 250));
      return backgroundRead(task, true);
    })
);
async function change(target: TaskTarget, op: () => Promise<TrialTask>) {
  try {
    return await readTask(await op());
  } catch (error) {
    const detail = engineError(error);
    try {
      return await readTask(
        await api.openOrCreateTask(target.rootPath, target.taskId),
        null,
        detail
      );
    } catch {
      throw Error(detail);
    }
  }
}
export const Accept = Command.make('AcceptTrial', { args: writeArgs }, a =>
  engine(a.taskId, () => change(a, async () => (await api.taskAccept(a)).task))
);
export const Undo = Command.make('UndoTrial', { args: address }, a =>
  engine(a.taskId, () => change(a, () => api.taskUndoWrite(a)))
);
export const Clear = Command.make('ClearPending', { args: address }, a =>
  engine(a.taskId, () => change(a, () => api.taskClearPending(a)))
);
export const Move = Command.make(
  'MoveStep',
  { args: { ...address, target: S.NullOr(str) } },
  ({ target, ...a }) =>
    engine(a.taskId, () => change(a, () => api.useStep(a, target)))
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

/** Says which step a deletion would take with the task, by what it asked. */
function asideNotice(task: TrialTask, id: string) {
  const ask = inertLine(locate(task, id)?.ask ?? '').trim();
  const name = ask.length > 60 ? ask.slice(0, 59).trimEnd() + '…' : ask;
  return (
    'Review ' +
    (name ? 'set-aside step "' + name + '"' : 'the set-aside step') +
    ' in History, then delete again.'
  );
}

function applySample(t: Transition, target: WriteTarget) {
  const { task, review } = t.model;
  if (!task || !review) return;
  const receipt = appliedLocally(review.receipt, target.subsetPaths);
  const files = review.files.filter(f =>
    receipt.operations.some(op => op.path === f.path)
  );
  const write = {
    id: 'demo-write',
    step_id: target.stepId,
    partial: receipt.partial,
  };
  t.patch({
    task: {
      ...task,
      pointer: null,
      generation: task.generation + 1,
      redo: [],
      writes: [...task.writes, write],
      folder_line: {
        epoch: task.folder_line.epoch + 1,
        at: Date.now(),
        file_count: files.length,
        context_head: receipt.partial ? null : target.stepId,
        write_id: write.id,
      },
    },
    review: { ...freshReview(receipt, files), sample: true },
    view: 'workspace',
    drawer: null,
  });
  t.notice('Applied in memory. Your disk is untouched.', 'info');
}
export function updateResult(t: Transition, msg: AppMessage): boolean {
  const { model: m, patch, send, issue, notice } = t;
  const { task, review: session } = m;
  const sample = isDemoPath(m.rootPath);
  const busy = m.reviewBusy || !!m.runs.length || !!m.preparing;
  const warn = (text: string) => notice(text, 'warning');
  const moving = () =>
    patch({ reviewBusy: true, reviewError: '', menu: null, recheck: 'idle' });
  switch (msg._tag) {
    case 'TaskLoaded': {
      if (msg.owner !== m.activeThreadId) break;
      if (!msg.refresh && !msg.viewing && msg.task.recovery_notice)
        warn(msg.task.recovery_notice);
      if (superseded(m, msg.task)) {
        // A read that came too late opens nothing, on History or elsewhere.
        if (!msg.refresh) patch({ revealAside: null });
        break;
      }
      const again = m.recheck === 'dirty';
      if (msg.refresh && (m.viewing || m.reviewBusy)) {
        patch({ recheck: 'idle' });
        break;
      }
      const same =
        session && session.receipt.run_id === msg.review?.receipt.run_id;
      const review =
        msg.review && same && session
          ? scopeOf(
              {
                ...msg.review,
                answer: session.answer,
                sideBySide: session.sideBySide,
              },
              m.view === 'review' && session.scope === 'step',
              session.activeId
            )
          : msg.review;
      const error =
        msg.error ?? (!review ? msg.task.last_attempt?.reason : null) ?? '';
      // A deletion the engine refused asked for this read. A step set aside
      // outside this window is listed on History, so the task opens there.
      const aside =
        !msg.refresh && !msg.viewing && m.revealAside === msg.owner
          ? msg.task.displaced
          : null;
      patch({
        task: msg.task,
        marks: msg.marks,
        viewing: msg.viewing,
        storedReview: msg.viewing
          ? m.viewing
            ? (m.storedReview ?? null)
            : session
          : null,
        review,
        reviewBusy: false,
        recheck: 'idle',
        reviewError: error,
        ...(!msg.refresh
          ? {
              view: 'workspace' as const,
              drawer: null,
              confirmation: null,
              panel: aside ? ('history' as const) : ('compose' as const),
              revealAside: null,
            }
          : {}),
        ...(!msg.refresh &&
        !msg.viewing &&
        !m.instructions &&
        msg.task.last_attempt &&
        !(
          msg.task.last_attempt.verdict_id === 'no_change' &&
          repeatStep(msg.task, review?.receipt)
        ) &&
        ['no_change', 'refused'].includes(msg.task.last_attempt.verdict_id)
          ? { instructions: msg.task.last_attempt.ask }
          : {}),
      });
      if (error) notice(error, 'error');
      if (aside) notice(asideNotice(msg.task, aside), 'warning');
      if (task && task.folder_line.epoch !== msg.task.folder_line.epoch)
        send(M.RefreshFiles());
      if (again) send(M.RecheckTrial());
      break;
    }
    case 'ShowStep': {
      if (!task || busy) break;
      const step = locate(task, msg.id);
      if (!step) break;
      if (msg.id === task.pointer && !task.last_attempt) {
        send(M.ReturnStep());
        break;
      }
      patch({ menu: null, panel: 'compose' });
      if (sample) {
        const entry = m.recordings?.[step.ordinal - 1];
        if (entry)
          patch({
            storedReview: m.viewing ? (m.storedReview ?? null) : session,
            viewing: step.id,
            review: { ...entry, usable: step.epoch === task.folder_line.epoch },
          });
      } else {
        moving();
        issue(Inspect.make({ task, stepId: msg.id }));
      }
      break;
    }
    case 'ReturnStep':
      if (m.viewing && !busy) {
        patch({
          review: m.storedReview ?? null,
          storedReview: null,
          viewing: null,
          panel: 'compose',
          menu: null,
        });
        if (!sample) send(M.RecheckTrial());
      } else patch({ panel: 'compose', menu: null });
      break;
    case 'BackOne':
    case 'RedoStep':
    case 'UseStep': {
      if (
        !task ||
        busy ||
        m.instructions.length ||
        (m.viewing && msg._tag !== 'UseStep')
      )
        break;
      const current = locate(task, task.pointer);
      const target =
        msg._tag === 'UseStep'
          ? msg.target
          : msg._tag === 'RedoStep'
            ? task.redo.at(-1)
            : current
              ? (baseStep(task, current)?.id ?? null)
              : undefined;
      if (target === undefined) break;
      const step = locate(task, target);
      if (target && step?.epoch !== task.folder_line.epoch) break;
      if (sample) {
        const redo =
          current && (baseStep(task, current)?.id ?? null) === target
            ? [...task.redo, current.id]
            : task.redo.at(-1) === target
              ? task.redo.slice(0, -1)
              : [];
        patch({
          task: {
            ...task,
            pointer: target,
            redo,
            generation: task.generation + 1,
            last_attempt: null,
          },
          review: step ? (m.recordings?.[step.ordinal - 1] ?? null) : null,
          storedReview: null,
          viewing: null,
          panel: 'compose',
          view: 'workspace',
          menu: null,
        });
      } else {
        moving();
        issue(Move.make({ ...targetOf(task), target }));
      }
      break;
    }
    case 'AcceptTrial':
    case 'AcceptFile': {
      const target = writeTarget(
        m,
        msg._tag === 'AcceptFile' ? msg.path : undefined
      );
      if (!target) {
        warn(writeBlock(m) ?? 'Choose a file from the whole change.');
        break;
      }
      if (target.allowNonGreen)
        send(M.RequestConfirmation({ intent: Confirmation.Write({ target }) }));
      else send(M.WriteStep({ target }));
      break;
    }
    case 'WriteStep': {
      const target = writeTarget(m, msg.target.subsetPaths?.[0]);
      if (
        !target ||
        Object.keys(target).some(
          k =>
            JSON.stringify(target[k as keyof WriteTarget]) !==
            JSON.stringify(msg.target[k as keyof WriteTarget])
        )
      ) {
        warn('The displayed step changed. Review it again.');
        break;
      }
      if (sample) applySample(t, target);
      else {
        moving();
        issue(Accept.make(target));
      }
      break;
    }
    case 'UndoTrial':
      if (
        !task ||
        busy ||
        m.viewing ||
        m.instructions.length ||
        task.pointer ||
        !task.folder_line.write_id ||
        session?.receipt.verdict_id === 'stale'
      )
        break;
      if (sample)
        patch({
          task: {
            ...task,
            generation: task.generation + 1,
            folder_line: {
              epoch: task.folder_line.epoch + 1,
              at: null,
              file_count: 0,
              context_head: null,
              write_id: null,
            },
          },
          review: null,
          view: 'workspace',
          single: idle,
        });
      else {
        moving();
        issue(Undo.make(targetOf(task)));
      }
      break;
    case 'DiscardTrial':
      if (!task || busy || m.viewing || m.instructions.length) break;
      if (sample)
        patch({
          task: {
            ...task,
            steps: [],
            redo: [],
            pointer: null,
            last_attempt: null,
          },
          review: null,
          view: 'workspace',
          single: idle,
        });
      else {
        moving();
        issue(Clear.make(targetOf(task)));
      }
      break;
    case 'RecheckTrial':
      if (!task || sample || busy || m.viewing) break;
      if (m.recheck === 'busy') {
        patch({ recheck: 'dirty' });
        break;
      }
      if (m.recheck === 'dirty') break;
      patch({ recheck: 'busy' });
      issue(Recheck.make({ task }));
      break;
    case 'ShowDiff':
      if (session)
        patch({
          review: scopeOf(session, msg.step, msg.path),
          view: 'review',
          panel: 'compose',
          menu: null,
          drawer: null,
        });
      break;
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
