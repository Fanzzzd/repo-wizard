import { isDemoPath } from '#lib/demo_sentinel';
import type { VerdictId } from '../../types';
import type { AppModel } from '../types';
import { agentConfig, closedLoop, defaultAgentId } from './domain';
import { activeThread, siblingWorktreeContention } from './threads';
import {
  checkVerdict,
  classLabels,
  inertLine,
  isApplied,
  toneOf,
  totalStat,
  verdictTitles,
} from './trial';

/**
 * The one state the task sheet shows. A result takes its words, colour and
 * buttons from the engine's receipt. The sheet adds no verdict of its own.
 */
export type SheetState =
  | 'Draft'
  | 'Held'
  | 'Trust'
  | 'Running'
  | 'Result'
  | 'Failed';

export function sheetState(m: AppModel): SheetState {
  if (m.runs.length || m.preparing === 'single') return 'Running';
  if (m.trustPrompt && m.trustPrompt === m.rootPath) return 'Trust';
  if (m.review) return 'Result';
  if (m.reviewError) return 'Failed';
  if (siblingWorktreeContention(m, m.rootPath)) return 'Held';
  return 'Draft';
}

/** The task that holds this folder while the sheet is Held. */
export const holdingThread = (m: AppModel) =>
  m.threads.find(
    s =>
      s.id !== m.activeThreadId &&
      s.worktreePath === m.rootPath &&
      (s.reviewBusy || s.runs.length > 0)
  );

export const holderMessage = (m: AppModel) =>
  (inertLine(holdingThread(m)?.title ?? '') || 'Another task') +
  ' is working in this folder.';

export type Tone = 'success' | 'warning' | 'danger' | 'neutral';
const plural = (n: number, word: string) =>
  n + ' ' + word + (n === 1 ? '' : 's');
const firstLine = (text: string) =>
  text
    .split('\n')
    .map(line => line.trim())
    .find(Boolean) ?? '';

/** Run facts the sheet prints. They come from the receipt, never from literals. */
export function sheetFacts(m: AppModel) {
  const review = m.review,
    receipt = review?.receipt ?? null,
    progress = m.harness ?? null;
  const stat = review ? totalStat(review.files) : { added: 0, removed: 0 };
  return {
    sample: isDemoPath(m.rootPath) || !!review?.sample,
    changed: receipt?.operations.length ?? 0,
    addedLines: stat.added,
    removedLines: stat.removed,
    // After the run the receipt's command wins over the one pinned before it.
    command: inertLine(
      receipt?.check_command ?? progress?.pinned?.command ?? ''
    ),
    tries: receipt?.tries ?? 0,
    maxTries: receipt?.max_tries ?? m.maxTurns ?? 1,
    error: firstLine(m.reviewError ?? ''),
    branch: activeThread(m)?.branch ?? '',
  };
}

/**
 * The sentence on the card. A result prints the engine's sentence unchanged.
 */
export function sheetTitle(m: AppModel, state = sheetState(m)) {
  if (state === 'Result' && m.review)
    return inertLine(m.review.receipt.verdict_sentence);
  if (state === 'Failed') return firstLine(m.reviewError ?? '');
  return '';
}

/** Emerald needs the receipt's own `green`. Nothing else earns it. */
export function sheetTone(m: AppModel, state = sheetState(m)): Tone {
  if (state === 'Failed') return 'danger';
  if (state !== 'Result' || !m.review) return 'neutral';
  const tone = toneOf(m.review.receipt);
  return tone === 'good' ? 'success' : tone === 'bad' ? 'danger' : 'warning';
}

export type StepState = 'pending' | 'active' | 'done' | 'failed' | 'skipped';
export interface Step {
  name: 'Copy' | 'Agent' | 'Check' | 'Result';
  state: StepState;
  fact: string;
}

