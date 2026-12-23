import { Effect, Schema } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEMO_ROOT,
  SAMPLE_RUN,
  SAMPLE_TASKS,
  verdictFixture,
} from '#lib/demo_workspace';
import type { TrialReceipt, VerdictId } from '../../types';
import {
  M,
  Project,
  type AppMessage,
  type AppModel,
  type DeleteTaskOutcome,
  type Run,
} from '../types';
import { paletteItems } from '../components/CommandPalette';
import { sampleModel } from '../testing';
import { projectData, transition } from './AppStore';
import { type Job, SaveProject, watchProject } from './commands';
import { idle, initialModel, project } from './domain';
import { migrateProject } from './migrate';
import { holdingThread, sheetState, sheetTitle } from './sheet';
import { fileStat } from './trial';
import {
  activeRound,
  activeThread,
  localTree,
  projectPath,
  threadBadge,
  threadGroups,
  threadStatus,
} from './threads';

const step = (state: AppModel, ...messages: AppMessage[]) =>
  messages.reduce((m, msg) => transition(m, msg).model, state);
const demo = (state: 'draft' | 'passed' | 'applied' | 'diff' = 'passed') =>
  sampleModel({ state });
const root = '/project';
const main = localTree(root),
  linked = localTree('/managed/worktree', 'wt/feature', true);
const tree = (path: string) => ({
  name: 'project',
  path,
  isDirectory: true,
  children: [
    { name: 'index.ts', isDirectory: false, path: path + '/index.ts' },
  ],
});
const desktop = () =>
  step(
    initialModel(),
    M.LoadedWorkspace({
      rootPath: root,
      tree: tree(root),
      project,
      worktrees: [main, linked],
      version: 0,
    })
  );
const instructions = (value: string) =>
  M.SetField({ field: 'instructions', value });
const select = (id: string) => M.SelectThread({ id });
/** The engine's answer once a task's saved state is gone. */
const taskDeleted = (id: string, worktreeRemoved = false) =>
  M.TaskDeletionResult({ id, outcome: { status: 'deleted', worktreeRemoved } });
const round = (m: AppModel) => activeRound(activeThread(m)!);
const argsOf = (jobs: readonly Job[], name: string) =>
  (jobs.find(job => job.name === name) as { args?: unknown } | undefined)?.args;
const runOf = (
  id: string,
  mode: 'edit' | 'qa' = 'edit',
  rootPath = root
): Run => ({
  id,
  target: 'single',
  rootPath,
  config: { id: 'a', name: 'A', command: 'acp', args: [] },
  modelId: '',
  prompt: 'change',
  mode,
  label: 'A',
  verifyCmd: '',
  setupCommand: '',
  autoVerify: mode === 'edit',
  agentTimeoutSecs: 900,
  checkTimeoutSecs: 600,
  maxTries: mode === 'edit' ? 2 : 1,
  promptPermissions: true,
});
/** A receipt as the engine returns it: the sample's facts under a real run id. */
const receipt = (id: VerdictId, runId = 'trial-1'): TrialReceipt => ({
  ...verdictFixture(id).receipt,
  run_id: runId,
});
const files = (id: VerdictId) => [...verdictFixture(id).files];
/** The engine's last word on a run. Without a verdict the run could not finish. */
const ended = (
  id: string,
  verdict: VerdictId | null,
  runId = 'trial-1',
  error = 'The run failed.'
) =>
  M.TrialDone({
    id,
    frame: { ...idle, rawMarkdown: verdict ? 'answer' : '' },
    receipt: verdict ? receipt(verdict, runId) : null,
    files: verdict ? files(verdict) : [],
    error: verdict ? null : error,
  });
/** A run in flight on the active task. */
const live = (m: AppModel, run: Run) =>
  step({ ...m, runs: [run] }, M.AcpChunk({ id: run.id, frame: idle }));
/** A finished run with this verdict on the active task's card. */
const withVerdict = (m: AppModel, verdict: VerdictId = 'passed') => {
  const run = runOf('run-1');
  const result = step(live(m, run), ended(run.id, verdict));
  const task = demo().task!;
  return step(
    {
      ...result,
      instructions: '',
      task: {
        ...task,
        root,
        id: m.activeThreadId!,
        steps: task.steps.map(s => ({
          ...s,
          bundle_id: result.review!.receipt.run_id,
          diff_sha256: result.review!.receipt.diff_sha256,
        })),
      },
    },
    M.ThreadClockTick()
  );
};
/** A folder with a connected agent whose trust notice was acknowledged. */
const connected = (m: AppModel): AppModel => ({
  ...m,
  instructions: 'Fix it',
  agents: [
    {
      id: 'native',
      name: 'OpenCode',
      source: 'builtin',
      command: 'opencode',
      args: [],
      note: '',
      available: true,
    },
  ],
  selectedAgentId: 'native',
  probes: [
    [
      'native',
      {
        ok: true,
        agentName: 'OpenCode',
        protocolVersion: 1,
        currentModel: 'a',
        models: [],
      },
    ],
  ],
  trusted: [m.rootPath],
});
async function execute(job: Job) {
  if (job._tag !== 'Effect') throw Error('Expected an effect');
  return Effect.runPromise(job.effect);
}
async function complete(t: ReturnType<typeof transition>, name: string) {
  const job = t.jobs.find(j => j.name === name);
  if (!job) throw Error('Missing ' + name);
  const result = await execute(job);
  if (!Schema.is(M)(result)) throw Error('Expected a message from ' + name);
  return transition(t.model, result);
}
function mockDesktop() {
  const store = new Map<string, string>();
  const invoke = vi.fn(
    async (cmd: string, args: Record<string, unknown>): Promise<unknown> => {
      switch (cmd) {
        case 'list_worktrees':
          return [main, linked];
        case 'list_directory_recursive':
          return tree(String(args.path));
        case 'get_git_status':
          return { hasStagedChanges: false, hasUnstagedChanges: true };
        case 'create_worktree':
          return linked;
        case 'remove_worktree':
          if (!args.force) throw Error('Worktree has uncommitted changes.');
          return null;
        case 'task_delete':
          return args.removeWorktree && !args.force
            ? {
                status: 'refused',
                kind: 'dirty_worktree',
                can_force: true,
                reload_task: false,
                message: 'Local edits would be lost.',
              }
            : { status: 'deleted', worktreeRemoved: !!args.removeWorktree };
        case 'is_binary_file':
          return false;
        case 'read_file_content':
          return 'source';
        default:
          throw Error('Unexpected command ' + cmd);
      }
    }
  );
  vi.stubGlobal('window', {
    __TAURI_INTERNALS__: {
      invoke: (cmd: string, args: Record<string, unknown>) => invoke(cmd, args),
    },
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
    },
  });
  return { store, invoke };
}
afterEach(() => vi.unstubAllGlobals());

