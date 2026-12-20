import { Effect, Schema } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDemoWorkspacePatch,
  DEMO_FILES,
  DEMO_ROOT,
} from '#lib/demo_workspace';
import { M, Project, type AppMessage, type AppModel } from '../types';
import { paletteItems } from '../components/CommandPalette';
import { projectData, transition } from './AppStore';
import { type Job, SaveProject } from './commands';
import { idle, initialModel, project } from './domain';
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
const demo = (view: AppModel['view'] = 'workspace') =>
  step(
    initialModel(),
    M.DemoWorkspaceLoaded({ patch: createDemoWorkspacePatch({ view }) })
  );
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
  it('binds the four sample threads to their own files, proposals, and rounds', () => {
    const m = demo(),
      [retry, jitter, validate] = m.threads;
    expect(m.threads.map(threadBadge)).toEqual([
      '2 diff',
      'Draft',
      'Done',
      'Done',
    ]);
    expect(m.activeThreadId).toBe(retry.id);
    expect(m.threads.map(s => s.branch)).toEqual([
      'wt/fix-webhook-504',
      'wt/backoff-jitter',
      'main',
      'main',
    ]);
    const a = step(
      m,
      instructions('preserve this draft'),
      M.SetFormat({ format: 'diff' }),
      M.SetView({ view: 'arena' }),
      M.PickWinner({
        path: 'src/deliver.js',
        id: 'A',
        revision: 0,
        generation: m.submittedComparison!.generation,
      })
    );
    const b = step(a, select(jitter.id));
    expect(b.instructions).toMatch(/bounded exponential/);
    expect(b.content).toBe(DEMO_FILES['src/retry.js']);
    expect(b.context.map(f => f.path)).toEqual([
      'src/retry.js',
      'test/retry.test.js',
    ]);
    expect(b.submittedComparison).toBeNull();
    const c = step(b, M.ClearSelection(), select(validate.id));
    expect(c.instructions).toMatch(/non-empty event/);
    expect(c.content).toBe(DEMO_FILES['test/deliver.test.js']);
    expect(c.selectedFilePaths).toHaveLength(2);
    const restored = step(c, select(retry.id));
    expect(restored).toMatchObject({
      view: 'arena',
      editFormat: 'diff',
      instructions: 'preserve this draft',
      selectedFilePaths: m.selectedFilePaths,
      activeFilePath: m.activeFilePath,
      submittedComparison: { selectedWinners: [['src/deliver.js', 'A']] },
    });
    const next = step(restored, M.StartNewRound());
    expect(next).toMatchObject({
      view: 'workspace',
      instructions: '',
      submittedComparison: null,
      specCollapsed: false,
    });
    expect(round(next)).toMatchObject({ number: 2, status: 'draft' });
    expect(activeThread(next)!.rounds[0]).toMatchObject({
      status: 'compared',
      addedLines: 14,
      removedLines: 2,
      touchedFiles: expect.arrayContaining(['src/deliver.js']),
    });
    expect(step(next, select(jitter.id)).selectedFilePaths).toEqual([]);
    expect(round(step(next, select(validate.id))).status).toBe('applied');
  });
  it('simulates creation, rename, same-tree threads, opt-in removal and keeping a checkout without IPC', () => {
    const { invoke } = mockDesktop();
    const a = step(demo(), M.CreateWorktreeThread({ branchName: 'wt/local' }));
    const id = a.activeThreadId!,
      path = activeThread(a)!.worktreePath;
    expect(a.worktrees).toHaveLength(4);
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
    ).toHaveLength(4);
    expect(
      step(prompt, M.DeleteThread({ id, removeWorktree: true })).worktrees
    ).toHaveLength(3);
    expect(invoke).not.toHaveBeenCalled();
  });
  it('keeps clipboard drafts isolated and clears all editable responses on Settings opt-out', () => {
    const a = step(
      demo(),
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
    expect(off.taskMode).toBe('compare');
    expect(off.submittedComparison).not.toBeNull();
  });
  it('isolates a real pending backup even when another same-worktree thread is selected', () => {
    const mainThread = desktop();
    const toLinked = step(
      mainThread,
      M.NewThreadInWorktree({ worktreePath: linked.path })
    );
    const linkedThread = toLinked.activeThreadId!;
    const toMain = step(
      { ...toLinked, loading: false },
      select(mainThread.activeThreadId!)
    );
    const a = step(
      toMain,
      M.LoadedWorkspace({
        rootPath: root,
        version: toMain.graphVersion,
        tree: tree(root),
        project: null,
      })
    );
    const ready = step(
      { ...a, reviewBusy: true },
      M.ReviewReady({
        review: { ...demo('review').review!, backupId: 'native-id' },
      })
    );
    const b = step(ready, M.NewThread());
    expect(b.review).toBeNull();
    for (const state of [ready, b]) {
      for (const action of [
        select(linkedThread),
        M.NewThreadInWorktree({ worktreePath: linked.path }),
        M.CreateWorktreeThread({ branchName: 'new' }),
      ]) {
        const result = transition(state, action);
        expect(result.toasts[0].title).toMatch(/Finish or revert/);
        expect(result.jobs).toEqual([]);
      }
      expect(
        step(state, M.DeleteThread({ id: ready.activeThreadId! })).threads
      ).toEqual(state.threads);
    }
    expect(step(b, select(ready.activeThreadId!)).review).toBe(ready.review);
    const sample = demo('review');
    expect(step(sample, select(sample.threads[1].id)).review).toBeNull();
  });
  it('blocks same-worktree sibling threads from overlapping reviews, live runs, or background auto-staging', () => {
    const a = desktop();
    const ready = step(
      { ...a, reviewBusy: true },
      M.ReviewReady({
        review: { ...demo('review').review!, backupId: 'native-id' },
      })
    );
    const sibling = step(
      ready,
      M.NewThread(),
      instructions('try overlapping edit'),
      M.SetField({
        field: 'legacy',
        value: '### File: index.ts\n```ts\n1\n```',
      })
    );
    const siblingLegacy = { ...sibling, legacyClipboardEnabled: true };
    for (const action of [
      M.StartReviewFromMarkdown({
        markdown: '### File: index.ts\n```ts\n1\n```',
        sourceModel: 'Clipboard',
      }),
      M.StartReviewFromOps(),
      M.RunAcpSingle(),
      M.RunAcpDuel(),
    ]) {
      const blocked = transition(siblingLegacy, action);
      expect(blocked.jobs).toEqual([]);
      expect(blocked.toasts[0].title).toMatch(
        /Finish the active review or edit run on this worktree first/
      );
    }

    // Background single-agent edit finishing while a sibling holds a desktop review
    // preserves rawMarkdown on the owning thread instead of staging a second backup.
    const cleanA = desktop();
    const aId = cleanA.activeThreadId!;
    const bgRun = {
      id: 'bg-desktop-edit',
      target: 'single',
      rootPath: root,
      config: { id: 'a', name: 'A', command: 'acp', args: [] },
      modelId: '',
      prompt: 'change',
      mode: 'edit' as const,
      label: 'A',
    };
    const runningA = step(
      { ...cleanA, runs: [bgRun], singleLabel: 'A' },
      M.AcpChunk({ id: bgRun.id, frame: idle })
    );
    const siblingB = step(runningA, M.NewThread(), instructions('second edit'));
    // While A has an active edit run, sibling B cannot start a review or harness run.
    expect(transition(siblingB, M.RunAcpSingle()).jobs).toEqual([]);
    const reviewingB = step(
      { ...siblingB, reviewBusy: true },
      M.ReviewReady({
        review: { ...demo('review').review!, backupId: 'b-backup' },
      })
    );
    const doneBg = transition(
      reviewingB,
      M.AcpDone({
        id: bgRun.id,
        frame: { ...idle, rawMarkdown: '### File: index.ts\n```ts\n2\n```' },
        error: null,
      })
    );
    expect(doneBg.jobs).toEqual([]);
    expect(doneBg.toasts[0].title).toMatch(
      /Finish the active review or edit run on this worktree first/
    );
    const resumedA = step(doneBg.model, select(aId));
    expect(resumedA.review).toBeNull();
    expect(resumedA.single.rawMarkdown).toContain('### File: index.ts');

    // Prepared async prompt and background HarnessDone also refuse conflicting desktop mutations/backups.
    const preparedBlocked = transition(
      { ...siblingLegacy, preparing: 'single' },
      M.Prepared({ action: 'single', prompt: 'p', time: 1 })
    );
    expect(preparedBlocked.jobs).toEqual([]);
    expect(preparedBlocked.toasts[0].title).toMatch(
      /Finish the active review or edit run on this worktree first/
    );

    const hRun = {
      id: 'bg-harness',
      target: 'single',
      rootPath: root,
      config: { id: 'a', name: 'A', command: 'acp', args: [] },
      modelId: '',
      prompt: 'fix',
      mode: 'edit' as const,
      label: 'A',
      harness: {
        verifyCmd: 'npm test',
        maxTurns: 2,
        settings: { respectGitignore: true, customIgnorePatterns: '' },
      },
    };
    const runningH = step(
      { ...cleanA, runs: [hRun], singleLabel: 'A' },
      M.AcpChunk({ id: hRun.id, frame: idle })
    );
    const reviewingH = step(
      { ...step(runningH, M.NewThread()), reviewBusy: true },
      M.ReviewReady({
        review: { ...demo('review').review!, backupId: 'h-backup' },
      })
    );
    const doneH = transition(
      reviewingH,
      M.HarnessDone({
        id: hRun.id,
        frame: { ...idle, rawMarkdown: '### File: index.ts\n```ts\n3\n```' },
        error: null,
        result: {
          success: true,
          verified: true,
          applyOk: true,
          firstTryApplyOk: true,
          turns: 1,
          promptTokens: 10,
          totalTokens: 20,
          naiveFullTokens: 40,
          skeletonTokensSaved: 20,
          packMs: 5,
          verifyMs: 20,
          wallMs: 100,
          verifyCmd: 'npm test',
          verifyOutput: 'ok',
          finalMarkdown: '### File: index.ts\n```ts\n3\n```',
          operations: [],
          error: null,
        },
      })
    );
    expect(doneH.model.threads.find(s => s.id === aId)?.unread).toBe(true);
    expect(doneH.jobs).toEqual([]);
    expect(doneH.toasts[0].title).toMatch(
      /Finish the active review on this worktree before staging this candidate/
    );
  });
  it('retires a review cleanly and records only the applied files on the completed round', () => {
    const sample = demo('review');
    const close = (m: AppModel) =>
      step(m, M.FinishReview(), M.Confirm(), M.ReviewFinished());
    expect(round(close(sample)).status).toBe('compared');
    const review = sample.review!;
    const applied = step(
      { ...sample, reviewBusy: true },
      M.ReviewUpdated({
        review: {
          ...review,
          changes: review.changes.map(c =>
            c.id === review.activeId ? { ...c, status: 'applied' } : c
          ),
        },
      })
    );
    expect(round(close(applied))).toMatchObject({
      status: 'applied',
      touchedFiles: ['src/deliver.js'],
      addedLines: 3,
      removedLines: 1,
    });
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
    const run = {
      id: 'active',
      target: 'single',
      rootPath: root,
      config: { id: 'a', name: 'a', command: 'acp', args: [] },
      modelId: '',
      prompt: 'question',
      mode: 'qa' as const,
      label: 'A',
    };
    const live = step(
      { ...a, runs: [run] },
      M.AcpChunk({ id: run.id, frame: idle })
    );
    expect(round(live).status).toBe('running');
    const b = step(
      live,
      M.NewThread(),
      instructions('next task'),
      M.FileLoaded({ version: a.fileVersion, content: 'stale', media: null })
    );
    const done = step(
      b,
      M.AcpDone({
        id: run.id,
        frame: { ...idle, rawMarkdown: 'answer' },
        error: null,
      })
    );
    const owner = done.threads.find(s => s.id === id)!;
    expect(owner.unread).toBe(true);
    expect(threadStatus(owner)).toBe('done');
    expect(activeThread(step(done, select(id)))?.unread).toBe(false);
    expect(done.single.rawMarkdown).toBe('');
    expect(done.content).toBe('');
    expect(done.instructions).toBe('next task');
    expect(step(done, select(id)).single.rawMarkdown).toBe('answer');
  });
  it('stages a background edit only in its owning thread', async () => {
    const source = demo();
    const id = source.activeThreadId!;
    const run = {
      id: 'background',
      target: 'single',
      rootPath: DEMO_ROOT,
      config: { id: 'a', name: 'A', command: 'acp', args: [] },
      modelId: '',
      prompt: 'change',
      mode: 'edit' as const,
      label: 'A',
    };
    const running = step(
      { ...source, runs: [run], singleLabel: 'Test' },
      M.AcpChunk({ id: run.id, frame: idle })
    );
    const other = step(running, select(source.threads[1].id));
    const finished = transition(
      other,
      M.AcpDone({
        id: run.id,
        frame: {
          ...idle,
          rawMarkdown: source.submittedComparison!.slots[0].rawMarkdown,
        },
        error: null,
      })
    );
    expect(finished.model.reviewBusy).toBe(false);
    const { model } = await complete(finished, 'StartReviewFromMarkdown');
    expect(model.review).toBeNull();
    expect(model.instructions).toBe(other.instructions);
    expect(model.activeThreadId).toBe(other.activeThreadId);
    const resumed = step(model, select(id));
    expect(resumed.review?.changes).toHaveLength(3);
    expect(resumed.view).toBe('review');
    expect(resumed.rightRailOpen).toBe(false);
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
  const ready = (): AppModel => ({
    ...desktop(),
    instructions: 'Explain retry rules',
    taskMode: 'ask',
    composerMode: 'qa',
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
  });
  const prepared = M.Prepared({
    action: 'single',
    prompt: 'question',
    time: 1,
  });
  const status = (m: AppModel) => threadStatus(activeThread(m)!);

  it('groups pinned threads once, excludes archives and keeps execution independent of triage', () => {
    const m = demo(),
      [retry, jitter, validate, headers] = m.threads;
    expect(m.threads.map(threadStatus)).toEqual([
      'review',
      'idle',
      'done',
      'done',
    ]);
    expect(threadBadge(activeThread(demo('review'))!)).toBe('3 pending');
    const pinned = step(m, M.PinThread({ id: jitter.id, pinned: true }));
    expect(
      threadGroups(pinned).groups.map(g => [g.title, g.items.map(s => s.id)])
    ).toEqual([
      ['Pinned', [jitter.id]],
      ['Active', [retry.id, validate.id]],
    ]);
    // Without a pinned or running thread the default view is one unlabelled list.
    expect(
      threadGroups(m).groups.map(g => [g.title, g.items.map(s => s.id)])
    ).toEqual([['', [retry.id, jitter.id, validate.id]]]);
    const triaged = step(pinned, settle(validate.id), archive(jitter.id));
    expect(triaged.worktrees).toBe(m.worktrees);
    expect(threadGroups(triaged).lists.active).toEqual([retry]);
    expect(
      threadGroups(step(triaged, filter('settled'))).groups[0].items.map(
        s => s.id
      )
    ).toEqual([validate.id, headers.id]);
    expect(
      threadGroups(step(triaged, filter('archived'))).groups[0].items[0]
    ).toMatchObject({ id: jitter.id, pinned: true });
    expect(
      threadGroups(step(triaged, filter('all'))).groups[0].items
    ).toHaveLength(4);
    const restored = step(
      triaged,
      archive(jitter.id, false),
      M.PinThread({ id: jitter.id, pinned: false }),
      settle(validate.id, false)
    );
    expect(restored.threads).toEqual(m.threads);
    expect(
      threadGroups(step(restored, filter('done'))).groups[0].items
    ).toEqual([validate]);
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
      M.SetField({ field: 'threadFilter', value: 'jit' })
    );
    expect(searching.menu).toBe('threads');
    const picked = step(searching, filter('all'));
    expect(picked).toMatchObject({
      menu: null,
      drawer: 'threads',
      threadFilterMode: 'all',
      threadFilter: 'jit',
    });
    expect(threadGroups(picked).groups[0].items.map(s => s.title)).toEqual([
      'Add jitter to 503 backoff',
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
      'Show working threads',
      'Show done threads',
      'Show settled threads',
      'Show archived threads',
      'Show all threads',
    ]);
    expect(shown(step(demo(), filter('settled')))).toContain(
      'Show active threads'
    );
  });

  it('targets the selected thread in the palette and reverses the same actions', () => {
    let m = demo();
    const id = m.activeThreadId!;
    for (const title of [
      'Pin thread',
      'Settle thread',
      'Mark thread unread',
      'Archive thread',
      'Unarchive thread',
      'Unsettle thread',
      'Unpin thread',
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

  it('keeps failures from background harness runs on the owner through restore', () => {
    const m = ready(),
      id = m.activeThreadId!;
    const live = step(
      { ...m, preparing: 'harness' },
      M.Prepared({ action: 'harness', prompt: 'fix', time: 1 })
    );
    const result = step(
      live,
      M.NewThread(),
      M.HarnessDone({
        id: live.runs[0].id,
        error: 'timeout',
        result: null,
        frame: idle,
      })
    );
    const owner = result.threads.find(s => s.id === id)!;
    expect(owner.unread).toBe(true);
    expect(threadStatus(owner)).toBe('failed');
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
    expect(activeThread(restored)).toMatchObject({
      pinned: true,
      settled: true,
      archived: true,
      unread: true,
      updatedAt: activeThread(m)!.updatedAt,
    });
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
      M.StartNewRound(),
      M.RunAcpSingle(),
      M.Failed({ scope: 'prompt', error: 'packing failed' }),
    ]) {
      expect(activeThread(step(hidden, action))).toMatchObject({
        settled: false,
        archived: false,
      });
    }
    const preparing = step(hidden, M.RunAcpSingle());
    const running = step(preparing, prepared);
    for (const state of [preparing, running]) {
      expect(status(state)).toBe('working');
      expect(
        threadGroups(step(state, filter('working'))).groups[0].items
      ).toEqual(state.threads);
      expect(transition(state, settle(id)).toasts[0].title).toBe(
        'Wait for the active run to finish before settling.'
      );
      expect(transition(state, archive(id)).toasts[0].title).toBe(
        'Finish the active turn or review before archiving.'
      );
    }
    const failure = M.AcpDone({
      id: running.runs[0].id,
      error: 'offline',
      frame: idle,
    });
    const other = step(running, M.NewThread(), failure);
    const failed = other.threads.find(s => s.id === id)!;
    expect(threadBadge(failed)).toBe('Failed');
    expect(failed.unread).toBe(true);
    const opened = step(other, select(id), failure);
    expect(activeThread(opened)!.unread).toBe(false);
    expect(status(opened)).toBe('failed');
    expect(status(step(opened, M.RunAcpSingle()))).toBe('working');
    expect(status(step(opened, M.StartNewRound()))).toBe('idle');
  });

  it('protects live desktop backups during triage and resumes on staging', () => {
    const m = desktop(),
      id = m.activeThreadId!;
    const hidden = step(m, settle(id), archive(id));
    const staging = step(
      { ...hidden, legacyClipboardEnabled: true },
      M.StartReviewFromMarkdown({ markdown: 'response', sourceModel: 'test' })
    );
    expect(staging.reviewBusy).toBe(true);
    expect(activeThread(staging)).toMatchObject({
      archived: false,
      settled: false,
    });
    const reviewing = step(
      staging,
      M.ReviewReady({
        review: { ...demo('review').review!, backupId: 'real-backup' },
      })
    );
    const settled = step(reviewing, settle(id));
    expect(activeThread(settled)).toMatchObject({
      settled: true,
      review: { backupId: 'real-backup' },
    });
    for (const state of [
      staging,
      reviewing,
      settled,
      step(settled, M.NewThread()),
    ]) {
      const blocked = transition(state, archive(id));
      expect(blocked.toasts[0].title).toBe(
        'Finish the active turn or review before archiving.'
      );
      expect(blocked.jobs).toEqual([]);
      expect(blocked.model.worktrees).toBe(m.worktrees);
    }
  });

  it('marks completed background analysis unread and retains usable proposals on partial failure', () => {
    const m = demo('arena'),
      id = m.activeThreadId!,
      analysis = m.submittedComparison!.slots[0].analysis!;
    const pending = step(
      m,
      settle(id),
      archive(id),
      M.AnalyzeArenaMarkdown({ id: 'A' }),
      M.Confirm()
    );
    expect(status(pending)).toBe('working');
    expect(activeThread(pending)).toMatchObject({
      archived: false,
      settled: false,
    });
    const revision = pending.submittedComparison!.slots[0].revision;
    const other = step(pending, M.NewThread());
    const failed = M.AnalysisFailed({
      id: 'A',
      revision,
      error: 'broken patch',
    });
    const owner = (m: AppModel) => m.threads.find(s => s.id === id)!;
    for (const message of [
      M.Analyzed({ id: 'A', revision, analysis }),
      failed,
    ]) {
      const result = step(other, message);
      expect(owner(result).unread).toBe(true);
      expect(threadStatus(owner(result))).toBe('review');
      expect(activeThread(result)?.unread).toBe(false);
      expect(activeThread(step(result, select(id)))?.unread).toBe(false);
    }
    const retry = step(
      pending,
      failed,
      M.AnalyzeArenaMarkdown({ id: 'B' }),
      M.Confirm()
    );
    const bothFailed = step(
      retry,
      M.AnalysisFailed({
        id: 'B',
        revision: retry.submittedComparison!.slots[1].revision,
        error: 'offline',
      })
    );
    expect(status(bothFailed)).toBe('failed');
  });
});
