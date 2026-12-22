import { Effect, Schema } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEMO_ROOT,
  SAMPLE_RUN,
  SAMPLE_TASKS,
  verdictFixture,
} from '#lib/demo_workspace';
import type { TrialReceipt, VerdictId } from '../../types';
import { M, Project, type AppMessage, type AppModel, type Run } from '../types';
import { paletteItems } from '../components/CommandPalette';
import { sampleModel } from '../testing';
import { projectData, transition } from './AppStore';
import { type Job, SaveProject, watchProject } from './commands';
import { idle, initialModel, project } from './domain';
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
  const invoke = vi.fn(async (cmd: string, args: Record<string, unknown>) => {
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
      case 'is_binary_file':
        return false;
      case 'read_file_content':
        return 'source';
      default:
        throw Error('Unexpected command ' + cmd);
    }
  });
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
    const empty = step(m, instructions('old'), M.DeleteThread({ id }));
    expect(empty.threads).toHaveLength(1);
    expect(empty.activeThreadId).not.toBe(id);
    expect(empty.instructions).toBe('');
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
    const dirty = await complete(
      transition(prompt, M.DeleteThread({ id, removeWorktree: true })),
      'RemoveWorktree'
    );
    expect(dirty.model).toMatchObject({
      forceRequired: true,
      modal: 'deleteThread',
      activeThreadId: id,
    });
    expect(invoke).toHaveBeenCalledWith('remove_worktree', {
      repoPath: root,
      worktreePath: linked.path,
      force: false,
    });
    const removed = await complete(
      transition(dirty.model, force),
      'RemoveWorktree'
    );
    expect(invoke).toHaveBeenCalledWith('remove_worktree', {
      repoPath: root,
      worktreePath: linked.path,
      force: true,
    });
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
    const deleted = transition(
      deleting.model,
      M.TaskDeleted({ id, removeWorktree: false, force: false })
    );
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
    const remove = M.DeleteThread({ id: current.activeThreadId! });
    const available = { ...current, loading: false };
    expect(step(available, remove).activeThreadId).toBe(sibling.activeThreadId);
    const settled = step(
      available,
      M.SettleThread({ id: sibling.activeThreadId!, settled: true })
    );
    expect(step(settled, remove).activeThreadId).toBe(home.activeThreadId);
    const archived = step(
      settled,
      M.ArchiveThread({ id: home.activeThreadId!, archived: true })
    );
    expect(step(archived, remove).activeThreadId).toBe(other.activeThreadId);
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