describe('Thread workbench', () => {
  it('binds the four sample tasks to their own goals, folders and rounds', () => {
    const m = demo('draft'),
      [hero, shipping, decimals] = m.threads;
    expect(m.threads.map(s => s.title)).toEqual(SAMPLE_TASKS.map(t => t.title));
    expect(m.threads.map(threadBadge)).toEqual([
      'Draft',
      'Draft',
      'Completed',
      'Completed',
    ]);
    expect(demo().threads.map(threadBadge)[0]).toBe('Ready');
    expect(demo('applied').threads.map(threadBadge)[0]).toBe('Applied');
    expect(m.activeThreadId).toBe(hero.id);
    expect(m.threads.map(s => s.branch)).toEqual([
      'main',
      'wt/free-shipping',
      'main',
      'main',
    ]);
    const a = step(m, instructions('preserve this draft'));
    const b = step(a, select(shipping.id));
    expect(b.instructions).toBe(SAMPLE_TASKS[1].goal);
    expect(activeThread(b)!.branch).toBe('wt/free-shipping');
    expect(b.review).toBeNull();
    // An edit task picks no files: the harness reads the repo itself.
    expect(b.selectedFilePaths).toEqual([]);
    const c = step(b, select(decimals.id));
    expect(c.instructions).toBe(SAMPLE_TASKS[2].goal);
    expect(round(c).status).toBe('applied');
    const restored = step(c, select(hero.id));
    expect(restored).toMatchObject({
      view: 'workspace',
      instructions: 'preserve this draft',
      review: null,
      rootPath: DEMO_ROOT,
    });
    // A staged change stays with its task while another one is open.
    const ready = demo();
    const away = step(
      ready,
      M.SetView({ view: 'review' }),
      select(shipping.id)
    );
    expect(away.review).toBeNull();
    expect(away.view).toBe('workspace');
    expect(step(away, select(hero.id)).review).toEqual(ready.review);
    const settled = step(demo('passed'), M.AcceptTrial());
    expect(settled.review?.receipt.verdict_id).toBe('applied');
    expect(round(settled)).toMatchObject({
      number: 1,
      status: 'applied',
      addedLines: SAMPLE_RUN.added,
      removedLines: SAMPLE_RUN.removed,
    });
    expect(round(settled).touchedFiles).toHaveLength(SAMPLE_RUN.files_changed);
    expect(settled.instructions).toBe('');
  });
  it('simulates creation, rename, same-tree threads, opt-in removal and keeping a checkout without IPC', () => {
    const { invoke } = mockDesktop();
    const before = demo('draft').worktrees.length;
    const a = step(
      demo('draft'),
      M.CreateWorktreeThread({ branchName: 'wt/local' })
    );
    const id = a.activeThreadId!,
      path = activeThread(a)!.worktreePath;
    expect(a.worktrees).toHaveLength(before + 1);
    expect(a.selectedFilePaths).toEqual([]);
    const b = step(
      a,
      M.RenameThread({ id, title: 'My change' }),
      instructions('first'),
      M.NewThread()
    );
    expect(activeThread(b)!.worktreePath).toBe(path);
    expect(b.instructions).toBe('');
    const c = step(b, M.DeleteThread({ id: b.activeThreadId! }));
    expect(c.modal).toBeNull();
    expect(c.instructions).toBe('first');
    expect(activeThread(c)!.title).toBe('My change');
    const prompt = step(c, M.DeleteThread({ id }));
    expect(prompt.modal).toBe('deleteThread');
    expect(
      step(prompt, M.DeleteThread({ id, removeWorktree: false })).worktrees
    ).toHaveLength(before + 1);
    expect(
      step(prompt, M.DeleteThread({ id, removeWorktree: true })).worktrees
    ).toHaveLength(before);
    expect(invoke).not.toHaveBeenCalled();
  });
  it('replaces the last sample task with an in-memory draft and no engine calls', () => {
    const sample = demo('draft');
    const last = activeThread(sample)!;
    const replacement = transition(
      { ...sample, threads: [last] },
      M.DeleteThread({ id: last.id })
    );
    expect(replacement.model.activeThreadId).not.toBe(last.id);
    expect(activeThread(replacement.model)).toMatchObject({
      worktreePath: DEMO_ROOT,
      autoVerify: false,
      instructions: '',
    });
    expect(replacement.jobs).toEqual([]);
  });
  it('keeps clipboard drafts isolated and clears all editable responses on Settings opt-out', () => {
    const a = step(
      demo('draft'),
      M.OpenModal({ modal: 'settings' }),
      M.ToggleLegacyClipboard(),
      M.SaveSettings(),
      M.SetTaskMode({ mode: 'clipboard' }),
      M.SetField({ field: 'legacy', value: 'draft reply' })
    );
    const b = step(a, M.NewThread());
    expect(b.legacy).toBe('');
    expect(step(b, select(a.activeThreadId!)).legacy).toBe('draft reply');
    const off = step(
      b,
      M.OpenModal({ modal: 'settings' }),
      M.ToggleLegacyClipboard(),
      M.SaveSettings(),
      select(a.activeThreadId!)
    );
    expect(off.legacy).toBe('');
    expect(off.taskMode).toBe('single');
    expect(off.composerMode).toBe('edit');
  });
  it('keeps an open result with its task while a sibling or another folder is in use', () => {
    const held = withVerdict(desktop());
    const id = held.activeThreadId!;
    expect(held.review?.receipt.run_id).toBe('trial-1');
    expect(threadBadge(activeThread(held)!)).toBe('Ready');
    // The change lives in the engine's store, so it blocks nothing here.
    const sibling = step(held, M.NewThread());
    expect(sibling.review).toBeNull();
    expect(sibling.rootPath).toBe(root);
    expect(sheetState(sibling)).toBe('Draft');
    expect(holdingThread(sibling)).toBeUndefined();
    const run = transition(connected(sibling), M.RunAcpSingle());
    expect(run.toasts).toEqual([]);
    expect(run.model.runs).toHaveLength(1);
    for (const action of [
      M.NewThreadInWorktree({ worktreePath: linked.path }),
      M.CreateWorktreeThread({ branchName: 'new' }),
    ])
      expect(transition(held, action).toasts, action._tag).toEqual([]);
    const away = step(
      held,
      M.NewThreadInWorktree({ worktreePath: linked.path })
    );
    expect(away.rootPath).toBe(linked.path);
    expect(away.review).toBeNull();
    // A task is not deleted while its result is open.
    for (const state of [held, sibling, { ...away, loading: false }]) {
      const blocked = transition(state, M.DeleteThread({ id }));
      expect(blocked.toasts[0].title).toBe(
        'Finish the run or settle the change before deleting this task.'
      );
      expect(blocked.model.threads.map(s => s.id)).toEqual(
        state.threads.map(s => s.id)
      );
    }
    expect(step(sibling, select(id)).review).toEqual(held.review);
    const sample = demo('diff');
    expect(step(sample, select(sample.threads[1].id)).review).toBeNull();
  });
  it('asks the engine whether a result still stands when its task is opened again and on reload', () => {
    const held = withVerdict(desktop());
    const id = held.activeThreadId!;
    const target = { task: held.task };
    const loaded = (verdict: VerdictId) =>
      M.TaskLoaded({
        owner: id,
        task: held.task!,
        review: { ...held.review!, receipt: receipt(verdict) },
        viewing: null,
        marks: {},
        refresh: true,
      });
    // Only the open folder is watched, so a result that sat in the
    // background is checked against the folder before it is shown as current.
    const away = step(
      held,
      M.NewThreadInWorktree({ worktreePath: linked.path })
    );
    const back = transition({ ...away, loading: false }, select(id));
    expect(back.model.rootPath).toBe(root);
    expect(argsOf(back.jobs, 'RecheckTrial')).toEqual(target);
    expect(back.model.review?.receipt.verdict_id).toBe('passed');
    // The engine's answer decides. The card turns stale and Accept goes away.
    const moved = step(back.model, loaded('stale'));
    expect(moved.review?.receipt).toMatchObject({
      verdict_id: 'stale',
      green: false,
    });
    expect(threadBadge(activeThread(moved)!)).toBe('Stale');
    expect(transition(moved, M.AcceptTrial()).jobs).toEqual([]);
    // An unchanged folder leaves the result as it was.
    const same = step(back.model, loaded('passed'));
    expect(same.review?.receipt).toMatchObject({
      verdict_id: 'passed',
      green: true,
    });
    expect(sheetState(same)).toBe('Result');
    // A sibling in the same folder asks as well when it hands the card back.
    const sibling = transition(step(held, M.NewThread()), select(id));
    expect(argsOf(sibling.jobs, 'RecheckTrial')).toEqual(target);

    // Nothing watched the folder while the app was closed. The saved task
    // keeps a pointer to the result and the engine supplies the rest.
    const saved = projectData(held);
    expect(JSON.stringify(saved)).not.toContain('export function cartTotal');
    const reloaded = transition(
      initialModel(),
      M.LoadedWorkspace({
        rootPath: root,
        tree: tree(root),
        project: saved,
        worktrees: [main, linked],
        version: 0,
      })
    );
    expect(reloaded.model.activeThreadId).toBe(id);
    expect(reloaded.model.review).toBeNull();
    expect(argsOf(reloaded.jobs, 'OpenTask')).toEqual({
      owner: id,
      rootPath: root,
    });
    expect(
      step(reloaded.model, loaded('stale')).review?.receipt.verdict_id
    ).toBe('stale');
  });
  it('saves validated timeouts per task and restores defaults on a new task', () => {
    const first = step(
      desktop(),
      M.SetTimeoutSecs({ field: 'agentTimeoutSecs', value: '15' }),
      M.SetTimeoutSecs({ field: 'checkTimeoutSecs', value: '20' })
    );
    const next = step(first, M.NewThread());
    expect(next).toMatchObject({
      agentTimeoutSecs: 900,
      checkTimeoutSecs: 600,
    });
    const saved = projectData(next);
    const reloaded = step(
      initialModel(),
      M.LoadedWorkspace({
        rootPath: root,
        tree: tree(root),
        project: saved,
        worktrees: [main, linked],
        version: 0,
      }),
      select(first.activeThreadId!)
    );
    expect(reloaded).toMatchObject({
      agentTimeoutSecs: 15,
      checkTimeoutSecs: 20,
    });
  });

  it('runs and settles a task in the default managed worktree', () => {
    const worktreePath =
      '/home/user/.repo-wizard/worktrees/project-12345678/task';
    const task = step(
      {
        ...desktop(),
        worktrees: [main, localTree(worktreePath, 'task', true)],
      },
      M.NewThreadInWorktree({ worktreePath })
    );
    const running = step(
      connected({ ...task, loading: false }),
      M.RunAcpSingle()
    );
    expect(running.runs[0].rootPath).toBe(worktreePath);
    const finished = step(running, ended(running.runs[0].id, 'passed'));
    const settled = step(
      finished,
      M.SettleThread({ id: finished.activeThreadId!, settled: true })
    );
    expect(activeThread(settled)).toMatchObject({
      worktreePath,
      settled: true,
      review: { receipt: { verdict_id: 'passed' } },
    });
  });

  it('lets one task at a time work in a folder and frees it when the receipt arrives', () => {
    const a = connected(desktop());
    const aId = a.activeThreadId!;
    const run = runOf('bg-edit');
    const running = live(a, run);
    const sibling = step(running, M.NewThread(), instructions('second edit'));
    // The engine holds one lock per folder while it works there.
    for (const action of [M.RunAcpSingle(), M.RunAgain(), M.AskQuestion()]) {
      const blocked = transition(sibling, action);
      expect(blocked.jobs, action._tag).toEqual([]);
      expect(blocked.model.runs, action._tag).toEqual([]);
      expect(blocked.toasts[0].title, action._tag).toBe(
        holdingThread(sibling)!.title + ' is working in this folder.'
      );
    }
    // The sheet is Held and names the task that holds the folder.
    expect(sheetState(sibling)).toBe('Held');
    expect(holdingThread(sibling)?.id).toBe(aId);
    expect(sheetState(running)).toBe('Running');
    expect(holdingThread(running)).toBeUndefined();

    // The receipt of the background run lands on its own task only.
    const done = transition(sibling, ended(run.id, 'passed'));
    expect(done.model.review).toBeNull();
    expect(done.model.instructions).toBe('second edit');
    expect(done.model.single.rawMarkdown).toBe('');
    const owner = done.model.threads.find(s => s.id === aId)!;
    expect(owner).toMatchObject({
      unread: true,
      runs: [],
      review: { receipt: { run_id: 'trial-1', verdict_id: 'passed' } },
    });
    expect(threadBadge(owner)).toBe('Ready');
    // The folder is free again: an open result holds no lock.
    expect(sheetState(done.model)).toBe('Draft');
    expect(holdingThread(done.model)).toBeUndefined();
    expect(transition(done.model, M.RunAcpSingle()).model.runs).toHaveLength(1);

    // While an Accept is writing, its card stays in front until the engine answers.
    const writing = step(withVerdict(a), M.AcceptTrial());
    expect(writing.reviewBusy).toBe(true);
    for (const action of [
      M.NewThread(),
      M.NewThreadInWorktree({ worktreePath: linked.path }),
    ]) {
      const waiting = transition(writing, action);
      expect(waiting.toasts[0].title, action._tag).toBe(
        'Wait for the current operation to finish.'
      );
      expect(waiting.model.activeThreadId).toBe(aId);
      expect(waiting.model.rootPath).toBe(root);
    }
    const written = step(
      writing,
      M.TaskLoaded({
        owner: aId,
        task: { ...writing.task!, pointer: null },
        review: { ...writing.review!, receipt: receipt('applied') },
        viewing: null,
        marks: {},
      })
    );
    expect(threadBadge(activeThread(written)!)).toBe('Applied');
    expect(step(written, M.NewThread()).review).toBeNull();
  });
  it('closes a result cleanly and records only the written files on the completed round', () => {
    const sample = demo('diff');
    // A discarded change leaves the task a draft again, with its goal.
    const discarded = step(sample, M.DiscardTrial());
    expect(discarded.review).toBeNull();
    expect(round(discarded)).toMatchObject({
      status: 'draft',
      touchedFiles: [],
    });
    expect(discarded.instructions).toBe(sample.instructions);
    // One file of two: the round records that file and its lines only.
    const [first] = sample.review!.files;
    const partial = step(
      sample,
      M.AcceptFile({ path: first.path }),
      M.Confirm()
    );
    expect(partial.review?.receipt).toMatchObject({
      verdict_id: 'applied',
      partial: true,
      green: false,
    });
    const stat = fileStat(first);
    expect(round(partial)).toMatchObject({
      status: 'applied',
      summary: 'Applied 1 file',
      touchedFiles: [first.path],
      addedLines: stat.added,
      removedLines: stat.removed,
    });
    expect(stat.added).toBeLessThan(34);
  });
  it('refuses main and shared worktree removal and creates a default when the last thread goes away', () => {
    const m = desktop(),
      id = m.activeThreadId!;
    const refused = transition(m, M.DeleteThread({ id, removeWorktree: true }));
    expect(refused.jobs).toEqual([]);
    expect(refused.model.activeThreadId).toBe(id);
    // The task leaves once the engine has dropped its state, not before.
    const asked = transition(
      step(m, instructions('old')),
      M.DeleteThread({ id })
    );
    expect(asked.jobs.map(job => job.name)).toEqual(['DeleteTask']);
    expect(asked.model).toMatchObject({
      activeThreadId: id,
      instructions: 'old',
      worktreeBusy: true,
    });
    const empty = step(asked.model, taskDeleted(id));
    expect(empty.threads).toHaveLength(1);
    expect(empty.activeThreadId).not.toBe(id);
    expect(empty.instructions).toBe('');
    expect(empty.worktreeBusy).toBe(false);
    const sample = step(demo(), M.NewThread());
    expect(
      step(
        sample,
        M.DeleteThread({ id: sample.activeThreadId!, removeWorktree: true })
      ).threads
    ).toEqual(sample.threads);
  });
  it('offers guarded checkout removal only after the last user settles, retaining both tasks', async () => {
    const { invoke } = mockDesktop();
    const first = step(
      desktop(),
      M.NewThreadInWorktree({ worktreePath: linked.path })
    );
    const second = step({ ...first, loading: false }, M.NewThread());
    const id = second.activeThreadId!;
    expect(id).not.toBe(first.activeThreadId);
    const one = transition(
      second,
      M.SettleThread({ id: first.activeThreadId!, settled: true })
    );
    expect(argsOf(one.jobs, 'CheckWorktree')).toBeUndefined();
    const last = transition(one.model, M.SettleThread({ id, settled: true }));
    expect(argsOf(last.jobs, 'CheckWorktree')).toEqual({
      worktreePath: linked.path,
      id,
    });
    const checked = (clean: boolean) =>
      M.WorktreeChecked({ id, worktreePath: linked.path, clean });
    expect(step(last.model, checked(false)).modal).toBeNull();
    expect(step(last.model, M.NewThread(), checked(true)).modal).toBeNull();
    const offer = step(last.model, checked(true));
    expect(offer.modal).toBe('cleanupWorktree');
    expect(step(offer, M.CloseModal()).worktrees).toContainEqual(linked);
    const confirm = transition(offer, M.CleanupWorktree({ id }));
    expect(argsOf(confirm.jobs, 'DeleteTask')).toBeUndefined();
    expect(argsOf(confirm.jobs, 'RemoveWorktree')).toMatchObject({
      force: false,
      keepTask: true,
    });
    const dirty = await complete(confirm, 'RemoveWorktree');
    expect(dirty.model.forceRequired).toBe(false);
    expect(dirty.model.worktrees).toContainEqual(linked);
    expect(invoke).toHaveBeenCalledWith('remove_worktree', {
      repoPath: root,
      worktreePath: linked.path,
      force: false,
    });
    invoke.mockResolvedValueOnce(null);
    const removed = await complete(
      transition(dirty.model, M.CleanupWorktree({ id })),
      'RemoveWorktree'
    );
    expect(removed.model.rootPath).toBe(root);
    expect(removed.model.worktrees).toEqual([main]);
    expect(
      removed.model.threads.filter(
        x => x.worktreePath === linked.path && x.settled
      )
    ).toHaveLength(2);
    expect(
      projectData(removed.model).threads?.filter(
        x => x.worktreePath === linked.path
      )
    ).toHaveLength(2);
  });

  it('runs list, status, create, guarded removal and explicit dirty retry through IPC', async () => {
    const { invoke } = mockDesktop();

    const opened = await complete(
      transition(initialModel(), M.OpenProject({ rootPath: root })),
      'RefreshFiles'
    );
    expect(invoke).toHaveBeenCalledWith('list_worktrees', { repoPath: root });
    expect(opened.model.gitStatus?.hasUnstagedChanges).toBe(true);
    const start = { ...opened.model, worktrees: [main] };
    const create = await complete(
      transition(
        start,
        M.CreateWorktreeThread({ branchName: 'wt/feature', baseRef: 'HEAD~1' })
      ),
      'CreateWorktree'
    );
    expect(invoke).toHaveBeenCalledWith('create_worktree', {
      repoPath: root,
      branchName: 'wt/feature',
      baseRef: 'HEAD~1',
    });
    expect(create.model.rootPath).toBe(linked.path);
    expect(create.model.fileTree).toBeNull();
    const { model: m } = await complete(create, 'RefreshFiles');
    expect(m.files).toEqual([linked.path + '/index.ts']);
    expect(invoke).toHaveBeenCalledWith('get_git_status', {
      repoPath: linked.path,
    });
    const id = m.activeThreadId!;
    const prompt = step(m, M.DeleteThread({ id }));
    expect(prompt.forceRequired).toBe(false);
    const force = M.DeleteThread({ id, removeWorktree: true, force: true });
    expect(transition(prompt, force).jobs).toHaveLength(0);
    const asked = transition(
      prompt,
      M.DeleteThread({ id, removeWorktree: true })
    );
    expect(asked.jobs.map(job => job.name)).toEqual(['DeleteTask']);
    expect(invoke).not.toHaveBeenCalledWith(
      'remove_worktree',
      expect.anything()
    );
    const dirty = await complete(asked, 'DeleteTask');
    const args = {
      rootPath: linked.path,
      repoPath: root,
      taskId: id,
      expectedGeneration: null,
      removeWorktree: true,
    };
    expect(invoke).toHaveBeenLastCalledWith('task_delete', {
      ...args,
      force: false,
    });
    expect(dirty.model).toMatchObject({
      forceRequired: true,
      modal: 'deleteThread',
      activeThreadId: id,
      worktreeBusy: false,
    });
    const removed = await complete(
      transition(dirty.model, force),
      'DeleteTask'
    );
    expect(invoke).toHaveBeenLastCalledWith('task_delete', {
      ...args,
      force: true,
    });
    expect(invoke.mock.calls.map(([name]) => name)).not.toContain(
      'remove_worktree'
    );
    expect(removed.model.rootPath).toBe(root);
    expect(removed.model.threads).toHaveLength(1);
    expect(removed.model.worktrees).toEqual([main]);
  });
  it('persists by project and restores the active linked checkout without storing live buffers or the sample', async () => {
    const { store } = mockDesktop();
    const a = step(desktop(), instructions('main draft'));
    const { model: b } = await complete(
      transition(a, M.NewThreadInWorktree({ worktreePath: linked.path })),
      'RefreshFiles'
    );
    const path = b.files[0];
    const m = step(
      b,
      instructions('linked draft'),
      M.ToggleSkeleton({ path }),
      M.ReadFile({ path }),
      M.SetTaskMode({ mode: 'single' })
    );
    const data = projectData(m);
    expect(data.threads?.[0]).not.toHaveProperty('runs');
    expect(data.threads?.[0]).not.toHaveProperty('content');
    await execute(SaveProject.make({ rootPath: projectPath(m), data }));
    await execute(
      SaveProject.make({ rootPath: DEMO_ROOT, data: projectData(demo()) })
    );
    expect(store.size).toBe(1);
    expect([...store.values()][0]).not.toContain(DEMO_ROOT);
    const load = await complete(
      transition(initialModel(), M.OpenProject({ rootPath: root })),
      'RefreshFiles'
    );
    expect(load.model.rootPath).toBe(linked.path);
    const restored = await complete(load, 'RefreshFiles');
    expect(restored.model).toMatchObject({
      activeThreadId: m.activeThreadId,
      instructions: 'linked draft',
      activeFilePath: path,
      taskMode: 'single',
      skeletonFilePaths: [path],
      recentProjects: [root],
    });
    expect(restored.jobs.map(j => j.name)).toEqual(
      expect.arrayContaining(['ReadFile', 'ReadContext'])
    );
    expect(step(restored.model, select(a.activeThreadId!)).instructions).toBe(
      'main draft'
    );
  });
  it('routes background output to the correct thread and ignores stale file results', () => {
    const a = desktop(),
      id = a.activeThreadId!;
    const run = runOf('active', 'qa');
    const asking = live(a, run);
    expect(round(asking).status).toBe('running');
    const b = step(
      asking,
      M.NewThread(),
      instructions('next task'),
      M.FileLoaded({ version: a.fileVersion, content: 'stale', media: null })
    );
    // A question changes nothing: its answer arrives with a no-change receipt.
    const done = step(b, ended(run.id, 'no_change'));
    const owner = done.threads.find(s => s.id === id)!;
    expect(owner.unread).toBe(true);
    expect(threadStatus(owner)).toBe('review');
    expect(threadBadge(owner)).toBe('No change');
    expect(activeThread(step(done, select(id)))?.unread).toBe(false);
    expect(done.single.rawMarkdown).toBe('');
    expect(done.content).toBe('');
    expect(done.instructions).toBe('next task');
    const opened = step(done, select(id));
    expect(opened.single.rawMarkdown).toBe('answer');
    expect(opened.review?.answer).toBe('answer');
  });
  it('puts the result of a background run only on its owning task, across folders', () => {
    const source = desktop();
    const id = source.activeThreadId!;
    const run = runOf('background');
    const other = {
      ...step(
        live(source, run),
        M.NewThreadInWorktree({ worktreePath: linked.path }),
        instructions('elsewhere')
      ),
      loading: false,
    };
    expect(other.rootPath).toBe(linked.path);
    // Another folder is not held by the run.
    expect(sheetState(other)).toBe('Draft');
    const finished = transition(other, ended(run.id, 'check_failed'));
    expect(finished.model.review).toBeNull();
    expect(finished.model.reviewBusy).toBe(false);
    expect(finished.model.instructions).toBe('elsewhere');
    expect(finished.model.activeThreadId).toBe(other.activeThreadId);
    expect(threadBadge(finished.model.threads.find(s => s.id === id)!)).toBe(
      'Failed'
    );
    const resumed = step(finished.model, select(id));
    expect(resumed.review?.files).toHaveLength(2);
    expect(resumed.view).toBe('workspace');
    expect(sheetState(resumed)).toBe('Result');
    expect(sheetTitle(resumed)).toBe('The check failed.');
  });
  it('uses responsive drawers and clamps both persistent rail widths across thread changes', () => {
    const m = step(
      demo(),
      M.ResizeRail({ rail: 'left', width: 500 }),
      M.ResizeRail({ rail: 'right', width: 20 }),
      M.ToggleLeftRail(),
      M.NewThread()
    );
    expect(m).toMatchObject({
      leftRailWidth: 300,
      rightRailWidth: 220,
      leftRailOpen: false,
    });
    const narrow = step(m, M.SetPaneWidth({ width: 390 }), M.ToggleLeftRail());
    expect(narrow.drawer).toBe('threads');
    expect(step(narrow, M.ToggleRightRail()).drawer).toBe('inspector');
    expect(step(narrow, M.SetPaneWidth({ width: 1200 })).drawer).toBeNull();
  });
});

