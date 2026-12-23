import {
  createDemoWorkspacePatch,
  DEMO_FILES,
  DEMO_ROOT,
} from '#lib/demo_workspace';
import { estimateTokens } from '#lib/token_estimator';
import { transition } from './state/AppStore';
import { initialModel } from './state/domain';
import { M, type AppModel } from './types';
import type { TaskStep, TrialTask } from '../types';

type SampleOptions = Parameters<typeof createDemoWorkspacePatch>[0];
const full = (path: string) => DEMO_ROOT + '/' + path;

/** The browser sample as the app loads it. Tests default to the Draft state. */
export const sampleModel = (options: SampleOptions = { state: 'draft' }) =>
  transition(
    initialModel(),
    M.DemoWorkspaceLoaded({ patch: createDemoWorkspacePatch(options) })
  ).model;

export function stoppedTask(
  kind: 'retry' | 'replay' | 'follow-up' | 'missing' | 'check'
): TrialTask {
  const task = sampleModel({ state: 'steps3' }).task!;
  const [a, b, c] = task.steps;
  const first = { ...a, ask: 'alpha line' };
  const second = { ...b, ask: 'perm beta line' };
  const fourth = { ...c, id: '4', ordinal: 4, ask: 'final line' };
  const replay = kind === 'replay';
  const retry = kind === 'retry';
  const failed: TaskStep = {
    ...c,
    id: replay ? '5' : '3',
    ordinal: replay ? 5 : 3,
    run_id: 'stopped-run',
    bundle_id: 'stopped-run',
    state: 'failed',
    verdict_at_publish: 'run_stopped',
    parent: replay ? null : retry ? first.id : second.id,
    epoch: replay ? 1 : 0,
    ask: retry ? second.ask : fourth.ask,
    replayed: replay ? ['1. alpha line', '2. perm beta line'] : [],
    retry_of: retry ? second.id : null,
    replay_of: replay ? fourth.id : null,
    touched: [],
  };
  const steps = [first, second];
  if (replay) steps.push(fourth);
  if (kind !== 'missing' && kind !== 'check') steps.push(failed);
  return {
    ...task,
    root: '/repo',
    next_ordinal: failed.ordinal + 1,
    steps,
    pointer: replay ? null : second.id,
    folder_line: { ...task.folder_line, epoch: failed.epoch },
    last_attempt: {
      ...(kind === 'check' ? { check_of: second.id } : {}),
      ask: kind === 'check' ? second.ask : failed.ask,
      run_id: 'stopped-run',
      verdict_id: 'run_stopped',
      reason: 'Cancelled.',
    },
  };
}

export function unchangedAttempt(kind: 'retry' | 'replay'): TrialTask {
  const task = stoppedTask(kind);
  const failed = task.steps.pop()!;
  return {
    ...task,
    last_attempt: {
      ...task.last_attempt!,
      verdict_id: 'no_change',
      reason: null,
      parent: failed.parent,
      retry_of: failed.retry_of ?? null,
      replay_of: failed.replay_of ?? null,
      replayed: failed.replayed,
    },
  };
}

/**
 * The sample with files picked by hand, the way a question or a legacy copy
 * needs them. Edit tasks never pick files: the harness reads the repo itself.
 */
export function pickedSample(
  paths: readonly string[] = ['src/cart.js', 'src/discounts.js'],
  base: AppModel = sampleModel()
): AppModel {
  const [focus] = paths;
  return {
    ...base,
    activeFilePath: full(focus),
    content: DEMO_FILES[focus],
    fileLoading: false,
    selectedFilePaths: paths.map(full),
    context: paths.map(path => {
      const content = DEMO_FILES[path],
        tokens = estimateTokens(content);
      return {
        path,
        content,
        tokens,
        originalTokens: tokens,
        isSkeleton: false,
      };
    }),
    enabledMetaPromptIds: ['starter-tree', 'starter-reviewer'],
  };
}
