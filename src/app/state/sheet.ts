import { isDemoPath } from '#lib/demo_sentinel';
import type { AppModel } from '../types';
import {
  agentConfig,
  closedLoop,
  defaultAgentId,
  reviewCounts,
  reviewDelta,
} from './domain';
import { activeThread, siblingWorktreeContention } from './threads';

/**
 * The one state the task sheet shows. Every title, colour and button on the
 * sheet follows from it, and it follows from run facts alone.
 */
export type SheetState =
  | 'Draft'
  | 'Held'
  | 'Running'
  | 'Ready'
  | 'Unchecked'
  | 'Stale'
  | 'CheckFailed'
  | 'Applied'
  | 'Partial'
  | 'NoChange'
  | 'Failed'
  | 'Answer';

export function sheetState(m: AppModel): SheetState {
  const review = m.review;
  if (
    m.runs.length ||
    m.preparing === 'harness' ||
    m.preparing === 'single' ||
    // The sample only loads a recording. That is not a run in progress.
    (m.reviewBusy && !review && !isDemoPath(m.rootPath))
  )
    return 'Running';
  if (review) {
    const counts = reviewCounts(review);
    if (counts.applied)
      return counts.error || review.error ? 'Partial' : 'Applied';
    const verdict = review.harnessVerification;
    // No executed check, no verdict: a change without one is never "passed".
    if (!verdict?.checked) return 'Unchecked';
    if (verdict.stale) return 'Stale';
    return verdict.verified ? 'Ready' : 'CheckFailed';
  }
  if (m.harness?.stage === 'failed' || m.reviewError) return 'Failed';
  if (m.taskMode === 'ask' && m.single.rawMarkdown.trim()) return 'Answer';
  if (m.harness?.stage === 'empty') return 'NoChange';
  if (siblingWorktreeContention(m, m.rootPath)) return 'Held';
  return 'Draft';
}

/** The task that holds this folder while the sheet is Held. */
export const holdingThread = (m: AppModel) =>
  m.threads.find(
    s =>
      s.id !== m.activeThreadId &&
      s.worktreePath === m.rootPath &&
      (!!s.review ||
        s.reviewBusy ||
        s.runs.some(r => !!r.harness || r.mode === 'edit'))
  );

export type Tone = 'success' | 'warning' | 'danger' | 'neutral';
const plural = (n: number, word: string) =>
  n + ' ' + word + (n === 1 ? '' : 's');
const firstLine = (text: string) =>
  text
    .split('\n')
    .map(line => line.trim())
    .find(Boolean) ?? '';

/** Run facts the sheet prints. Counts come from the run, never from literals. */
export function sheetFacts(m: AppModel) {
  const review = m.review,
    verdict = review?.harnessVerification ?? m.pendingVerification ?? null,
    harness = m.harness ?? null;
  const delta = review
    ? reviewDelta(review)
    : { addedLines: 0, removedLines: 0 };
  const applied = review ? reviewCounts(review).applied : 0;
  return {
    sample: isDemoPath(m.rootPath),
    read: verdict?.packed?.length ?? harness?.packed.length ?? 0,
    changed: review?.changes.length ?? 0,
    applied,
    ...delta,
    // After the run the result's command wins over the one shown before it.
    command: verdict?.verifyCmd || harness?.command || '',
    checked: !!verdict?.checked,
    verified: !!verdict?.checked && !!verdict.verified,
    stale: !!verdict?.stale,
    tries: verdict?.turns ?? harness?.turn ?? 0,
    maxTries: verdict?.maxTurns ?? harness?.maxTurns ?? m.maxTurns ?? 2,
    diagnostic: verdict?.compactOutput ?? '',
    error: firstLine(
      (m.harness?.stage === 'failed' ? m.harness.diagnostic : '') ||
        m.reviewError ||
        ''
    ),
    branch: activeThread(m)?.branch ?? '',
  };
}
export type SheetFacts = ReturnType<typeof sheetFacts>;

/** Fixed outcome sentences. None of them claims the change is right. */
export function sheetTitle(state: SheetState, f: SheetFacts) {
  switch (state) {
    case 'Ready':
      return f.sample
        ? 'Recorded run: the change passed the check.'
        : 'The change passed your check.';
    case 'Unchecked':
      return 'Ready, not checked.';
    case 'Stale':
      return 'Files changed since the check.';
    case 'CheckFailed':
      return f.tries > 1
        ? 'The check still fails after ' + f.tries + ' tries.'
        : 'The check fails.';
    case 'Applied':
      return (
        (f.sample ? 'Simulated: ' : '') +
        plural(f.applied, 'file') +
        ' written' +
        (f.branch ? ' to ' + f.branch : '') +
        '.'
      );
    case 'Partial':
      return 'Some files could not be written.';
    case 'NoChange':
      return 'No change was made.';
    case 'Failed':
      return 'The run stopped' + (f.error ? ': ' + f.error : '.');
    default:
      return '';
  }
}