describe('Thread triage', () => {
  const settle = (id: string, settled = true) =>
    M.SettleThread({ id, settled });
  const archive = (id: string, archived = true) =>
    M.ArchiveThread({ id, archived });
  const filter = (mode: AppModel['threadFilterMode']) =>
    M.SetThreadFilterMode({ mode });
  /** A question ready to send. The folder's trust notice is not yet answered. */
  const ready = (): AppModel => ({
    ...connected(desktop()),
    instructions: 'Explain retry rules',
    taskMode: 'ask',
    composerMode: 'qa',
    trusted: [],
  });
  const agreed = M.TrustChecked({
    rootPath: root,
    trusted: true,
    notice: '',
    run: true,
  });
  const status = (m: AppModel) => threadStatus(activeThread(m)!);

  it('groups pinned threads once, excludes archives and keeps execution independent of triage', () => {
    const m = demo(),
      [hero, shipping, decimals, empty] = m.threads;
    expect(m.threads.map(threadStatus)).toEqual([
      'review',
      'idle',
      'done',
      'done',
    ]);
    expect(threadBadge(activeThread(demo('diff'))!)).toBe('Ready');
    const pinned = step(m, M.PinThread({ id: shipping.id, pinned: true }));
    expect(
      threadGroups(pinned).groups.map(g => [g.title, g.items.map(s => s.id)])
    ).toEqual([
      ['Pinned', [shipping.id]],
      ['Active', [hero.id, decimals.id]],
    ]);
    // Without a pinned or running thread the default view is one unlabelled list.
    expect(
      threadGroups(m).groups.map(g => [g.title, g.items.map(s => s.id)])
    ).toEqual([['', [hero.id, shipping.id, decimals.id]]]);
    const triaged = step(pinned, settle(decimals.id), archive(shipping.id));
    expect(triaged.worktrees).toBe(m.worktrees);
    expect(threadGroups(triaged).lists.active).toEqual([hero]);
    expect(
      threadGroups(step(triaged, filter('settled'))).groups[0].items.map(
        s => s.id
      )
    ).toEqual([decimals.id, empty.id]);
    expect(
      threadGroups(step(triaged, filter('archived'))).groups[0].items[0]
    ).toMatchObject({ id: shipping.id, pinned: true });
    expect(
      threadGroups(step(triaged, filter('all'))).groups[0].items
    ).toHaveLength(4);
    const restored = step(
      triaged,
      archive(shipping.id, false),
      M.PinThread({ id: shipping.id, pinned: false }),
      settle(decimals.id, false)
    );
    expect(restored.threads).toEqual(m.threads);
    expect(
      threadGroups(step(restored, filter('done'))).groups[0].items
    ).toEqual([decimals]);
  });
  it('keeps the filter menu in the thread drawer, closes it on a pick and resets search and status together', () => {
    const narrow = step(
      demo(),
      M.SetPaneWidth({ width: 390 }),
      M.ToggleLeftRail()
    );
    expect(narrow.drawer).toBe('threads');
    // Any other menu still closes under a drawer.
    expect(step(narrow, M.Menu({ menu: 'actions' })).menu).toBeNull();
    const open = step(narrow, M.Menu({ menu: 'threads' }));
    expect(open.menu).toBe('threads');
    const searching = step(
      open,
      M.SetField({ field: 'threadFilter', value: 'shipp' })
    );
    expect(searching.menu).toBe('threads');
    const picked = step(searching, filter('all'));
    expect(picked).toMatchObject({
      menu: null,
      drawer: 'threads',
      threadFilterMode: 'all',
      threadFilter: 'shipp',
    });
    expect(threadGroups(picked).groups[0].items.map(s => s.title)).toEqual([
      SAMPLE_TASKS[1].title,
    ]);
    expect(step(picked, M.ResetThreadFilter())).toMatchObject({
      threadFilterMode: 'active',
      threadFilter: '',
      drawer: 'threads',
    });
    // A pick from the palette leaves an unrelated menu alone.
    expect(step(demo(), M.Menu({ menu: 'actions' }), filter('done')).menu).toBe(
      'actions'
    );
    const shown = (m: AppModel) =>
      paletteItems(m)
        .filter(item => item.action._tag === 'SetThreadFilterMode')
        .map(item => item.title);
    expect(shown(demo())).toEqual([
      'Show working tasks',
      'Show done tasks',
      'Show settled tasks',
      'Show archived tasks',
      'Show all tasks',
    ]);
    expect(shown(step(demo(), filter('settled')))).toContain(
      'Show active tasks'
    );
  });

  it('targets the selected thread in the palette and reverses the same actions', () => {
    let m = demo('draft');
    const id = m.activeThreadId!;
    for (const title of [
      'Pin task',
      'Settle task',
      'Mark task unread',
      'Archive task',
      'Unarchive task',
      'Unsettle task',
      'Unpin task',
    ]) {
      const command = paletteItems(m).find(item => item.title === title)!;
      expect(command.action).toMatchObject({ id });
      m = step(m, command.action);
    }
    expect(activeThread(m)).toMatchObject({
      unread: true,
      archived: false,
      settled: false,
      pinned: false,
    });
  });

  it('keeps the failure of a background run on its owner through restore', () => {
    const m = ready(),
      id = m.activeThreadId!;
    const started = step(m, M.RunAcpSingle(), agreed);
    expect(started.runs).toHaveLength(1);
    const result = step(
      started,
      M.NewThread(),
      ended(started.runs[0].id, null, '', 'timeout')
    );
    const owner = result.threads.find(s => s.id === id)!;
    expect(owner.unread).toBe(true);
    expect(threadStatus(owner)).toBe('failed');
    expect(owner.reviewError).toBe('timeout');
    expect(status(result)).toBe('idle');
    const restored = step(
      initialModel(),
      M.LoadedWorkspace({
        rootPath: root,
        tree: tree(root),
        project: projectData(result),
        version: 0,
        worktrees: [main],
      })
    );
    expect(status(step(restored, select(id)))).toBe('failed');
  });

  it('round-trips triage and decodes old projects with all four flags absent', () => {
    const m = desktop(),
      id = m.activeThreadId!;
    const tagged = step(
      m,
      M.PinThread({ id, pinned: true }),
      settle(id),
      archive(id),
      M.MarkThreadUnread({ id })
    );
    const data = JSON.parse(JSON.stringify(projectData(tagged)));
    function restore() {
      return step(
        initialModel(),
        M.LoadedWorkspace({
          rootPath: root,
          tree: tree(root),
          version: 0,
          worktrees: [main],
          project: Schema.decodeUnknownSync(Project)(data),
        })
      );
    }
    const restored = restore();
    expect(restored.threads.find(s => s.id === id)).toMatchObject({
      pinned: true,
      settled: true,
      archived: true,
      unread: true,
      updatedAt: activeThread(m)!.updatedAt,
    });
    // The list hides a settled or archived task, so the project opens on a
    // fresh draft and the hidden one stays a click away.
    expect(restored.activeThreadId).not.toBe(id);
    expect(activeThread(restored)).toMatchObject({
      settled: false,
      archived: false,
      worktreePath: root,
    });
    expect(threadGroups(restored).lists.active.map(s => s.id)).toEqual([
      restored.activeThreadId,
    ]);
    expect(activeThread(step(restored, select(id)))!.unread).toBe(false);
    for (const key of ['pinned', 'settled', 'archived', 'unread'])
      delete data.threads[0][key];
    expect(activeThread(restore())).toMatchObject({
      pinned: false,
      settled: false,
      archived: false,
      unread: false,
    });
  });

  it('resumes on preparation, new rounds and failures, guards live runs and ignores stale results', () => {
    const m = ready(),
      id = m.activeThreadId!;
    const hidden = step(m, settle(id), archive(id));
    for (const action of [
      M.RunAcpSingle(),
      M.Failed({ scope: 'prompt', error: 'packing failed' }),
    ]) {
      expect(activeThread(step(hidden, action))).toMatchObject({
        settled: false,
        archived: false,
      });
    }
    // The first press waits for the trust answer, then the run starts.
    const preparing = step(hidden, M.RunAcpSingle());
    expect(preparing.runs).toEqual([]);
    const running = step(preparing, agreed);
    expect(running.runs).toHaveLength(1);
    for (const state of [preparing, running]) {
      expect(status(state)).toBe('working');
      expect(
        threadGroups(step(state, filter('working'))).groups[0].items
      ).toEqual(state.threads);
      expect(transition(state, settle(id)).toasts[0].title).toBe(
        'Wait for the active run to finish before settling.'
      );
      expect(transition(state, archive(id)).toasts[0].title).toBe(
        'Finish the run or settle the change before archiving.'
      );
    }
    const failure = ended(running.runs[0].id, null, '', 'offline');
    const other = step(running, M.NewThread(), failure);
    const failed = other.threads.find(s => s.id === id)!;
    expect(threadBadge(failed)).toBe('Failed');
    expect(failed.unread).toBe(true);
    const opened = step(other, select(id), failure);
    expect(activeThread(opened)!.unread).toBe(false);
    expect(status(opened)).toBe('failed');
    expect(status(step(opened, M.RunAcpSingle()))).toBe('working');
    expect(status(step(opened, M.EditGoal()))).toBe('idle');
  });

  it('keeps an open result out of the archive and brings a hidden task back when its run starts', () => {
    const m = desktop(),
      id = m.activeThreadId!;
    const hidden = step(m, settle(id), archive(id));
    const run = runOf('hidden-run');
    const running = live(hidden, run);
    expect(activeThread(running)).toMatchObject({
      archived: false,
      settled: false,
    });
    const reviewing = step(running, ended(run.id, 'passed'));
    const settled = step(reviewing, settle(id));
    expect(activeThread(settled)).toMatchObject({
      settled: true,
      review: { receipt: { run_id: 'trial-1' } },
    });
    for (const state of [
      running,
      reviewing,
      settled,
      step(settled, M.NewThread()),
    ]) {
      const blocked = transition(state, archive(id));
      expect(blocked.toasts[0].title).toBe(
        'Finish the run or settle the change before archiving.'
      );
      expect(blocked.jobs).toEqual([]);
      expect(blocked.model.worktrees).toBe(m.worktrees);
    }
    // Once the change is closed the task can be put away.
    const closed = step(
      reviewing,
      M.DiscardTrial(),
      M.TaskLoaded({
        owner: id,
        task: { ...reviewing.task!, pointer: null },
        review: null,
        viewing: null,
        marks: {},
      }),
      archive(id)
    );
    expect(closed.review).toBeNull();
    expect(activeThread(closed)?.archived).toBe(true);
  });
});