const checkFacts: Partial<Record<VerdictId, [StepState, string]>> = {
  passed: ['done', 'passed'],
  passed_protected: ['skipped', 'passed, protected edits'],
  no_tests_ran: ['skipped', 'no tests ran'],
  not_checked: ['skipped', 'not run'],
  check_failed: ['failed', 'failed'],
  check_not_run: ['failed', 'could not run'],
  stale: ['skipped', 'out of date'],
};

/** Copy, Agent, Check, Result: the same four steps on every surface. */
export function pipeline(m: AppModel, state = sheetState(m)): Step[] {
  const step = (name: Step['name'], s: StepState, fact = ''): Step => ({
    name,
    state: s,
    fact,
  });
  if (state === 'Running') {
    const progress = m.harness,
      last = progress?.steps.at(-1) ?? '',
      command = inertLine(progress?.pinned?.command ?? '');
    const attempt = /^Agent attempt (\d+)/.exec(last)?.[1];
    if (/^(Setup|Check) in/.test(last) || progress?.checking)
      return [
        step('Copy', 'done'),
        step('Agent', 'done'),
        step(
          'Check',
          'active',
          last.startsWith('Setup') ? 'setup in a fresh copy' : command
        ),
        step('Result', 'pending'),
      ];
    if (attempt)
      return [
        step('Copy', 'done'),
        step(
          'Agent',
          'active',
          'try ' + attempt + ' of ' + (m.runs[0]?.maxTries ?? 1)
        ),
        step('Check', 'pending', command),
        step('Result', 'pending'),
      ];
    return [
      step('Copy', 'active', 'a private copy of the folder'),
      step('Agent', 'pending'),
      step('Check', 'pending', command),
      step('Result', 'pending'),
    ];
  }
  const receipt = state === 'Result' ? m.review?.receipt : undefined;
  if (!receipt)
    return (['Copy', 'Agent', 'Check', 'Result'] as const).map(name =>
      step(name, state === 'Failed' && name === 'Result' ? 'failed' : 'pending')
    );
  const id = receipt.verdict_id,
    word = verdictTitles[id],
    files = plural(receipt.operations.length, 'file');
  if (id === 'no_change' || id === 'run_stopped' || id === 'refused')
    return [
      step('Copy', 'done'),
      step(
        'Agent',
        id === 'no_change' ? 'done' : 'failed',
        id === 'no_change' ? 'no changes' : ''
      ),
      step('Check', 'pending'),
      step('Result', id === 'no_change' ? 'done' : 'failed', word),
    ];
  const checked = checkVerdict(receipt);
  const [checkState, checkFact] =
    checked === 'non_test_check'
      ? (['skipped', classLabels[receipt.evidence_class]] as const)
      : (checkFacts[id === 'stale' ? 'stale' : checked] ?? ['skipped', '']);
  return [
    step('Copy', 'done'),
    step('Agent', 'done', files),
    step('Check', checkState, checkFact),
    // Until Accept the last step is the user's.
    isApplied(receipt)
      ? step('Result', 'done', 'in your folder')
      : step('Result', 'pending', id === 'stale' ? word : 'your decision'),
  ];
}

const agentName = (m: AppModel) =>
  agentConfig(m, defaultAgentId(m))?.name ??
  (isDemoPath(m.rootPath) ? 'The sample agent' : 'Your agent');

/** What pressing Run will do, in one sentence, before anything runs. */
export function planLine(m: AppModel) {
  const agent = agentName(m);
  if (!closedLoop(m))
    return (
      agent +
      ' answers in a private copy of this folder. Your folder is not changed.'
    );
  const copy = agent + ' works in a private copy of this folder. ';
  if (!(m.autoVerify ?? true))
    return copy + 'The check is off, so the result will say no check ran.';
  const check = inertLine(
    (m.verifyCmd ?? '').trim() || (m.detected?.command ?? '')
  );
  return check
    ? copy + 'Then ' + check + ' runs in a second fresh copy.'
    : copy + 'No check was found, so the result will say no check ran.';
}
