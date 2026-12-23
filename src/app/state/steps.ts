import type { TrialTask, TaskStep, TaskTarget, WriteTarget } from '../../types';
import type { AppModel, ReviewSessionState } from '../types';
import { canAccept, isApplied } from './trial';
export const draftBlock = 'Send or clear your draft first.';
export const locate = (task: TrialTask, id: string | null | undefined) =>
  task.steps.find(s => s.id === id && s.state === 'published');
export function failedStep(task: TrialTask) {
  const run = task.last_attempt?.run_id;
  return run
    ? task.steps.find(
        s => s.state === 'failed' && (s.run_id ?? s.bundle_id) === run
      )
    : undefined;
}
export const currentWrite = (task: TrialTask) =>
  task.writes.find(w => w.id === task.folder_line.write_id);
export const shownStep = (m: AppModel) =>
  m.task
    ? locate(
        m.task,
        m.viewing ?? m.task.pointer ?? currentWrite(m.task)?.step_id
      )
    : undefined;
export const baseStep = (task: TrialTask, step: TaskStep) => {
  const parent = locate(task, step.parent);
  return parent?.epoch === step.epoch ? parent : null;
};
export function chain(task: TrialTask, step: TaskStep | undefined) {
  const steps: TaskStep[] = [];
  while (step && steps.length < task.steps.length) {
    steps.unshift(step);
    step = locate(task, step.parent);
  }
  return steps;
}
/** One task in one folder. Only then do two generations compare. */
export const sameTask = (
  a: Pick<TrialTask, 'id' | 'root'>,
  b: Pick<TrialTask, 'id' | 'root'>
) => a.id === b.id && a.root === b.root;
/**
 * The task of the thread on screen. A task left over from another thread or
 * folder is not it, so no step, Accept or Undo can be addressed to it.
 */
export const foreignTask = (m: Pick<AppModel, 'task' | 'activeThreadId'>) =>
  !!m.task && !!m.activeThreadId && m.task.id !== m.activeThreadId;
export const targetOf = (task: TrialTask): TaskTarget => ({
  rootPath: task.root,
  taskId: task.id,
  expectedGeneration: task.generation,
});
export const writeBlock = (m: AppModel) => {
  const { task, review } = m;
  if (m.instructions.length) return draftBlock;
  if (m.viewing)
    return 'Viewing an earlier step. Return to the current step to accept.';
  if (review?.scope === 'step') return 'Select Whole change to accept.';
  if (m.runs.length || m.preparing || m.reviewBusy)
    return 'Wait for the task to finish.';
  if (!review || !canAccept(review.receipt))
    return isAppliedResult(review)
      ? 'Already written.'
      : 'This result cannot be accepted.';
  const s = task && locate(task, task.pointer);
  if (
    !task ||
    task.root !== m.rootPath ||
    task.id !== m.activeThreadId ||
    !s ||
    task.last_attempt ||
    s.diff_sha256 !== review.receipt.diff_sha256 ||
    s.bundle_id !== review.receipt.run_id
  )
    return 'Return to the current step to accept.';
  return null;
};
const isAppliedResult = (s: ReviewSessionState | null) =>
  s && isApplied(s.receipt);
export function writeTarget(m: AppModel, path?: string): WriteTarget | null {
  if (writeBlock(m) || !m.review || !m.task?.pointer) return null;
  const r = m.review.receipt;
  if (
    path !== undefined &&
    (m.review.files.filter(
      f => f.path === path && (f.operation?.path ?? path) === path
    ).length !== 1 ||
      !r.operations.some(o => o.path === path) ||
      r.operations.length < 2)
  )
    return null;
  return {
    ...targetOf(m.task),
    stepId: m.task.pointer,
    diffSha256: r.diff_sha256,
    allowNonGreen: path !== undefined || !r.green,
    subsetPaths: path === undefined ? null : [path],
  };
}
export function scopeOf(
  s: ReviewSessionState,
  step: boolean,
  path = s.activeId
): ReviewSessionState {
  const whole = s.whole ?? s.files,
    files = step ? (s.delta ?? whole) : whole;
  return {
    ...s,
    whole,
    files,
    scope: step ? 'step' : 'whole',
    activeId: files.some(f => f.path === path) ? path : (files[0]?.path ?? ''),
  };
}