describe('Opening another project', () => {
  const other = '/second';
  const passed = () => sampleModel({ state: 'passed' });
  const jobsNamed = (jobs: readonly Job[], name: string) =>
    jobs
      .filter(job => job.name === name)
      .map(job => (job as { args?: unknown }).args);
  const cleanedProject = () => {
    const first = step(
      desktop(),
      M.NewThreadInWorktree({ worktreePath: linked.path })
    );
    const second = step({ ...first, loading: false }, M.NewThread());
    const id = second.activeThreadId!;
    const cleaned = step(
      second,
      M.SettleThread({ id: first.activeThreadId!, settled: true }),
      M.SettleThread({ id, settled: true }),
      M.WorktreeChecked({ id, worktreePath: linked.path, clean: true }),
      M.CleanupWorktree({ id }),
      M.WorktreeRemoved({ id, keepTask: true })
    );
    expect(cleaned.worktrees).toEqual([main]);
    expect(threadGroups(cleaned).lists.settled).toHaveLength(2);
    return { ...cleaned, loading: false };
  };
  const expectHomeDraft = (t: ReturnType<typeof transition>) => {
    const { model: m, jobs } = t;
    expect(t.toasts).toEqual([]);
    expect(m).toMatchObject({ rootPath: root, task: null, instructions: '' });
    expect(activeThread(m)).toMatchObject({
      worktreePath: root,
      branch: main.branch,
      settled: false,
      archived: false,
      autoVerify: true,
    });
    expect(round(m).status).toBe('draft');
    expect(threadGroups(m).lists.settled).toHaveLength(2);
    expect(watchProject(m).deps?.[0]).toBe(root);
    expect(jobsNamed(jobs, 'OpenTask')).toEqual([
      { owner: m.activeThreadId, rootPath: root },
    ]);
    for (const name of ['RefreshFiles', 'DetectCheck'])
      for (const args of jobsNamed(jobs, name))
        expect(args).toMatchObject({ rootPath: root });
  };

  it('keeps the main folder usable when deleting its last task after cleanup', () => {
    const home = cleanedProject();
    const id = home.activeThreadId!;
    const loaded = step(
      home,
      M.TaskLoaded({
        owner: id,
        task: { ...passed().task!, id, root, pointer: null, steps: [] },
        review: null,
        viewing: null,
        marks: {},
      }),
      instructions('old goal')
    );
    const deleting = transition(loaded, M.DeleteThread({ id }));
    expect(argsOf(deleting.jobs, 'DeleteTask')).toMatchObject({
      id,
      rootPath: root,
    });
    const deleted = transition(deleting.model, taskDeleted(id));
    expectHomeDraft(deleted);
    expect(deleted.model.activeThreadId).not.toBe(id);
    expect(projectData(deleted.model).activeThreadId).toBe(
      deleted.model.activeThreadId
    );
    const next = transition(deleted.model, M.NewThread());
    expectHomeDraft(next);
    expect(next.model.activeThreadId).not.toBe(deleted.model.activeThreadId);
  });

  it('opens a fresh main draft when the saved project contains only removed history', () => {
    const saved = projectData(cleanedProject());
    const threads = saved.threads!.filter(s => s.settled);
    expectHomeDraft(
      open(
        initialModel(),
        root,
        {
          ...saved,
          threads,
          activeThreadId: threads[0].id,
          instructions: 'retained goal',
        },
        [main]
      )
    );
  });

  it('does not invent a checkout when Git marks even the project folder prunable', () => {
    const gone = open(initialModel(), root, project, [
      { ...main, prunable: true },
    ]);
    expect(gone.model).toMatchObject({
      activeThreadId: null,
      rootPath: '',
      loading: false,
    });
    expect(gone.model.openError).toContain('no longer available');
    expect(gone.jobs.map(j => j.name)).not.toContain('OpenTask');
    expect(gone.jobs.map(j => j.name)).not.toContain('DetectCheck');
  });

  it('refuses to unsettle or unarchive history in a removed worktree', () => {
    const home = cleanedProject();
    const id = threadGroups(home).lists.settled[0].id;
    const archived = step(home, M.ArchiveThread({ id, archived: true }));
    for (const [m, message] of [
      [home, M.SettleThread({ id, settled: false })],
      [archived, M.ArchiveThread({ id, archived: false })],
    ] as const) {
      const refused = transition(m, message);
      expect(refused.model.threads).toEqual(m.threads);
      expect(threadGroups(refused.model).lists.active.map(s => s.id)).toEqual([
        home.activeThreadId,
      ]);
      expect(refused.jobs).toEqual([]);
      expect(refused.toasts).toEqual([
        expect.objectContaining({
          title: expect.stringContaining('worktree was removed'),
        }),
      ]);
    }
  });

  it('starts new tasks on main when the previous checkout is missing or prunable', () => {
    const start = step(
      desktop(),
      M.NewThreadInWorktree({ worktreePath: linked.path })
    );
    for (const worktrees of [[main], [main, { ...linked, prunable: true }]]) {
      const gone = { ...start, loading: false, worktrees };
      const explicit = transition(
        gone,
        M.NewThreadInWorktree({ worktreePath: linked.path })
      );
      expect(explicit.jobs).toEqual([]);
      expect(explicit.model.threads).toEqual(gone.threads);
      expect(explicit.toasts[0]?.title).toMatch(/no longer available|removed/);
      const next = transition(gone, M.NewThread());
      expect(next.model.rootPath).toBe(root);
      expect(next.model.threads).toHaveLength(gone.threads.length + 1);
      expect(argsOf(next.jobs, 'OpenTask')).toEqual({
        owner: next.model.activeThreadId,
        rootPath: root,
      });
      expect(argsOf(next.jobs, 'DetectCheck')).toEqual({ rootPath: root });
      expect(argsOf(next.jobs, 'RefreshFiles')).toMatchObject({
        rootPath: root,
      });
    }
  });
  it('switches away when Git drops the current checkout and ignores its delayed result', () => {
    const home = desktop();
    const away = step(
      home,
      M.NewThreadInWorktree({ worktreePath: linked.path })
    );
    const id = away.activeThreadId!;
    for (const worktrees of [[main], [main, { ...linked, prunable: true }]]) {
      const changed = transition(
        away,
        M.LoadedWorkspace({
          version: away.loadVersion,
          rootPath: linked.path,
          worktrees,
          tree: tree(linked.path),
          project: null,
        })
      );
      const m = changed.model;
      expect(m.activeThreadId).toBe(home.activeThreadId);
      expect(m.fileTree).toBeNull();
      expect(watchProject(m).deps?.[0]).toBe(root);
      expect(threadGroups(m).lists.active.map(s => s.id)).toEqual([
        home.activeThreadId,
      ]);
      for (const name of ['OpenTask', 'RefreshFiles', 'DetectCheck'])
        expect(argsOf(changed.jobs, name)).toMatchObject({ rootPath: root });
      const late = transition(
        m,
        M.TaskLoaded({
          owner: id,
          task: { ...passed().task!, id, root: linked.path },
          review: passed().review,
          viewing: null,
          marks: {},
        })
      );
      expect(late.model.threads).toEqual(m.threads);
      expect(late.jobs).toEqual([]);
      expect(late.toasts).toEqual([]);
    }
  });

  it('prefers a live sibling, then main, then another checkout over creating a draft', () => {
    const extra = localTree('/other', 'other', true);
    const home = { ...desktop(), worktrees: [main, linked, extra] };
    const start = (m: AppModel, worktreePath: string) =>
      step({ ...m, loading: false }, M.NewThreadInWorktree({ worktreePath }));
    const sibling = start(home, linked.path);
    const other = start(sibling, extra.path);
    const current = start(other, linked.path);
    const id = current.activeThreadId!;
    const remove = (m: AppModel) =>
      step(m, M.DeleteThread({ id }), taskDeleted(id)).activeThreadId;
    const available = { ...current, loading: false };
    expect(remove(available)).toBe(sibling.activeThreadId);
    const settled = step(
      available,
      M.SettleThread({ id: sibling.activeThreadId!, settled: true })
    );
    expect(remove(settled)).toBe(home.activeThreadId);
    const archived = step(
      settled,
      M.ArchiveThread({ id: home.activeThreadId!, archived: true })
    );
    expect(remove(archived)).toBe(other.activeThreadId);
  });
  /** The first project, seventeen generations into a three-step task. */
  const deep = () => {
    const m = desktop();
    const recorded = sampleModel({ state: 'steps3' });
    return step(
      {
        ...m,
        task: {
          ...recorded.task!,
          root,
          id: m.activeThreadId!,
          generation: 17,
        },
        marks: { '1': 'The check passed in a fresh copy.' },
        review: recorded.review,
        setupCommand: 'npm ci',
        promptPermissions: false,
        maxTurns: 5,
      },
      M.ThreadClockTick()
    );
  };
  /** A project as the folder picker loads it over the one that was open. */
  const open = (
    from: AppModel,
    rootPath = other,
    saved: Project = project,
    worktrees = [localTree(rootPath)]
  ) => {
    const opening = transition(from, M.OpenProject({ rootPath }));
    return transition(
      opening.model,
      M.LoadedWorkspace({
        rootPath,
        tree: tree(rootPath),
        project: saved,
        worktrees,
        version: opening.model.loadVersion,
      })
    );
  };
  const stepControls = [
    M.BackOne(),
    M.RedoStep(),
    M.UseStep({ target: null }),
    M.ShowStep({ id: '1' }),
    M.ShowStep({ id: '3' }),
    M.UndoTrial(),
    M.DiscardTrial(),
    M.AcceptTrial(),
    M.RecheckTrial(),
  ];

  it('hands every step control to the new folder and none to the one before', () => {
    const first = deep();
    expect(first.task).toMatchObject({ root, generation: 17 });
    expect(first.task!.steps.map(s => s.id)).toEqual(['1', '2', '3']);
    const opened = open(first);
    const m = opened.model,
      id = m.activeThreadId!;
    expect(m.rootPath).toBe(other);
    expect(m.threads.map(s => s.worktreePath)).toEqual([other]);
    // Nothing of the first project's task is on screen or on the new thread.
    for (const state of [m, activeThread(m)!])
      expect(state).toMatchObject({
        task: null,
        viewing: null,
        activeStep: null,
        storedReview: null,
        review: null,
        marks: {},
        recordings: [],
        setupCommand: '',
        promptPermissions: true,
        maxTurns: 2,
      });
    expect(sheetState(m)).toBe('Draft');
    expect(jobsNamed(opened.jobs, 'OpenTask')).toEqual([
      { owner: id, rootPath: other },
    ]);
    // Until the engine answers for this folder no control addresses a step.
    for (const action of stepControls)
      expect(transition(m, action).jobs, action._tag).toEqual([]);

    // The engine answers with the new folder's own task at generation 1.
    const own = { ...passed().task!, id, root: other, generation: 1 };
    const loaded = step(
      m,
      M.TaskLoaded({
        owner: id,
        task: own,
        review: passed().review,
        viewing: null,
        marks: {},
      })
    );
    expect(loaded.task).toEqual(own);
    expect(loaded.task!.steps.map(s => s.id)).toEqual(['1']);
    const target = { rootPath: other, taskId: id, expectedGeneration: 1 };
    const back = transition(loaded, M.BackOne());
    expect(jobsNamed(back.jobs, 'MoveStep')).toEqual([
      { ...target, target: null },
    ]);
    const accept = transition(loaded, M.AcceptTrial());
    expect(jobsNamed(accept.jobs, 'AcceptTrial')).toMatchObject([
      { ...target, stepId: '1' },
    ]);
    const written = {
      ...loaded,
      review: null,
      task: {
        ...own,
        pointer: null,
        folder_line: { ...own.folder_line, write_id: 'write-1' },
      },
    };
    expect(
      jobsNamed(transition(written, M.UndoTrial()).jobs, 'UndoTrial')
    ).toEqual([target]);
    const sent = [back, accept, transition(written, M.UndoTrial())].flatMap(t =>
      t.jobs.map(job => (job as { args?: unknown }).args)
    );
    expect(JSON.stringify(sent)).not.toContain(root);
  });

  it('compares generations only within one task and drops a task that is not the thread’s own', () => {
    const first = deep();
    const m = open(first).model,
      id = m.activeThreadId!;
    const own = { ...passed().task!, id, root: other, generation: 1 };
    const answer = (task: typeof own) =>
      M.TaskLoaded({
        owner: id,
        task,
        review: passed().review,
        viewing: null,
        marks: {},
      });
    // Another thread's task never stays, whatever put it there.
    const foreign: AppModel = {
      ...m,
      task: first.task!,
      marks: first.marks!,
      viewing: '2',
      storedReview: first.review,
    };
    for (const action of stepControls) {
      const after = transition(foreign, action);
      expect(after.jobs, action._tag).toEqual([]);
      expect(after.model, action._tag).toMatchObject({
        task: null,
        viewing: null,
        marks: {},
      });
    }
    expect(step(foreign, answer(own)).task).toEqual(own);
    // The same id in another folder is another task too: seventeen there
    // does not outrank one here.
    const moved: AppModel = { ...m, task: { ...own, root, generation: 17 } };
    expect(step(moved, answer(own)).task).toEqual(own);
    // Within one task an older answer still loses to a newer one.
    const ahead = step(m, answer({ ...own, generation: 4 }));
    expect(step(ahead, answer(own)).task?.generation).toBe(4);
    expect(
      step(ahead, answer({ ...own, generation: 5 })).task?.generation
    ).toBe(5);
  });

  it('opens no task in a worktree that was cleaned up and shows its history without an error', async () => {
    const { invoke } = mockDesktop();
    const inTree = step(
      desktop(),
      M.NewThreadInWorktree({ worktreePath: linked.path })
    );
    const id = inTree.activeThreadId!;
    const home = inTree.threads.find(s => s.worktreePath === root)!.id;
    const offered = step(
      { ...inTree, loading: false },
      M.SettleThread({ id, settled: true }),
      M.WorktreeChecked({ id, worktreePath: linked.path, clean: true }),
      M.CleanupWorktree({ id })
    );
    expect(offered.worktreeBusy).toBe(true);
    const cleaned = step(offered, M.WorktreeRemoved({ id, keepTask: true }));
    expect(cleaned).toMatchObject({ rootPath: root, activeThreadId: home });
    expect(cleaned.worktrees).toEqual([main]);
    const kept = projectData(cleaned);
    expect(kept.threads?.find(s => s.id === id)).toMatchObject({
      settled: true,
      worktreePath: linked.path,
    });

    // Another project, then this one again. Git no longer lists the worktree.
    const away = open(cleaned).model;
    const reopened = open(away, root, kept, [main]);
    expect(reopened.toasts).toEqual([]);
    expect(jobsNamed(reopened.jobs, 'OpenTask')).toEqual([
      { owner: home, rootPath: root },
    ]);
    const m = reopened.model;
    expect(m).toMatchObject({ rootPath: root, activeThreadId: home });
    expect(m.threads.find(s => s.id === id)).toMatchObject({
      settled: true,
      task: null,
      worktreePath: linked.path,
    });
    // The engine is asked about the folder that exists and about no other.
    const engine = async (name: string) => {
      if (name === 'open_or_create_task')
        return { ...passed().task!, id: home, root, steps: [], pointer: null };
      if (name === 'task_result') return null;
      throw Error('No such file or directory (os error 2)');
    };
    invoke.mockImplementation(engine as never);
    let settled = reopened;
    for (const job of reopened.jobs.filter(j => j.name === 'OpenTask')) {
      const result = await execute(job);
      if (!Schema.is(M)(result)) throw Error('Expected a message');
      settled = transition(settled.model, result);
      expect(settled.toasts).toEqual([]);
    }
    expect(settled.model.task).toMatchObject({ id: home, root });
    const asked = invoke.mock.calls.filter(
      ([name]) => name === 'open_or_create_task'
    );
    expect(asked.map(([, args]) => args.rootPath)).toEqual([root]);

    // The settled task is history: one calm line, no engine call, no error.
    const picked = transition(settled.model, select(id));
    expect(picked.toasts).toEqual([
      {
        title: 'This worktree was removed. The task history is kept.',
        type: 'info',
      },
    ]);
    expect(picked.jobs).toEqual([]);
    expect(picked.model).toMatchObject({
      rootPath: root,
      activeThreadId: home,
      reviewError: '',
    });
    // A folder Git lists but that is gone from disk is not opened either.
    const gone = open(away, root, kept, [main, { ...linked, prunable: true }]);
    expect(gone.toasts).toEqual([]);
    expect(jobsNamed(gone.jobs, 'OpenTask')).toEqual([
      { owner: home, rootPath: root },
    ]);
  });

  it('opens on a task the list shows, so the rail and the terminal name the same one', () => {
    const inTree = step(
      desktop(),
      M.NewThreadInWorktree({ worktreePath: linked.path })
    );
    const id = inTree.activeThreadId!;
    const home = inTree.threads.find(s => s.worktreePath === root)!.id;
    // Settled in a worktree that stays on disk: the task remains selected.
    const settled = step(
      { ...inTree, loading: false },
      M.SettleThread({ id, settled: true })
    );
    expect(settled.activeThreadId).toBe(id);
    const saved = projectData(settled);
    expect(saved.activeThreadId).toBe(id);
    const reopened = open(open(settled).model, root, saved, [main, linked]);
    const m = reopened.model;
    expect(reopened.toasts).toEqual([]);
    // The project comes back on the open task, in its folder and on its branch.
    expect(m).toMatchObject({ activeThreadId: home, rootPath: root });
    expect(activeThread(m)!.branch).toBe(main.branch);
    const { lists } = threadGroups(m);
    expect(lists.active.map(s => s.id)).toEqual([home]);
    expect(lists.settled.map(s => s.id)).toEqual([id]);
    // The settled task still has its folder, so its result is brought back.
    expect(jobsNamed(reopened.jobs, 'OpenTask')).toEqual(
      expect.arrayContaining([
        { owner: home, rootPath: root },
        { owner: id, rootPath: linked.path },
      ])
    );
    const picked = transition(m, select(id));
    expect(picked.toasts).toEqual([]);
    expect(picked.model).toMatchObject({
      activeThreadId: id,
      rootPath: linked.path,
    });
    expect(activeThread(picked.model)!.branch).toBe(linked.branch);
  });
});