/**
 * The colour of the card icon. Emerald needs a check that executed here,
 * passed and is still current. The browser sample only shows a recording, so
 * it stays neutral.
 */
export function sheetTone(state: SheetState, f: SheetFacts): Tone {
  switch (state) {
    case 'Ready':
      return !f.sample && f.checked && f.verified && !f.stale
        ? 'success'
        : 'neutral';
    case 'Unchecked':
    case 'Stale':
      return 'warning';
    case 'CheckFailed':
    case 'Partial':
    case 'Failed':
      return 'danger';
    default:
      return 'neutral';
  }
}

export type StepState = 'pending' | 'active' | 'done' | 'failed' | 'skipped';
export interface Step {
  name: 'Read' | 'Edit' | 'Check' | 'Result';
  state: StepState;
  fact: string;
}
const resultWord: Partial<Record<SheetState, string>> = {
  Ready: 'Ready',
  Unchecked: 'Not checked',
  Stale: 'Check again',
  CheckFailed: 'Check failed',
  Applied: 'Applied',
  Partial: 'Partly written',
  NoChange: 'No change',
  Failed: 'Stopped',
};

/** Read, Edit, Check, Result: the same four steps on every surface. */
export function pipeline(m: AppModel, state = sheetState(m)): Step[] {
  const f = sheetFacts(m),
    harness = m.harness;
  const step = (name: Step['name'], s: StepState, fact = ''): Step => ({
    name,
    state: s,
    fact,
  });
  const files = (n: number) => (n ? plural(n, 'file') : '');
  if (state === 'Running') {
    const stage = harness?.stage ?? 'pack';
    // The run is over and its change is being staged for the card.
    if (!m.runs.length && m.reviewBusy)
      return [
        step('Read', 'done', files(f.read)),
        step('Edit', 'done'),
        step('Check', f.checked ? 'done' : 'skipped', f.command),
        step('Result', 'active', 'staging the change'),
      ];
    const tries =
      'try ' + Math.max(1, harness?.turn ?? 1) + ' of ' + f.maxTries;
    const edit = harness?.repairStage
      ? 'fixing what the check found · ' + tries
      : 'writing the change · ' + tries;
    if (stage === 'pack')
      return [
        step('Read', 'active', files(f.read)),
        step('Edit', 'pending'),
        step('Check', 'pending'),
        step('Result', 'pending'),
      ];
    if (stage === 'verify')
      return [
        step('Read', 'done', files(f.read)),
        step('Edit', 'done', tries),
        step('Check', 'active', harness?.command ?? ''),
        step('Result', 'pending'),
      ];
    return [
      step('Read', 'done', files(f.read)),
      step('Edit', 'active', edit),
      step('Check', 'pending'),
      step('Result', 'pending'),
    ];
  }
  const word = resultWord[state];
  if (!word)
    return (['Read', 'Edit', 'Check', 'Result'] as const).map(name =>
      step(name, 'pending')
    );
  if (state === 'Failed' || state === 'NoChange')
    return [
      step('Read', f.read ? 'done' : 'pending', files(f.read)),
      step('Edit', state === 'Failed' ? 'failed' : 'skipped'),
      step('Check', 'pending'),
      step('Result', state === 'Failed' ? 'failed' : 'done', word),
    ];
  const check: Step = !f.checked
    ? step('Check', 'skipped', 'not run')
    : f.stale
      ? step('Check', 'skipped', 'out of date')
      : f.verified
        ? step('Check', 'done', 'passed')
        : step('Check', 'failed', 'failed');
  return [
    step('Read', 'done', files(f.read)),
    step('Edit', 'done', files(f.changed)),
    check,
    step(
      'Result',
      state === 'Partial' ? 'failed' : state === 'Applied' ? 'done' : 'pending',
      word
    ),
  ];
}

const agentName = (m: AppModel) =>
  agentConfig(m, defaultAgentId(m))?.name ??
  (isDemoPath(m.rootPath) ? 'The sample agent' : 'Your agent');
const autoVerify = (m: AppModel) => m.autoVerify ?? true;

/** What pressing Run will do, in one sentence, before anything runs. */
export function planLine(m: AppModel) {
  const agent = agentName(m);
  if (!closedLoop(m))
    return agent + ' answers from the files you select. No file is changed.';
  const check = (m.verifyCmd ?? '').trim();
  if (!autoVerify(m))
    return (
      agent +
      ' reads the repo and makes the change. The check is off, so the result will be unchecked.'
    );
  return check
    ? agent + ' reads the repo, makes the change, then runs ' + check + '.'
    : agent +
        ' reads the repo and makes the change. No check was found, so the result will be unchecked.';
}

/** Why an unchecked change has no verdict. */
export function uncheckedReason(m: AppModel) {
  const review = m.review;
  if (!review?.harnessVerification)
    return 'This change came from a pasted reply. No check ran.';
  return autoVerify(m)
    ? 'No check command was found for this project.'
    : 'The check was turned off for this run.';
}