describe('A worktree removed outside the app', () => {
  const passed = () => sampleModel({ state: 'passed' });
  const argsIn = (job: Job) => (job as { args?: unknown }).args;
  const jobsNamed = (jobs: readonly Job[], name: string) =>
    jobs.filter(job => job.name === name).map(argsIn);
  /** Every argument the commands carry, to look for a folder among them. */
  const sent = (jobs: readonly Job[]) => JSON.stringify(jobs.map(argsIn));
  const taskOf = (m: AppModel, id: string) => m.threads.find(s => s.id === id)!;
  /** One task on main and the active one in the linked checkout. */
  const inCheckout = () => {
    const home = desktop();
    const away = step(
      home,
      M.NewThreadInWorktree({ worktreePath: linked.path })
    );
    return {
      homeId: home.activeThreadId!,
      id: away.activeThreadId!,
      away: { ...away, loading: false },
    };
  };
  /** What a refresh answers once the checkout is gone from disk. */
  const missing = (m: AppModel, worktrees?: AppModel['worktrees']) =>
    M.LoadedWorkspace({
      version: m.loadVersion,
      rootPath: linked.path,
      tree: { name: '', path: linked.path, isDirectory: true },
      project: null,
      missing: true,
      ...(worktrees ? { worktrees } : {}),
    });
  /** The desktop after the checkout was removed behind the app's back. */
  const removed =
    (list: AppModel['worktrees'] | null, error: string) =>
    async (cmd: string, args: Record<string, unknown>) => {
      const path = String(args.path ?? args.repoPath);
      switch (cmd) {
        case 'list_directory_recursive':
          if (path === linked.path) throw error;
          return tree(path);
        case 'list_worktrees':
          // Git cannot run inside a folder that no longer exists.
          if (path !== root || !list) throw 'fatal: not a git repository';
          return list;
        case 'get_git_status':
          if (path !== root) throw 'fatal: not a git repository';
          return { hasStagedChanges: false, hasUnstagedChanges: false };
        default:
          throw Error('Unexpected command ' + cmd);
      }
    };
  const notFound =
    'An internal error occurred: No such file or directory (os error 2)';
  const movedNotice = {
    title: 'This worktree was removed. The task history is kept.',
    type: 'info',
  };
  const stoppingNotice = {
    title: 'The worktree of New task was removed. Its run is stopping.',
    type: 'warning',
  };

  it('asks Git from the project folder and leaves a checkout that is gone', async () => {
    const { invoke } = mockDesktop();
    const { away, homeId } = inCheckout();
    const outcomes: [AppModel['worktrees'] | null, string][] = [
      // `git worktree remove`: Git drops the entry.
      [[main], notFound],
      // The folder was deleted: Git keeps the entry and calls it prunable.
      [[main, { ...linked, prunable: true }], notFound],
      // Git cannot answer at all. The missing folder speaks for itself.
      [null, notFound],
      // The system's sentence is not one the app knows. Git's list decides.
      [[main], 'An internal error occurred: Datei nicht gefunden'],
    ];
    for (const [list, error] of outcomes) {
      invoke.mockClear();
      invoke.mockImplementation(removed(list, error) as never);
      const refresh = transition(away, M.RefreshFiles());
      expect(argsOf(refresh.jobs, 'RefreshFiles')).toMatchObject({
        rootPath: linked.path,
        projectRoot: root,
        restore: false,
      });
      const moved = await complete(refresh, 'RefreshFiles');
      expect(
        invoke.mock.calls
          .filter(([cmd]) => cmd === 'list_worktrees')
          .map(([, args]) => args.repoPath)
      ).toEqual([root]);
      const m = moved.model;
      expect(m).toMatchObject({
        rootPath: root,
        activeThreadId: homeId,
        fileTree: null,
        openError: '',
      });
      expect(m.worktrees).toEqual([main]);
      expect(watchProject(m).deps?.[0]).toBe(root);
      expect(moved.toasts).toEqual([movedNotice]);
      expect(jobsNamed(moved.jobs, 'OpenTask')).toEqual([
        { owner: homeId, rootPath: root },
      ]);
      for (const name of ['RefreshFiles', 'DetectCheck'])
        expect(argsOf(moved.jobs, name)).toMatchObject({ rootPath: root });
      expect(sent(moved.jobs)).not.toContain(linked.path);

      // The main folder's files load, and the next task opens there.
      const loaded = await complete(moved, 'RefreshFiles');
      expect(loaded.toasts).toEqual([]);
      expect(loaded.model).toMatchObject({
        loading: false,
        rootPath: root,
        files: [root + '/index.ts'],
      });
      const next = transition(loaded.model, M.NewThread());
      expect(next.toasts).toEqual([]);
      expect(activeThread(next.model)!.worktreePath).toBe(root);
      expect(jobsNamed(next.jobs, 'OpenTask')).toEqual([
        { owner: next.model.activeThreadId, rootPath: root },
      ]);
      expect(sent(next.jobs)).not.toContain(linked.path);
    }
  });

  it('reports a folder it cannot read and keeps a checkout Git still lists', async () => {
    const { invoke } = mockDesktop();
    const { away, id } = inCheckout();
    invoke.mockImplementation(
      removed(
        [main, linked],
        'An internal error occurred: bad pattern'
      ) as never
    );
    const failed = await complete(
      transition(away, M.RefreshFiles()),
      'RefreshFiles'
    );
    expect(failed.model).toMatchObject({
      rootPath: linked.path,
      activeThreadId: id,
      loading: false,
    });
    expect(failed.jobs).toEqual([]);
    expect(failed.toasts).toEqual([
      { title: expect.stringContaining('bad pattern'), type: 'error' },
    ]);

    // The project's own folder has nowhere else to go. It says so plainly.
    invoke.mockImplementation((async (cmd: string) => {
      throw cmd === 'list_directory_recursive' ? notFound : 'fatal: no repo';
    }) as never);
    const lost = await complete(
      transition({ ...desktop(), loading: false }, M.RefreshFiles()),
      'RefreshFiles'
    );
    expect(lost.model).toMatchObject({
      rootPath: root,
      loading: false,
      openError: 'This folder is no longer available.',
    });
    expect(lost.jobs).toEqual([]);
  });

  it('moves off a checkout the refresh found missing, to an open task or a fresh main draft', () => {
    const { away, homeId, id } = inCheckout();
    // With Git's answer, without it, and against a list that lags behind.
    for (const worktrees of [[main], undefined, [main, linked]]) {
      const changed = transition(away, missing(away, worktrees));
      const m = changed.model;
      expect(m).toMatchObject({ rootPath: root, activeThreadId: homeId });
      expect(m.worktrees).toEqual([main]);
      expect(threadGroups(m).lists.active.map(s => s.id)).toEqual([homeId]);
      expect(changed.toasts).toEqual([movedNotice]);
      expect(jobsNamed(changed.jobs, 'OpenTask')).toEqual([
        { owner: homeId, rootPath: root },
      ]);
      expect(sent(changed.jobs)).not.toContain(linked.path);

      const ready = { ...m, loading: false };
      const next = transition(ready, M.NewThread());
      expect(activeThread(next.model)!.worktreePath).toBe(root);
      expect(jobsNamed(next.jobs, 'OpenTask')).toEqual([
        { owner: next.model.activeThreadId, rootPath: root },
      ]);
      expect(sent(next.jobs)).not.toContain(linked.path);
      const refused = transition(
        ready,
        M.NewThreadInWorktree({ worktreePath: linked.path })
      );
      expect(refused.jobs).toEqual([]);
      expect(refused.model.threads).toEqual(ready.threads);
      expect(transition(ready, select(id)).model.activeThreadId).toBe(homeId);
    }

    // No open task is left on main, so a fresh draft takes the main folder.
    const alone = step(away, M.SettleThread({ id: homeId, settled: true }));
    const drafted = transition(alone, missing(alone, [main]));
    const fresh = activeThread(drafted.model)!;
    expect(fresh).toMatchObject({ worktreePath: root, settled: false });
    expect([homeId, id]).not.toContain(fresh.id);
    expect(drafted.model.rootPath).toBe(root);
    expect(jobsNamed(drafted.jobs, 'OpenTask')).toEqual([
      { owner: fresh.id, rootPath: root },
    ]);
    expect(sent(drafted.jobs)).not.toContain(linked.path);

    // A run that was only being prepared does not leave its task "Working".
    const starting = step(
      { ...away, preparing: 'single' as const },
      M.ThreadClockTick()
    );
    expect(threadStatus(activeThread(starting)!)).toBe('working');
    const dropped = transition(starting, missing(starting, [main])).model;
    expect(dropped.preparing).toBeNull();
    expect(taskOf(dropped, id).preparing).toBeNull();
    expect(threadStatus(taskOf(dropped, id))).toBe('idle');

    // A folder that was read exists. Git's silence alone moves nothing.
    const read = transition(
      away,
      M.LoadedWorkspace({
        version: away.loadVersion,
        rootPath: linked.path,
        tree: tree(linked.path),
        project: null,
      })
    );
    expect(read.toasts).toEqual([]);
    expect(read.model).toMatchObject({
      rootPath: linked.path,
      activeThreadId: id,
      files: [linked.path + '/index.ts'],
    });
  });

  it('stops a background run whose worktree is gone and frees the window when it ends', async () => {
    const { away, homeId, id } = inCheckout();
    const run = { ...runOf('run-bg', 'edit', linked.path), taskId: id };
    const asking = step(
      live(away, run),
      M.PermissionAsked({ id: run.id, requestId: 'ask-1', title: 'Write' })
    );
    const back = { ...step(asking, select(homeId)), loading: false };
    expect(back.activeThreadId).toBe(homeId);
    const refresh = (m: AppModel) => {
      const asked = step(m, M.RefreshFiles());
      return transition(
        asked,
        M.LoadedWorkspace({
          version: asked.loadVersion,
          rootPath: root,
          tree: tree(root),
          worktrees: [main],
          project: null,
        })
      );
    };
    const listed = refresh(back);
    // The task cannot be opened to answer or stop, so the app does both.
    expect(
      listed.jobs
        .filter(job => job.name !== 'RefreshFiles')
        .map(job => [job.name, argsIn(job)])
    ).toEqual([
      ['AnswerPermission', { requestId: 'ask-1', allow: false }],
      ['CancelAcpRun', { id: run.id }],
    ]);
    expect(listed.toasts).toEqual([stoppingNotice]);
    expect(listed.model).toMatchObject({ activeThreadId: homeId, runs: [] });
    expect(transition(listed.model, select(id)).model.activeThreadId).toBe(
      homeId
    );
    // The next refresh finds nothing new to stop.
    const again = refresh(listed.model);
    expect(again.toasts).toEqual([]);
    expect(jobsNamed(again.jobs, 'CancelAcpRun')).toEqual([]);

    // Until the engine answers, the run's output still reaches its task.
    const streamed = transition(
      listed.model,
      M.AcpChunk({ id: run.id, frame: { ...idle, rawMarkdown: 'late' } })
    );
    expect(streamed.jobs).toEqual([]);
    expect(taskOf(streamed.model, id).single.rawMarkdown).toBe('late');
    expect(
      transition(streamed.model, M.OpenProject({ rootPath: '/other' })).toasts
    ).toEqual([
      {
        title: 'Stop the active run before changing folders.',
        type: 'warning',
      },
    ]);

    const stopped = {
      ...receipt('run_stopped'),
      reason: 'Could not recheck the folder.',
      verdict_sentence: 'Run stopped. Could not recheck the folder.',
    };
    const task = {
      ...sampleModel({ state: 'run_stopped' }).task!,
      id,
      root: linked.path,
      last_attempt: {
        ask: run.prompt,
        run_id: stopped.run_id,
        verdict_id: stopped.verdict_id,
        reason: stopped.reason,
      },
    };
    const finished = transition(
      streamed.model,
      M.TrialDone({
        id: run.id,
        error: null,
        frame: { ...idle, streamStatus: stopped.verdict_sentence },
        task,
        receipt: stopped,
        files: [],
        delta: [],
      })
    );
    expect(finished.model).toMatchObject({ activeThreadId: homeId, runs: [] });
    expect(taskOf(finished.model, id)).toMatchObject({
      task,
      runs: [],
      reviewError: '',
      review: { receipt: stopped, files: [], delta: [] },
    });
    expect(finished.toasts).toEqual([
      { title: stopped.verdict_sentence, type: 'error' },
    ]);
    expect(finished.jobs).toEqual([]);

    // With or without a receipt, the end of the run clears it.
    for (const verdict of [null, 'passed'] as const) {
      const done = transition(streamed.model, ended(run.id, verdict));
      const m = done.model;
      expect(m).toMatchObject({ activeThreadId: homeId, rootPath: root });
      expect(taskOf(m, id)).toMatchObject({ runs: [], unread: true });
      expect(threadBadge(taskOf(m, id))).toBe(verdict ? 'Ready' : 'Failed');
      expect(done.toasts).toHaveLength(1);
      // No engine call asks the missing folder what happened.
      expect(done.jobs).toEqual([]);

      const opening = transition(m, M.OpenProject({ rootPath: '/other' }));
      expect(opening.toasts).toEqual([]);
      expect(argsOf(opening.jobs, 'RefreshFiles')).toMatchObject({
        rootPath: '/other',
        projectRoot: '/other',
        restore: true,
      });
      const closing = transition(m, M.CloseWindow());
      expect(closing.toasts).toEqual([]);
      expect(closing.jobs.map(job => job.name)).toContain('CloseWindow');
      const settling = transition(m, M.SettleThread({ id, settled: true }));
      expect(settling.toasts).toEqual([]);
      expect(taskOf(settling.model, id).settled).toBe(true);
      // An unwritten result has no folder left to be written to.
      const deleting = transition(m, M.DeleteThread({ id }));
      expect(deleting.toasts).toEqual([]);
      expect(argsOf(deleting.jobs, 'DeleteTask')).toMatchObject({
        rootPath: linked.path,
        id,
        generation: null,
      });
      const deleted = await complete(deleting, 'DeleteTask');
      expect(deleted.model.threads.map(s => s.id)).toEqual([homeId]);
    }
  });

  it('moves off a checkout that vanished mid-run and still ends that run', () => {
    const { away, homeId, id } = inCheckout();
    const run = { ...runOf('run-live', 'edit', linked.path), taskId: id };
    const working = live(away, run);
    const moved = transition(working, missing(working, [main]));
    expect(moved.model).toMatchObject({
      activeThreadId: homeId,
      rootPath: root,
      runs: [],
    });
    expect(jobsNamed(moved.jobs, 'CancelAcpRun')).toEqual([{ id: run.id }]);
    expect(moved.toasts).toEqual([stoppingNotice]);
    expect(taskOf(moved.model, id).runs).toEqual([run]);
    expect(
      sent(moved.jobs.filter(job => job.name !== 'CancelAcpRun'))
    ).not.toContain(linked.path);
    const done = transition(moved.model, ended(run.id, null));
    expect(taskOf(done.model, id).runs).toEqual([]);
    expect(done.jobs).toEqual([]);
  });

  it('drops late answers about a missing folder and releases an engine call left waiting', () => {
    const { away, homeId, id } = inCheckout();
    // Nothing was in flight: a late failure belongs to nobody.
    const quiet = transition(away, missing(away, [main])).model;
    const late = transition(
      quiet,
      M.Failed({ scope: 'trial', owner: id, error: notFound })
    );
    expect(late.toasts).toEqual([]);
    expect(late.jobs).toEqual([]);
    expect(late.model.threads).toEqual(quiet.threads);

    // A write was in flight when the folder vanished. Its answer must land,
    // or the task would hold the window for good.
    const own = { ...passed().task!, id, root: linked.path };
    const writing = step(
      { ...away, task: own, reviewBusy: true },
      M.ThreadClockTick()
    );
    const left = {
      ...transition(writing, missing(writing, [main])).model,
      loading: false,
    };
    expect(left.activeThreadId).toBe(homeId);
    expect(taskOf(left, id).reviewBusy).toBe(true);
    expect(
      transition(left, M.OpenProject({ rootPath: '/other' })).toasts
    ).toHaveLength(1);
    const moved = {
      ...own,
      generation: own.generation + 1,
      folder_line: {
        ...own.folder_line,
        epoch: own.folder_line.epoch + 1,
      },
    };
    for (const answer of [
      M.Failed({ scope: 'trial', owner: id, error: 'The write failed.' }),
      M.TaskLoaded({
        owner: id,
        task: moved,
        review: null,
        viewing: null,
        marks: {},
      }),
    ]) {
      const answered = transition(left, answer);
      expect(taskOf(answered.model, id).reviewBusy).toBe(false);
      // Whatever the answer says changed, the folder is not read again.
      expect(answered.jobs).toEqual([]);
      expect(answered.model).toMatchObject({
        activeThreadId: homeId,
        rootPath: root,
      });
      expect(
        transition(answered.model, M.OpenProject({ rootPath: '/other' })).toasts
      ).toEqual([]);
    }
  });

  it('lets a task go when its unwritten change has no folder left', async () => {
    const { invoke } = mockDesktop();
    const { away, homeId, id } = inCheckout();
    const task = { ...passed().task!, id, root: '/canonical/worktree' };
    const pending = step(
      { ...away, task, review: passed().review },
      M.ThreadClockTick()
    );
    expect(threadBadge(activeThread(pending)!)).toBe('Ready');
    const back = { ...step(pending, select(homeId)), loading: false };
    const remove = M.DeleteThread({ id }),
      archive = M.ArchiveThread({ id, archived: true });
    // While the checkout exists the change is settled there first.
    for (const message of [remove, archive]) {
      const refused = transition(back, message);
      expect(refused.toasts[0]?.title).toMatch(/settle the change before/);
      expect(refused.model.threads).toEqual(back.threads);
    }
    const gone = { ...back, worktrees: [main] };
    const restored = transition(
      initialModel(),
      M.LoadedWorkspace({
        rootPath: root,
        tree: tree(root),
        project: projectData(gone),
        worktrees: [main],
        version: 0,
      })
    );
    expect(taskOf(restored.model, id).task).toBeNull();
    expect(sent(restored.jobs)).not.toContain(linked.path);
    for (const [model, rootPath, generation] of [
      [gone, task.root, null],
      [restored.model, linked.path, null],
    ] as const) {
      const deleting = transition(model, remove);
      expect(deleting.toasts).toEqual([]);
      expect(taskOf(deleting.model, id)).toBeDefined();
      expect(argsOf(deleting.jobs, 'DeleteTask')).toEqual({
        rootPath,
        repoPath: root,
        id,
        generation,
        removeWorktree: false,
        force: false,
      });
      const deleted = await complete(deleting, 'DeleteTask');
      expect(invoke).toHaveBeenLastCalledWith('task_delete', {
        rootPath,
        taskId: id,
        expectedGeneration: generation,
        repoPath: root,
        removeWorktree: false,
        force: false,
      });
      expect(deleted.model.threads.map(s => s.id)).toEqual([homeId]);
      expect(deleted.model).toMatchObject({
        activeThreadId: homeId,
        rootPath: root,
        worktreeBusy: false,
      });
    }
    const archived = transition(gone, archive);
    expect(archived.toasts).toEqual([]);
    expect(taskOf(archived.model, id).archived).toBe(true);
    // Work still in flight holds the task wherever its folder went.
    const busy = {
      ...gone,
      threads: gone.threads.map(s =>
        s.id === id ? { ...s, reviewBusy: true } : s
      ),
    };
    for (const message of [remove, archive]) {
      const refused = transition(busy, message);
      expect(refused.toasts[0]?.title).toMatch(/^Finish the run/);
      expect(refused.model.threads).toEqual(busy.threads);
    }
  });
});

describe('Deleting a task', () => {
  const second = '/second';
  const passed = () => sampleModel({ state: 'passed' });
  const names = (jobs: readonly Job[]) => jobs.map(job => job.name);
  const taskOf = (m: AppModel, id: string) => m.threads.find(s => s.id === id);
  const ids = (m: AppModel) => m.threads.map(s => s.id);
  /** What the engine says about a task nobody read, with a change waiting. */
  const refusal =
    'An internal error occurred: Finish the run or settle the change before deleting this task.';
  /** The project as it is written to disk and read back. */
  const stored = (m: AppModel) =>
    Schema.decodeUnknownSync(Project)(
      migrateProject(JSON.parse(JSON.stringify(projectData(m))))
    );
  const load = (
    from: AppModel,
    rootPath: string,
    saved: Project,
    worktrees: AppModel['worktrees']
  ) => {
    const opening = transition(from, M.OpenProject({ rootPath }));
    return transition(
      opening.model,
      M.LoadedWorkspace({
        rootPath,
        tree: tree(rootPath),
        project: saved,
        worktrees,
        version: opening.model.loadVersion,
      })
    );
  };
  const flags = ['open', 'settled', 'archived'] as const;
  const sources = ['read', 'restarted', 'reopened'] as const;
  /**
   * One task on main, in front, and one alone in the linked checkout. That
   * one was either read from the engine in this window, or comes back from
   * disk unread: after a restart, or after another project was open.
   */
  function arrange(
    flag: (typeof flags)[number],
    source: (typeof sources)[number],
    present: boolean
  ) {
    const home = desktop();
    const away = step(
      home,
      M.NewThreadInWorktree({ worktreePath: linked.path })
    );
    const id = away.activeThreadId!,
      homeId = home.activeThreadId!;
    const task = {
      ...passed().task!,
      id,
      root: '/canonical/worktree',
      generation: 7,
      pointer: null,
      steps: [],
    };
    const loaded =
      source === 'read'
        ? step(
            { ...away, loading: false },
            M.TaskLoaded({
              owner: id,
              task,
              review: null,
              viewing: null,
              marks: {},
            })
          )
        : away;
    const back = step({ ...loaded, loading: false }, select(homeId));
    const filed = step(
      { ...back, loading: false },
      ...(flag === 'settled'
        ? [M.SettleThread({ id, settled: true })]
        : flag === 'archived'
          ? [M.ArchiveThread({ id, archived: true })]
          : [])
    );
    const worktrees = present ? [main, linked] : [main];
    const restored =
      source === 'read'
        ? { model: { ...filed, worktrees }, jobs: [] as readonly Job[] }
        : source === 'restarted'
          ? load(initialModel(), root, stored(filed), worktrees)
          : load(
              load(filed, second, project, [localTree(second)]).model,
              root,
              stored(filed),
              worktrees
            );
    const start = { ...restored.model, loading: false };
    expect(start.activeThreadId).toBe(homeId);
    expect(taskOf(start, id)).toMatchObject({
      worktreePath: linked.path,
      settled: flag === 'settled',
      archived: flag === 'archived',
      task: source === 'read' ? task : null,
    });
    return { id, homeId, start, task, opened: restored.jobs };
  }

  for (const flag of flags)
    for (const source of sources)
      for (const present of [true, false])
        for (const removeWorktree of present ? [false, true] : [false])
          it(`asks the engine first: ${flag} task, ${source}, folder ${
            present ? 'present' : 'gone'
          }, ${removeWorktree ? 'checkout removed' : 'files kept'}`, () => {
            const { id, homeId, start, task } = arrange(flag, source, present);
            let asking = transition(start, M.DeleteThread({ id }));
            if (present) {
              // The last task of a managed checkout asks what to do with it.
              expect(asking.jobs).toEqual([]);
              expect(asking.model).toMatchObject({
                modal: 'deleteThread',
                threadTarget: id,
              });
              asking = transition(
                asking.model,
                M.DeleteThread({ id, removeWorktree })
              );
            }
            expect(asking.toasts).toEqual([]);
            expect(names(asking.jobs)).toEqual(['DeleteTask']);
            expect(argsOf(asking.jobs, 'DeleteTask')).toEqual({
              rootPath: source === 'read' ? task.root : linked.path,
              id,
              repoPath: root,
              generation: present && source === 'read' ? task.generation : null,
              removeWorktree,
              force: false,
            });
            // Until the engine answers, the task is listed and nothing else starts.
            expect(ids(asking.model)).toEqual(ids(start));
            expect(asking.model).toMatchObject({
              worktreeBusy: true,
              threadTarget: id,
            });
            expect(asking.model.worktrees).toEqual(start.worktrees);
            const waiting = transition(
              asking.model,
              M.DeleteThread({ id: homeId })
            );
            expect(waiting.jobs).toEqual([]);
            expect(waiting.toasts[0]?.title).toMatch(/^Wait for the current/);

            const answered = transition(
              asking.model,
              taskDeleted(id, removeWorktree)
            );
            expect(answered.toasts).toEqual([]);
            expect(answered.jobs).toEqual([]);
            expect(ids(answered.model)).toEqual([homeId]);
            expect(answered.model.worktrees).toEqual(
              removeWorktree ? [main] : start.worktrees
            );
            expect(answered.model).toMatchObject({
              activeThreadId: homeId,
              rootPath: root,
              worktreeBusy: false,
              modal: null,
              threadTarget: null,
              forceRequired: false,
            });
            expect(stored(answered.model).threads?.map(s => s.id)).toEqual([
              homeId,
            ]);
          });

  it('opens no archived task on load, so only the engine knows what it holds', () => {
    for (const source of ['restarted', 'reopened'] as const) {
      const { id, homeId, opened } = arrange('archived', source, true);
      expect(
        opened
          .filter(job => job.name === 'OpenTask')
          .map(job => (job as { args?: unknown }).args)
      ).toEqual([{ owner: homeId, rootPath: root }]);
      expect(JSON.stringify(opened)).not.toContain(id);
    }
  });

  it('clears an archived task in the engine after a restart, with its files kept or its checkout removed', async () => {
    for (const removeWorktree of [false, true]) {
      const { invoke } = mockDesktop();
      const { id, homeId, start } = arrange('archived', 'restarted', true);
      const prompt = step(start, M.DeleteThread({ id }));
      invoke.mockResolvedValueOnce({
        status: 'deleted',
        worktreeRemoved: removeWorktree,
      });
      const cleared = await complete(
        transition(prompt, M.DeleteThread({ id, removeWorktree })),
        'DeleteTask'
      );
      expect(invoke.mock.calls).toEqual([
        [
          'task_delete',
          {
            rootPath: linked.path,
            repoPath: root,
            taskId: id,
            expectedGeneration: null,
            removeWorktree,
            force: false,
          },
        ],
      ]);
      expect(cleared.jobs).toEqual([]);
      expect(ids(cleared.model)).toEqual([homeId]);
      expect(cleared.model.worktrees).toEqual(
        removeWorktree ? [main] : [main, linked]
      );
      expect(cleared.model).toMatchObject({ worktreeBusy: false, modal: null });
    }
  });

  it('offers force only after a typed refusal and lets the user keep the files', async () => {
    const { invoke } = mockDesktop();
    const { id, homeId, start } = arrange('archived', 'restarted', true);
    const remove = M.DeleteThread({ id, removeWorktree: true }),
      force = M.DeleteThread({ id, removeWorktree: true, force: true });
    const prompt = step(start, M.DeleteThread({ id }));
    // Force is offered only after Git refused a normal removal.
    const early = transition(prompt, force);
    expect(early.jobs).toEqual([]);
    expect(early.toasts[0]?.title).toBe('Try normal removal first.');

    const dirty = await complete(transition(prompt, remove), 'DeleteTask');
    // The open dialog says why. No toast repeats it and outlasts the dialog.
    expect(dirty.toasts).toEqual([]);
    expect(dirty.jobs).toEqual([]);
    expect(dirty.model).toMatchObject({
      modal: 'deleteThread',
      threadTarget: id,
      worktreeBusy: false,
      forceRequired: true,
      worktreeError: 'Local edits would be lost.',
    });
    // The task is still listed, in its checkout, with nothing read into it.
    expect(taskOf(dirty.model, id)).toMatchObject({
      archived: true,
      task: null,
      worktreePath: linked.path,
    });
    expect(dirty.model.worktrees).toEqual([main, linked]);

    // Cancel leaves it there. Nothing holds the dialog or the list.
    const cancelled = step(dirty.model, M.CloseModal());
    expect(cancelled).toMatchObject({
      modal: null,
      threadTarget: null,
      forceRequired: false,
      worktreeBusy: false,
    });
    expect(ids(cancelled)).toEqual(ids(start));

    const retry = transition(dirty.model, force);
    expect(names(retry.jobs)).toEqual(['DeleteTask']);
    expect(argsOf(retry.jobs, 'DeleteTask')).toEqual({
      repoPath: root,
      rootPath: linked.path,
      id,
      generation: null,
      removeWorktree: true,
      force: true,
    });
    expect(retry.model).toMatchObject({
      worktreeBusy: true,
      modal: 'deleteThread',
      forceRequired: true,
      worktreeError: '',
    });
    const removed = await complete(retry, 'DeleteTask');
    expect(invoke.mock.calls.map(([name, args]) => [name, args.force])).toEqual(
      [
        ['task_delete', false],
        ['task_delete', true],
      ]
    );
    expect(removed.toasts).toEqual([]);
    expect(removed.jobs).toEqual([]);
    expect(ids(removed.model)).toEqual([homeId]);
    expect(removed.model.worktrees).toEqual([main]);
    expect(removed.model).toMatchObject({
      modal: null,
      threadTarget: null,
      worktreeBusy: false,
      forceRequired: false,
      worktreeError: '',
    });

    // The files can also stay after Git refused: the task leaves, the checkout does not.
    const kept = await complete(
      transition(dirty.model, M.DeleteThread({ id, removeWorktree: false })),
      'DeleteTask'
    );
    expect(kept.jobs).toEqual([]);
    expect(ids(kept.model)).toEqual([homeId]);
    expect(kept.model.worktrees).toEqual([main, linked]);
    expect(kept.model).toMatchObject({ modal: null, forceRequired: false });
  });

  for (const archived of [false, true])
    it(`keeps the accepted task through dirty Cancel and relaunch for an ${archived ? 'archived' : 'active'} row`, async () => {
      const { invoke } = mockDesktop();
      const home = desktop();
      const side = step(
        home,
        M.NewThreadInWorktree({ worktreePath: linked.path })
      );
      const id = side.activeThreadId!;
      const applied = demo('applied');
      const task = { ...applied.task!, id, root: linked.path, generation: 12 };
      const read = M.TaskLoaded({
        owner: id,
        task,
        review: applied.review,
        viewing: null,
        marks: { '1': 'Applied' },
      });
      const loaded = step({ ...side, loading: false }, read);
      const start = archived
        ? step(
            loaded,
            select(home.activeThreadId!),
            M.ArchiveThread({ id, archived: true })
          )
        : loaded;
      const prompt = step({ ...start, loading: false }, M.DeleteThread({ id }));
      const refused = await complete(
        transition(prompt, M.DeleteThread({ id, removeWorktree: true })),
        'DeleteTask'
      );
      expect(refused.model.forceRequired).toBe(true);
      expect(refused.model.threads).toEqual(prompt.threads);
      const cancel = step(refused.model, M.CloseModal());
      expect(cancel).toMatchObject({
        worktreeBusy: false,
        worktreeError: '',
        modal: null,
        forceRequired: false,
        threadTarget: null,
      });
      expect(taskOf(cancel, id)).toMatchObject({
        archived,
        task,
        review: applied.review,
        marks: { '1': 'Applied' },
      });
      const restarted = load(initialModel(), root, stored(cancel), [
        main,
        linked,
      ]).model;
      for (const state of [cancel, restarted]) {
        const opened = archived
          ? step(
              { ...state, loading: false },
              M.ArchiveThread({ id, archived: false }),
              select(id)
            )
          : state;
        const ready = step(
          { ...opened, loading: false },
          ...(state === restarted ? [read] : [])
        );
        expect(ready.task).toEqual(task);
        expect(ready.review?.receipt.verdict_id).toBe('applied');
        expect(
          argsOf(transition(ready, M.UndoTrial()).jobs, 'UndoTrial')
        ).toEqual({
          taskId: id,
          rootPath: linked.path,
          expectedGeneration: task.generation,
        });
        expect(step(connected(ready), M.RunAcpSingle()).runs[0]).toMatchObject({
          taskId: id,
          generation: task.generation,
          rootPath: linked.path,
        });
      }
      const removed = await complete(
        transition(
          refused.model,
          M.DeleteThread({ id, removeWorktree: true, force: true })
        ),
        'DeleteTask'
      );
      expect(invoke).toHaveBeenLastCalledWith(
        'task_delete',
        expect.objectContaining({
          taskId: id,
          expectedGeneration: 12,
          force: true,
        })
      );
      expect(ids(removed.model)).not.toContain(id);
      expect(removed.model.worktrees).toEqual([main]);
    });

  /** The engine's word for work this window has not shown. */
  const unseen = (message = refusal): DeleteTaskOutcome => ({
    status: 'refused',
    kind: 'unseen_pending',
    message,
    can_force: false,
    reload_task: true,
  });
  /**
   * The task as the engine returns it once an Undo outside this window set
   * its waiting step aside: nothing is current, and one step is detached.
   */
  const setAside = (id: string, rootPath = linked.path) => {
    const sample = passed().task!;
    const waiting = { ...sample.steps[0], ask: 'Round the cart total' };
    return {
      ...sample,
      id,
      root: rootPath,
      generation: 8,
      pointer: null,
      displaced: waiting.id,
      steps: [waiting],
    };
  };
  const read = (
    task: NonNullable<AppModel['task']>,
    review: AppModel['review'] = null,
    viewing: string | null = null
  ) => M.TaskLoaded({ owner: task.id, task, review, viewing, marks: {} });
  const opens = (jobs: readonly Job[]) =>
    jobs
      .filter(job => job.name === 'OpenTask')
      .map(job => (job as { args?: unknown }).args);
  /** The generation a deletion names. Undefined when nothing was asked. */
  const named = (jobs: readonly Job[]) =>
    (argsOf(jobs, 'DeleteTask') as { generation: number | null } | undefined)
      ?.generation;
  /** Keep files on disk, then Remove worktree, each from a fresh dialog. */
  const bothChoices = (m: AppModel, id: string) =>
    [false, true].map(removeWorktree =>
      transition(
        step({ ...m, loading: false }, M.DeleteThread({ id })),
        M.DeleteThread({ id, removeWorktree })
      )
    );
  const reviewNotice = {
    title:
      'Review set-aside step "Round the cart total" in History, then delete again.',
    type: 'warning',
  };

  it('opens an unread archived task on its set-aside step instead of deleting it on a second click', async () => {
    for (const removeWorktree of [false, true]) {
      const { invoke } = mockDesktop();
      const { id, homeId, start } = arrange('archived', 'restarted', true);
      const prompt = step(start, M.DeleteThread({ id }));
      const first = transition(prompt, M.DeleteThread({ id, removeWorktree }));
      expect(named(first.jobs)).toBeNull();
      invoke.mockResolvedValueOnce(unseen());
      const refused = await complete(first, 'DeleteTask');
      // The dialog closes on the refusal, so it cannot be answered twice.
      expect(refused.toasts).toEqual([{ title: refusal, type: 'error' }]);
      expect(refused.model).toMatchObject({
        modal: null,
        threadTarget: null,
        worktreeBusy: false,
        worktreeError: '',
        forceRequired: false,
        activeThreadId: id,
        rootPath: linked.path,
      });
      expect(ids(refused.model)).toEqual(ids(start));
      expect(taskOf(refused.model, id)).toMatchObject({ archived: true });
      expect(refused.model.worktrees).toEqual([main, linked]);
      expect(opens(refused.jobs)).toEqual([
        { owner: id, rootPath: linked.path },
      ]);

      const task = setAside(id);
      invoke.mockResolvedValueOnce(task).mockResolvedValueOnce(null);
      const opened = await complete(refused, 'OpenTask');
      expect(opened.toasts).toEqual([reviewNotice]);
      expect(opened.model).toMatchObject({
        activeThreadId: id,
        panel: 'history',
        modal: null,
        task,
        review: null,
      });
      const shown = { ...opened.model, loading: false };

      // Out of sight again, the step is as unseen as before the refusal.
      const hidden = [
        step(shown, M.Panel({ panel: 'compose' })),
        step(shown, select(homeId)),
      ];
      for (const m of hidden)
        for (const again of bothChoices(m, id)) {
          expect(names(again.jobs)).toEqual(['DeleteTask']);
          expect(named(again.jobs)).toBeNull();
        }

      // With History in front, the same choice deletes the task.
      const second = bothChoices(shown, id)[Number(removeWorktree)];
      expect(named(second.jobs)).toBe(task.generation);
      invoke.mockResolvedValueOnce({
        status: 'deleted',
        worktreeRemoved: removeWorktree,
      });
      const deleted = await complete(second, 'DeleteTask');
      expect(deleted.toasts).toEqual([]);
      expect(ids(deleted.model)).toEqual([homeId]);
      expect(deleted.model.worktrees).toEqual(
        removeWorktree ? [main] : [main, linked]
      );
    }
  });

  it('keeps an ordinary waiting result blocked after the refusal, from History too', async () => {
    const { invoke } = mockDesktop();
    const { id, start } = arrange('archived', 'restarted', true);
    const prompt = step(start, M.DeleteThread({ id }));
    invoke.mockResolvedValueOnce(unseen());
    const refused = await complete(
      transition(prompt, M.DeleteThread({ id, removeWorktree: false })),
      'DeleteTask'
    );
    const sample = passed();
    const task = { ...sample.task!, id, root: linked.path, generation: 8 };
    const waiting = transition(refused.model, read(task, sample.review));
    // Nothing was set aside, so the task opens on its result as usual.
    expect(waiting.toasts).toEqual([]);
    expect(waiting.model).toMatchObject({ panel: 'compose', task });
    expect(waiting.model.review?.receipt.verdict_id).toBe('passed');
    const open = { ...waiting.model, loading: false };
    for (const m of [open, step(open, M.Panel({ panel: 'history' }))]) {
      const asked = transition(m, M.DeleteThread({ id }));
      expect(asked.jobs).toEqual([]);
      expect(asked.model.modal).toBeNull();
      expect(asked.toasts).toEqual([
        {
          title:
            'Finish the run or settle the change before deleting this task.',
          type: 'warning',
        },
      ]);
    }
    // Discarded, the result holds nothing back and the task can be named.
    const discarded = step(
      open,
      read({ ...task, generation: 9, pointer: null, steps: [] }),
      M.Panel({ panel: 'history' })
    );
    for (const asked of bothChoices(discarded, id))
      expect(named(asked.jobs)).toBe(9);
  });

  for (const flag of ['open', 'archived'] as const)
    it(`names no generation on the first click for an ${flag} background task whose set-aside step was only read`, () => {
      const { id, homeId, start } = arrange(flag, 'restarted', true);
      const task = setAside(id);
      // The engine answered for the task while another one was in front.
      const loaded = step(start, read(task));
      expect(loaded.activeThreadId).toBe(homeId);
      expect(loaded.panel).toBe('compose');
      expect(taskOf(loaded, id)).toMatchObject({ task });
      for (const asked of bothChoices(loaded, id)) {
        expect(names(asked.jobs)).toEqual(['DeleteTask']);
        expect(named(asked.jobs)).toBeNull();
      }
      // History of the task in front says nothing about this one.
      for (const asked of bothChoices(
        step(loaded, M.Panel({ panel: 'history' })),
        id
      ))
        expect(named(asked.jobs)).toBeNull();
    });

  it('names the generation of the task in front only while its set-aside step is on screen', async () => {
    const { invoke } = mockDesktop();
    const { id, homeId, start } = arrange('open', 'restarted', true);
    const task = setAside(id);
    const front = step(
      { ...step(start, select(id)), loading: false },
      read(task)
    );
    // An ordinary read opens the task as usual: the step is not on screen.
    expect(front).toMatchObject({ activeThreadId: id, panel: 'compose', task });
    for (const asked of bothChoices(front, id))
      expect(named(asked.jobs)).toBeNull();

    const onHistory = step(front, M.Panel({ panel: 'history' }));
    const viewing = step(front, read(task, passed().review, task.displaced));
    expect(viewing).toMatchObject({
      panel: 'compose',
      viewing: task.displaced,
    });
    // Another step in view is not the one that was set aside.
    const earlier = { ...task.steps[0], id: 'earlier' };
    const elsewhere = step(
      front,
      read(
        { ...task, steps: [earlier, ...task.steps] },
        passed().review,
        earlier.id
      )
    );
    expect(elsewhere.viewing).toBe('earlier');
    for (const asked of bothChoices(elsewhere, id))
      expect(named(asked.jobs)).toBeNull();

    for (const shown of [onHistory, viewing])
      for (const removeWorktree of [false, true]) {
        const asked = bothChoices(shown, id)[Number(removeWorktree)];
        expect(asked.toasts).toEqual([]);
        expect(named(asked.jobs)).toBe(task.generation);
        invoke.mockResolvedValueOnce({
          status: 'deleted',
          worktreeRemoved: removeWorktree,
        });
        const deleted = await complete(asked, 'DeleteTask');
        expect(ids(deleted.model)).toEqual([homeId]);
        expect(deleted.model.worktrees).toEqual(
          removeWorktree ? [main] : [main, linked]
        );
      }
    // Seen once is not seen now: back on the task, the question is asked again.
    for (const asked of bothChoices(
      step(onHistory, M.Panel({ panel: 'compose' })),
      id
    ))
      expect(named(asked.jobs)).toBeNull();
  });

  it('opens History for a task without its own checkout, where no dialog asks first', async () => {
    const { invoke } = mockDesktop();
    const home = desktop(),
      id = home.activeThreadId!;
    const task = setAside(id, root);
    const front = step({ ...home, loading: false }, read(task));
    const managing = step(front, M.EditThread({ id }));
    const asked = transition(managing, M.DeleteThread({ id }));
    expect(named(asked.jobs)).toBeNull();
    invoke.mockResolvedValueOnce(unseen());
    const refused = await complete(asked, 'DeleteTask');
    expect(refused.toasts).toEqual([{ title: refusal, type: 'error' }]);
    expect(refused.model).toMatchObject({
      activeThreadId: id,
      modal: null,
      threadTarget: null,
      worktreeBusy: false,
      worktreeError: '',
      forceRequired: false,
    });
    expect(ids(refused.model)).toEqual([id]);
    // The task is already in front and is read again all the same, once.
    expect(names(refused.jobs)).toEqual(['OpenTask']);
    expect(opens(refused.jobs)).toEqual([{ owner: id, rootPath: root }]);

    invoke.mockResolvedValueOnce(task).mockResolvedValueOnce(null);
    const opened = await complete(refused, 'OpenTask');
    expect(opened.toasts).toEqual([reviewNotice]);
    expect(opened.model).toMatchObject({ panel: 'history', task });

    const again = transition(opened.model, M.DeleteThread({ id }));
    expect(named(again.jobs)).toBe(task.generation);
    invoke.mockResolvedValueOnce({ status: 'deleted', worktreeRemoved: false });
    const deleted = await complete(again, 'DeleteTask');
    expect(deleted.toasts).toEqual([]);
    expect(ids(deleted.model)).not.toContain(id);
  });

  it('says so plainly when the set-aside step has no text to name', () => {
    const home = desktop(),
      id = home.activeThreadId!;
    const task = setAside(id, root);
    const refused = transition(
      transition(
        step({ ...home, loading: false }, read(task)),
        M.DeleteThread({ id })
      ).model,
      M.TaskDeletionResult({ id, outcome: unseen() })
    );
    const long = 'Round every price in the cart to two decimals, '.repeat(3);
    for (const [ask, title] of [
      ['', 'Review the set-aside step in History, then delete again.'],
      [
        long,
        'Review set-aside step "' +
          long.slice(0, 59).trimEnd() +
          '…" in History, then delete again.',
      ],
    ]) {
      const opened = transition(
        refused.model,
        read({ ...task, steps: [{ ...task.steps[0], ask }] })
      );
      expect(opened.model.panel).toBe('history');
      expect(opened.toasts).toEqual([{ title, type: 'warning' }]);
    }
    // A step the task no longer lists is still announced, without a name.
    const missing = transition(refused.model, read({ ...task, steps: [] }));
    expect(missing.model.panel).toBe('history');
    expect(missing.toasts).toEqual([
      {
        title: 'Review the set-aside step in History, then delete again.',
        type: 'warning',
      },
    ]);
  });

  it('opens History once per refusal and leaves later reads on the task', () => {
    const home = desktop(),
      id = home.activeThreadId!;
    const task = setAside(id, root);
    const front = step({ ...home, loading: false }, read(task));
    const refuse = (m: AppModel) =>
      transition(
        transition(m, M.DeleteThread({ id })).model,
        M.TaskDeletionResult({ id, outcome: unseen() })
      ).model;
    const refused = refuse(front);
    expect(refused.revealAside).toBe(id);
    // A background refresh is not the read that was asked for.
    const refreshed = step(
      refused,
      M.TaskLoaded({
        owner: id,
        task,
        review: null,
        viewing: null,
        marks: {},
        refresh: true,
      })
    );
    expect(refreshed).toMatchObject({ panel: 'compose', revealAside: id });
    const opened = transition(refreshed, read(task));
    expect(opened.model).toMatchObject({ panel: 'history', revealAside: null });
    // The next read of the same task opens on the task again, with no notice.
    const later = transition(opened.model, read(task));
    expect(later.model.panel).toBe('compose');
    expect(later.toasts).toEqual([]);

    // A read that fails, or a task that leaves the front, ends the wait.
    const failed = step(
      refuse(front),
      M.Failed({ scope: 'trial', owner: id, error: 'The engine is busy.' })
    );
    expect(failed.revealAside).toBeNull();
    expect(transition(failed, read(task)).model.panel).toBe('compose');
    const other = step(refuse(front), M.NewThread());
    expect(other.activeThreadId).not.toBe(id);
    expect(other.revealAside).toBeNull();
  });

  it('closes the dialog on a changed task, opens it and reads it exactly once', async () => {
    const { invoke } = mockDesktop();
    const { id, start, task } = arrange('open', 'read', true);
    const message = 'Task changed. Refresh before continuing.';
    for (const removeWorktree of [false, true]) {
      const prompt = step(start, M.DeleteThread({ id }));
      const asked = transition(prompt, M.DeleteThread({ id, removeWorktree }));
      // This window read the task, so it names the generation it saw.
      expect(named(asked.jobs)).toBe(task.generation);
      invoke.mockResolvedValueOnce({ ...unseen(message), kind: 'error' });
      const refused = await complete(asked, 'DeleteTask');
      expect(refused.toasts).toEqual([{ title: message, type: 'error' }]);
      expect(refused.model).toMatchObject({
        activeThreadId: id,
        rootPath: linked.path,
        modal: null,
        threadTarget: null,
        worktreeBusy: false,
        worktreeError: '',
        forceRequired: false,
      });
      expect(ids(refused.model)).toEqual(ids(start));
      // One read of the task, and no second one for the copy already held.
      expect(opens(refused.jobs)).toEqual([
        { owner: id, rootPath: linked.path },
      ]);
      expect(names(refused.jobs)).not.toContain('RecheckTrial');

      const fresh = { ...task, generation: 23 };
      invoke.mockResolvedValueOnce(fresh).mockResolvedValueOnce(null);
      const opened = await complete(refused, 'OpenTask');
      // Nothing was set aside: the task opens as usual and can be deleted.
      expect(opened.toasts).toEqual([]);
      expect(opened.model).toMatchObject({ panel: 'compose', task: fresh });
      for (const again of bothChoices(opened.model, id))
        expect(named(again.jobs)).toBe(23);
    }
  });

  it('closes the dialog and deletes nothing when the task cannot be opened yet', () => {
    const { id, homeId, start } = arrange('archived', 'restarted', true);
    const asking = transition(
      step(start, M.DeleteThread({ id })),
      M.DeleteThread({ id, removeWorktree: false })
    );
    const answer = M.TaskDeletionResult({ id, outcome: unseen() });
    const closed = {
      activeThreadId: homeId,
      rootPath: root,
      modal: null,
      threadTarget: null,
      worktreeBusy: false,
      worktreeError: '',
      forceRequired: false,
    };
    // A change is settling in the folder in front. It keeps the front.
    const settling = transition({ ...asking.model, reviewBusy: true }, answer);
    expect(settling.toasts).toEqual([
      { title: refusal, type: 'error' },
      {
        title: 'Wait for the change in this folder to settle before switching.',
        type: 'warning',
      },
    ]);
    expect(settling.jobs).toEqual([]);
    expect(settling.model).toMatchObject(closed);
    expect(ids(settling.model)).toEqual(ids(start));
    expect(taskOf(settling.model, id)).toEqual(taskOf(start, id));
    expect(settling.model.worktrees).toEqual([main, linked]);
    expect(settling.model.revealAside ?? null).toBeNull();

    // A run is being prepared in front. Nothing is taken from under it.
    const preparing = transition(
      { ...asking.model, preparing: 'single' },
      answer
    );
    expect(preparing.toasts).toEqual([{ title: refusal, type: 'error' }]);
    expect(preparing.jobs).toEqual([]);
    expect(preparing.model).toMatchObject(closed);
    expect(taskOf(preparing.model, id)).toEqual(taskOf(start, id));

    // Once the folder is free the same click opens the task.
    const retry = transition(
      transition(
        step({ ...settling.model, reviewBusy: false }, M.DeleteThread({ id })),
        M.DeleteThread({ id, removeWorktree: false })
      ).model,
      answer
    );
    expect(retry.model.activeThreadId).toBe(id);
    expect(opens(retry.jobs)).toEqual([{ owner: id, rootPath: linked.path }]);
  });

  it('says a refusal once: in the open dialog, or in a toast when no dialog shows it', async () => {
    const { invoke } = mockDesktop();
    const { id, start } = arrange('archived', 'restarted', true);
    const prompt = step(start, M.DeleteThread({ id }));
    const shared = 'Another task uses this worktree. Keep files on disk.';
    for (const [kind, message, can_force] of [
      ['dirty_worktree', 'Local edits would be lost.', true],
      ['standalone_pending', 'rw run abc is waiting for review.', true],
      ['error', shared, false],
      ['worktree_locked', 'The worktree is locked.', false],
    ] as const) {
      invoke.mockResolvedValueOnce({
        status: 'refused',
        kind,
        message,
        can_force,
        reload_task: false,
      });
      const refused = await complete(
        transition(prompt, M.DeleteThread({ id, removeWorktree: true })),
        'DeleteTask'
      );
      expect(refused.model).toMatchObject({
        modal: 'deleteThread',
        threadTarget: id,
        worktreeError: message,
        forceRequired: can_force,
      });
      expect(refused.toasts).toEqual([]);
      // Keeping the files then ends with no error left beside the result.
      invoke.mockResolvedValueOnce({
        status: 'deleted',
        worktreeRemoved: false,
      });
      const kept = await complete(
        transition(
          refused.model,
          M.DeleteThread({ id, removeWorktree: false })
        ),
        'DeleteTask'
      );
      expect(kept.toasts).toEqual([]);
      expect(ids(kept.model)).not.toContain(id);
    }

    // The task's own dialog has no place for the sentence, so a toast says it.
    const home = desktop(),
      homeId = home.activeThreadId!;
    const busy = 'Another Repo Wizard session is running in this folder.';
    for (const managing of [step(home, M.EditThread({ id: homeId })), home]) {
      invoke.mockResolvedValueOnce({
        status: 'refused',
        kind: 'busy',
        message: busy,
        can_force: false,
        reload_task: false,
      });
      const refused = await complete(
        transition(
          { ...managing, loading: false },
          M.DeleteThread({ id: homeId })
        ),
        'DeleteTask'
      );
      expect(refused.toasts).toEqual([{ title: busy, type: 'error' }]);
      expect(refused.jobs).toEqual([]);
      expect(refused.model).toMatchObject({
        modal: managing.modal,
        worktreeBusy: false,
        activeThreadId: homeId,
      });
    }
  });

  it('leaves the task intact when a standalone result needs a removal decision', async () => {
    const { invoke } = mockDesktop();
    const { id, start } = arrange('archived', 'read', true);
    const message = 'rw run abc is waiting for review.';
    invoke.mockResolvedValueOnce({
      status: 'refused',
      kind: 'standalone_pending',
      message,
      can_force: true,
      reload_task: false,
    });
    const prompt = step(start, M.DeleteThread({ id }));
    const refused = await complete(
      transition(prompt, M.DeleteThread({ id, removeWorktree: true })),
      'DeleteTask'
    );
    expect(refused.model).toMatchObject({
      worktreeError: message,
      forceRequired: true,
      modal: 'deleteThread',
    });
    expect(step(refused.model, M.CloseModal()).threads).toEqual(start.threads);
    for (const force of [false, true]) {
      const result = await complete(
        transition(
          refused.model,
          M.DeleteThread({ id, removeWorktree: force, force })
        ),
        'DeleteTask'
      );
      expect(ids(result.model)).not.toContain(id);
      expect(result.model.worktrees).toEqual(force ? [main] : [main, linked]);
    }
  });

  it('keeps the task and frees the list when the engine will not delete it', async () => {
    const { invoke } = mockDesktop();
    const busy =
      'An internal error occurred: Another Repo Wizard session (rw tui, pid 4242) is running in this folder.';
    for (const [error, removeWorktree] of [
      [refusal, false],
      [refusal, true],
      [busy, true],
    ] as const) {
      const { id, start } = arrange('archived', 'restarted', true);
      const prompt = step(start, M.DeleteThread({ id }));
      const asked = transition(prompt, M.DeleteThread({ id, removeWorktree }));
      invoke.mockClear();
      invoke.mockRejectedValueOnce(error);
      const failed = await complete(asked, 'DeleteTask');
      expect(failed.toasts).toEqual([{ title: error, type: 'error' }]);
      // Nothing was removed and nothing further was asked for.
      expect(failed.jobs).toEqual([]);
      expect(invoke.mock.calls.map(([name]) => name)).toEqual(['task_delete']);
      expect(failed.model.threads).toEqual(prompt.threads);
      expect(failed.model.worktrees).toEqual([main, linked]);
      expect(failed.model).toMatchObject({
        worktreeBusy: false,
        modal: 'deleteThread',
        threadTarget: id,
        forceRequired: false,
        worktreeError: error,
      });
      // The dialog closes, the list answers, and the delete can be asked again.
      expect(step(failed.model, M.CloseModal())).toMatchObject({
        modal: null,
        threadTarget: null,
      });
      expect(
        step(failed.model, M.CloseModal(), M.NewThread()).activeThreadId
      ).not.toBe(start.activeThreadId);
      expect(
        names(
          transition(failed.model, M.DeleteThread({ id, removeWorktree })).jobs
        )
      ).toEqual(['DeleteTask']);
    }

    // A task with no checkout of its own is deleted from its own dialog.
    const home = desktop(),
      id = home.activeThreadId!;
    const managing = step(home, M.EditThread({ id }));
    invoke.mockRejectedValueOnce(busy);
    const failed = await complete(
      transition(managing, M.DeleteThread({ id })),
      'DeleteTask'
    );
    expect(failed.toasts).toEqual([{ title: busy, type: 'error' }]);
    expect(failed.model).toMatchObject({
      activeThreadId: id,
      worktreeBusy: false,
      modal: 'thread',
      threadTarget: id,
    });
    expect(ids(failed.model)).toEqual([id]);
  });

  it('hears the engine after the dialog moved on to something else', () => {
    const home = desktop(),
      id = home.activeThreadId!;
    const asking = transition(
      step(home, M.EditThread({ id })),
      M.DeleteThread({ id })
    );
    expect(names(asking.jobs)).toEqual(['DeleteTask']);
    // Another button in the same dialog closes it while the engine works.
    const pinned = step(asking.model, M.PinThread({ id, pinned: true }));
    expect(pinned).toMatchObject({
      modal: null,
      threadTarget: null,
      worktreeBusy: true,
    });
    const deleted = transition(pinned, taskDeleted(id));
    expect(deleted.toasts).toEqual([]);
    expect(ids(deleted.model)).not.toContain(id);
    expect(deleted.model.worktreeBusy).toBe(false);
    expect(activeThread(deleted.model)).toMatchObject({ worktreePath: root });
  });
});

describe('The status of a task after a restart', () => {
  const taskOf = (m: AppModel, id: string) => m.threads.find(s => s.id === id)!;
  const stored = (m: AppModel) =>
    migrateProject(JSON.parse(JSON.stringify(projectData(m))));
  const restart = (saved: unknown, worktrees: AppModel['worktrees']) =>
    transition(
      initialModel(),
      M.LoadedWorkspace({
        rootPath: root,
        tree: tree(root),
        project: Schema.decodeUnknownSync(Project)(saved),
        worktrees,
        version: 0,
      })
    );
  /** A result on the task in the linked checkout, with main back in front. */
  const withResult = (verdict: VerdictId) => {
    const home = desktop();
    const away = step(
      home,
      M.NewThreadInWorktree({ worktreePath: linked.path })
    );
    const id = away.activeThreadId!;
    const run = runOf('run-1', 'edit', linked.path);
    const done = step(
      live({ ...away, loading: false }, run),
      ended(run.id, verdict)
    );
    const back = step(
      { ...done, loading: false },
      select(home.activeThreadId!)
    );
    return { id, homeId: home.activeThreadId!, m: { ...back, loading: false } };
  };
  const words: [VerdictId, string][] = [
    ['run_stopped', 'Failed'],
    ['check_failed', 'Failed'],
    ['passed', 'Ready'],
    ['stale', 'Stale'],
    ['no_change', 'No change'],
  ];

  for (const [verdict, word] of words)
    it(`still says ${word} for a ${verdict} result whose worktree was removed`, () => {
      const { id, homeId, m } = withResult(verdict);
      expect(threadBadge(taskOf(m, id))).toBe(word);
      expect(threadStatus(taskOf(m, id))).toBe('review');
      // The checkout is removed while the app runs. The result stays in view.
      const gone = { ...m, worktrees: [main] };
      expect(threadBadge(taskOf(gone, id))).toBe(word);

      const saved = stored(gone);
      const restored = restart(saved, [main]);
      const row = taskOf(restored.model, id);
      // No result is saved and no folder is left to ask the engine about.
      expect(row).toMatchObject({ review: null, task: null, reviewError: '' });
      expect(JSON.stringify(restored.jobs)).not.toContain(linked.path);
      expect(restored.model.activeThreadId).toBe(homeId);
      expect(threadBadge(row)).toBe(word);
      expect(threadStatus(row)).toBe('review');
      expect(threadGroups(restored.model).lists.all).toContain(row);
      expect(threadGroups(restored.model).lists.active).not.toContain(row);
      // A second restart reads the same word back.
      const again = restart(stored(restored.model), [main]);
      expect(threadBadge(taskOf(again.model, id))).toBe(word);
      expect(threadStatus(taskOf(again.model, id))).toBe('review');
    });

  it('reads a project saved without the status word as before', () => {
    const { id, m } = withResult('passed');
    const saved = stored({ ...m, worktrees: [main] }) as {
      threads: { id: string; rounds: Record<string, unknown>[] }[];
    };
    for (const thread of saved.threads)
      for (const round of thread.rounds) {
        if (thread.id === id) expect(round.badge).toBe('Ready');
        else expect(round).not.toHaveProperty('badge');
        delete round.badge;
      }
    const restored = restart(saved, [main]);
    const row = taskOf(restored.model, id);
    expect(activeRound(row)).toMatchObject({ status: 'reviewing' });
    expect(activeRound(row)).not.toHaveProperty('badge');
    expect(threadBadge(row)).toBe('Draft');
    expect(threadStatus(row)).toBe('idle');
  });

  it('lets the engine have the last word while the folder is still there', () => {
    const { id, m } = withResult('passed');
    const restored = restart(stored(m), [main, linked]);
    const jobs = restored.jobs
      .filter(job => job.name === 'OpenTask')
      .map(job => (job as { args?: unknown }).args);
    expect(jobs).toContainEqual({ owner: id, rootPath: linked.path });
    // Until it answers, the task shows what it showed when it was saved.
    expect(threadBadge(taskOf(restored.model, id))).toBe('Ready');
    const task = {
      ...sampleModel({ state: 'passed' }).task!,
      id,
      root: linked.path,
    };
    const answer = (review: AppModel['review']) =>
      step(
        restored.model,
        M.TaskLoaded({ owner: id, task, review, viewing: null, marks: {} })
      );
    // The engine holds no result any more: the goal is a draft again.
    const dropped = taskOf(answer(null), id);
    expect(threadBadge(dropped)).toBe('Draft');
    expect(activeRound(dropped)).not.toHaveProperty('badge');
    // The folder moved on: the result it still holds is stale.
    const stale = sampleModel({ state: 'stale' }).review!;
    const moved = taskOf(answer(stale), id);
    expect(threadBadge(moved)).toBe('Stale');
    expect(activeRound(moved)).toMatchObject({
      status: 'reviewing',
      badge: 'Stale',
    });
  });

  it('drops the word with the result it described', () => {
    const { id, m } = withResult('passed');
    const front = step(m, select(id));
    expect(activeRound(activeThread(front)!)).toMatchObject({ badge: 'Ready' });
    const closed = step(
      { ...front, loading: false, review: null },
      M.ThreadClockTick()
    );
    expect(activeRound(activeThread(closed)!)).toMatchObject({
      status: 'draft',
    });
    expect(activeRound(activeThread(closed)!)).not.toHaveProperty('badge');
    expect(threadBadge(activeThread(closed)!)).toBe('Draft');
  });
});
