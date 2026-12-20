import { readFileSync, existsSync } from 'node:fs';
import { Effect, Schema } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDemoWorkspacePatch,
  DEMO_ROOT,
  DEMO_FILES,
  sampleResponse,
} from '#lib/demo_workspace';
import { paletteItems } from './components/CommandPalette';
import { iconName } from './components/FileIcon';
import { projectData, transition } from './state/AppStore';
import { canRunTask, initialModel, project, taskAction } from './state/domain';
import { InitWorkspace } from './state/commands';
import { M, type AppModel } from './types';
import * as api from '../services/tauriApi';

const sample = () =>
  transition(
    initialModel(),
    M.DemoWorkspaceLoaded({
      patch: createDemoWorkspacePatch({ view: 'workspace' }),
    })
  ).model;
const next = (m: AppModel, msg: typeof M.Type) => transition(m, msg).model;
function legacy(m: AppModel) {
  const opened = next(m, M.OpenModal({ modal: 'settings' }));
  const enabled = next(opened, M.ToggleLegacyClipboard());
  return next(
    next(enabled, M.SaveSettings()),
    M.SetTaskMode({ mode: 'clipboard' })
  );
}
async function complete(m: AppModel, msg: typeof M.Type) {
  const { jobs, model } = transition(m, msg);
  const job = jobs[0];
  if (job?._tag !== 'Effect') throw Error('No job for ' + msg._tag);
  const result = await Effect.runPromise(job.effect);
  if (!Schema.is(M)(result)) throw Error('Invalid result for ' + msg._tag);
  return transition(model, result);
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
describe('Workspace', () => {
  it('keeps all 48 desktop commands in sync with their IPC calls', () => {
    const handlers = readFileSync('src-tauri/src/lib.rs', 'utf8');
    const registered = Array.from(
      handlers.matchAll(/commands::(\w+)/g),
      m => m[1]
    ).sort();
    const declared = Array.from(
      readFileSync('src-tauri/src/commands.rs', 'utf8').matchAll(
        /#\[tauri::command\]\s+pub (?:async )?fn (\w+)/g
      ),
      m => m[1]
    );
    const invoked = new Set(
      [
        'src/services/tauriApi.ts',
        'src/services/projectService.ts',
        'src/app/state/commands.ts',
      ].flatMap(file =>
        Array.from(
          readFileSync(file, 'utf8').matchAll(
            /\binvoke(?:<[^>]+>)?\(\s*'(\w+)'/g
          ),
          m => m[1]
        )
      )
    );
    expect(registered).toHaveLength(48);
    expect(declared.sort()).toEqual(registered);
    expect([...invoked].sort()).toEqual(registered);
  });

  it('passes worktree paths, optional bases and explicit force choices through IPC', async () => {
    const invoke = vi.fn();
    vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke } });
    const repoPath = '/example repo';
    const worktreePath = '/managed worktrees/topic';
    await api.listWorktrees(repoPath);
    await api.createWorktree(repoPath, 'topic');
    await api.createWorktree(repoPath, 'other', 'HEAD~1');
    await api.removeWorktree(repoPath, worktreePath, false);
    await api.removeWorktree(repoPath, worktreePath, true);
    expect(invoke.mock.calls.map(([cmd, args]) => [cmd, args])).toEqual([
      ['list_worktrees', { repoPath }],
      ['create_worktree', { repoPath, branchName: 'topic', baseRef: null }],
      ['create_worktree', { repoPath, branchName: 'other', baseRef: 'HEAD~1' }],
      ['remove_worktree', { repoPath, worktreePath, force: false }],
      ['remove_worktree', { repoPath, worktreePath, force: true }],
    ]);
  });

  it('opens the selected file in Compare without probing an agent', () => {
    const tree = sample().fileTree!;
    const path = DEMO_ROOT + '/test/retry.test.js';
    const { model, jobs } = transition(
      initialModel(),
      M.LoadedWorkspace({
        rootPath: DEMO_ROOT,
        version: 0,
        tree,
        project: { ...project, selectedFilePaths: [path] },
      })
    );
    expect(model.activeFilePath).toBe(path);
    expect(taskAction(model).message).toEqual(M.RunAcpDuel());
    expect(model.legacyClipboardEnabled).toBe(false);
    expect(jobs.map(j => j.name)).toContain('ReadFile');
    const discovery = transition(
      { ...model, rootPath: '/repo' },
      M.Discovered({
        agents: [
          {
            id: 'local',
            available: true,
            source: 'builtin',
            command: 'local',
            args: [],
            name: 'Local',
            note: '',
          },
        ],
      })
    );
    expect(discovery.jobs).toHaveLength(0);
    expect(
      transition(discovery.model, M.ProbeAcp({ id: 'local' })).jobs[0]?.name
    ).toBe('ProbeAcp');
  });
  it('opens the browser demo directly on a populated workspace', async () => {
    vi.stubGlobal('window', {
      location: {
        search:
          '?demo=1&manual=1&taskMode=clipboard&legacyClipboardEnabled=true',
      },
    });
    const message = await Effect.runPromise(InitWorkspace.make().effect);
    expect(message).toMatchObject({
      _tag: 'DemoWorkspaceLoaded',
      preferences: { legacyClipboardEnabled: false },
      patch: {
        view: 'workspace',
        taskMode: 'compare',
        content: DEMO_FILES['src/deliver.js'],
      },
    });
  });
  it.each(['whole', 'diff', 'unified'] as const)(
    'copies %s format with the open file, enabled rules and history',
    async format => {
      const m = next(legacy(sample()), M.SetFormat({ format }));
      const copy = await complete(m, M.CopyPrompt());
      const job = copy.jobs[0];
      if (job._tag !== 'Effect') throw Error('Expected clipboard');
      const args = job.args as { text: string };
      expect(args.text).toContain(DEMO_FILES['src/deliver.js']);
      expect(args.text).toContain('Code reviewer');
      expect(args.text).toContain(
        { whole: 'REWRITE', diff: 'SEARCH', unified: 'Standard Unified Diff' }[
          format
        ]
      );
      const restored = next(
        {
          ...copy.model,
          instructions: '',
          editFormat: 'whole',
          panel: 'history',
        },
        M.RestoreHistory({ id: copy.model.promptHistory[0].id })
      );
      expect(restored).toMatchObject({
        panel: 'compose',
        instructions: m.instructions,
        editFormat: format,
        activeFilePath: m.activeFilePath,
      });
    }
  );
  it('keeps Q&A local and omits editing rules and disabled pills', async () => {
    const m = next(
      next(legacy(sample()), M.SetMode({ mode: 'qa' })),
      M.ToggleMeta({ id: 'starter-reviewer' })
    );
    expect(m.taskMode).toBe('clipboard');
    const { model } = await complete(m, M.PreviewPrompt());
    expect(model.preview).not.toMatch(/File Editing Rules|Code reviewer/);
    expect(model.preview).toContain('File tree');
    expect(model.activeFilePath).toBe(m.activeFilePath);
  });
  it('renders the selected subtree and respects exclusions', async () => {
    const tree = (
      m: AppModel,
      field: 'scope' | 'ignorePatterns',
      value: string
    ) => next(m, M.EditMeta({ id: 'starter-tree', field, value }));
    const { model } = await complete(
      tree(tree(sample(), 'scope', 'selected'), 'ignorePatterns', 'test/'),
      M.PreviewPrompt()
    );
    const preface = model.preview.split('--- END META PROMPT')[0];
    expect(preface).toContain('deliver.js');
    expect(preface).not.toMatch(/package.json|deliver.test.js/);
  });
  it('sorts without changing prompt order, and restores outlines after viewing files', async () => {
    const m = sample(),
      path = m.activeFilePath!;
    const sorted = next(m, M.SortContext());
    expect(m.tokenSort).toBe(true);
    expect(sorted.tokenSort).toBe(false);
    expect(sorted.selectedFilePaths).toBe(m.selectedFilePaths);
    const outlined = (await complete(sorted, M.ToggleSkeleton({ path }))).model;
    expect(outlined.context[0].tokens).toBeLessThan(m.context[0].tokens);
    const opened = (
      await complete(
        outlined,
        M.ReadFile({ path: DEMO_ROOT + '/src/retry.js' })
      )
    ).model;
    expect(opened.content).toBe(DEMO_FILES['src/retry.js']);
    expect(opened.skeletonFilePaths).toEqual([path]);
    expect(opened.instructions).toBe(m.instructions);
  });
  it('preserves the file and unsubmitted draft across Arena and review', async () => {
    const m = legacy(sample());
    const draft = next(
      m,
      M.SetField({
        field: 'legacy',
        value: m.submittedComparison!.slots[0].rawMarkdown,
      })
    );
    const back = next(
      next(draft, M.SetView({ view: 'arena' })),
      M.SetView({ view: 'workspace' })
    );
    expect(back.activeFilePath).toBe(m.activeFilePath);
    expect(back.legacy).toBe(draft.legacy);
    const ipc = vi.spyOn(api, 'parseChangesFromMarkdown');
    const { model } = await complete(
      back,
      M.StartReviewFromMarkdown({
        markdown: back.legacy,
        sourceModel: 'Clipboard',
      })
    );
    expect(model.review).toMatchObject({
      backupId: 'demo-backup',
      origin: 'task',
    });
    expect(model.review?.changes).toHaveLength(3);
    expect(model.review?.harnessVerification).toBeUndefined();
    expect(ipc).not.toHaveBeenCalled();
  });
  it.each(['../src/retry.js', 'missing.js', '/src/retry.js', '__proto__'])(
    'rejects an unknown sample path %s',
    path => {
      expect(() =>
        sampleResponse('REWRITE ' + path + '\n```js\ntext\n```', 'Clipboard')
      ).toThrow();
    }
  );
  it('selects the correct task action with Monaco open and a ready agent', () => {
    const agent = {
      id: 'one',
      name: 'A',
      command: 'a',
      args: [],
      available: true,
      source: 'builtin',
      note: '',
    };
    const m: AppModel = {
      ...sample(),
      rootPath: '/repo',
      selectedAgentId: 'one',
      agents: [agent],
      probes: [
        ['one', { ok: true, agentName: 'A', models: [], protocolVersion: 1 }],
      ],
      verifyCmd: 'pnpm test',
      autoVerify: true,
    };
    expect(canRunTask(m)).toBe(false);
    const active = next(m, M.SetTaskMode({ mode: 'single' }));
    expect(canRunTask(active)).toBe(true);
    expect(taskAction(active).label).toBe('Run & Verify');
    expect(paletteItems(active).map(i => i.action._tag)).not.toContain(
      'PreviewPrompt'
    );
    expect(transition(active, M.RunAcpSingle()).jobs[0].name).toBe(
      'RunHarness'
    );
    expect(taskAction(next(active, M.ToggleAutoVerify())).label).toBe(
      'Generate patch'
    );
    expect(taskAction(next(active, M.SetTaskMode({ mode: 'ask' }))).label).toBe(
      'Ask agent'
    );
    expect(
      taskAction(next(active, M.SetTaskMode({ mode: 'compare' }))).label
    ).toBe('Run 2 agents');
  });
  it('merges disk matches with instant file results without duplicates or stale navigation', async () => {
    const m = next(
      {
        ...initialModel(),
        rootPath: '/example',
        files: ['/example/src/store.ts'],
      },
      M.FindFile()
    );
    const query = '/store';
    const msg = M.SetField({ field: 'paletteQuery', value: query });
    const { model: searching, jobs } = transition(m, msg);
    expect(jobs.map(j => j.name)).toEqual(['SearchFiles']);
    expect(paletteItems(searching).map(i => i.title)).toContain('src/store.ts');
    const result = M.FilesFound({
      query,
      rootPath: '/example',
      results: ['/example/src/store.ts', '/example/src/store.test.ts'],
    });
    const fresh = next(searching, result);
    expect(
      paletteItems(fresh)
        .filter(i => i.section === 'File')
        .map(i => i.title)
    ).toEqual(['src/store.ts', 'src/store.test.ts']);
    for (const stale of [
      next(searching, M.CloseModal()),
      { ...searching, rootPath: '/other' },
      next(searching, M.SetField({ field: 'paletteQuery', value: '/next' })),
    ]) {
      expect(next(stale, result).diskMatches).toEqual([]);
    }
    expect(transition(next(sample(), M.FindFile()), msg).jobs).toHaveLength(0);
  });
  it('prevents closing a busy desktop session or sample through IPC', () => {
    const desktop = { ...initialModel(), rootPath: '/repo' };
    for (const m of [
      sample(),
      { ...desktop, reviewBusy: true },
      { ...desktop, loading: true },
      { ...desktop, terminalBusy: true },
    ]) {
      expect(transition(m, M.CloseWindow()).jobs).toHaveLength(0);
    }
    expect(transition(desktop, M.CloseWindow()).jobs.map(j => j.name)).toEqual([
      'CloseWindow',
    ]);
  });
  it('refuses an invalid commit reference before generating a Git meta prompt', async () => {
    const desktop = { ...initialModel(), rootPath: '/repo' };
    const git = vi.spyOn(api, 'getGitDiff');
    const added = next(desktop, M.AddMeta({ kind: 'git' }));
    const id = added.enabledMetaPromptIds[0];
    const configured = next(
      added,
      M.EditMeta({ id, field: 'gitType', value: 'commit' })
    );
    const bad = next(
      configured,
      M.EditMeta({ id, field: 'hash', value: 'invalid' })
    );
    const { toasts } = await complete(bad, M.PreviewPrompt());
    expect(toasts[0]?.title).toContain('commit hash');
    expect(git).not.toHaveBeenCalled();
    git.mockResolvedValueOnce('diff with literal $& and $$');
    const good = next(
      configured,
      M.EditMeta({ id, field: 'hash', value: '1234567' })
    );
    const { model } = await complete(good, M.PreviewPrompt());
    expect(model.preview).toContain('diff with literal $& and $$');
    expect(git).toHaveBeenCalledWith('/repo', {
      type: 'commit',
      hash: '1234567',
    });
  });
  it('keeps the copy command out of the palette and rejects direct or delayed legacy actions by default', () => {
    const m = sample();
    expect(m.legacyClipboardEnabled).toBe(false);
    expect(m.taskMode).toBe('compare');
    for (const event of [
      M.ToggleLegacyClipboard(),
      M.SetTaskMode({ mode: 'clipboard' }),
      M.SetField({ field: 'legacy', value: 'reply' }),
      M.CopyPrompt(),
      M.CopyText({ text: 'hidden' }),
      M.StartReviewFromMarkdown({
        markdown: 'reply',
        sourceModel: 'Clipboard',
      }),
      M.SetContestant({ id: 'A', field: 'rawMarkdown', value: 'reply' }),
    ]) {
      const { model, jobs } = transition(m, event);
      expect(model).toMatchObject({
        legacyClipboardEnabled: false,
        taskMode: 'compare',
        legacy: '',
        reviewBusy: false,
      });
      expect(model.contestants[0].rawMarkdown).toBe('');
      expect(jobs).toEqual([]);
    }
    const actions = (model: AppModel) =>
      paletteItems(model).map(i => i.action._tag);
    expect(actions(m)).not.toContain('CopyPrompt');
    expect(actions({ ...m, taskMode: 'clipboard' })).not.toContain(
      'CopyPrompt'
    );
    expect(actions(legacy(m))).toContain('CopyPrompt');
    expect(paletteItems(legacy(m)).map(i => i.title)).toContain(
      'Preview prompt'
    );
    const late = transition(
      { ...m, preparing: 'copy' },
      M.Prepared({ action: 'copy', time: 1, prompt: 'reply' })
    );
    expect(late.jobs).toEqual([]);
    expect(late.model.promptHistory).toEqual([]);
  });

  it.each(['compare', 'single'] as const)(
    'disables legacy immediately, clears drafts and restores %s',
    mode => {
      const base = next(sample(), M.SetTaskMode({ mode }));
      const entered = legacy(base);
      const draft = next(
        next(
          entered,
          M.SetField({ field: 'legacy', value: 'clipboard response' })
        ),
        M.SetContestant({ id: 'B', field: 'rawMarkdown', value: 'paste' })
      );
      const saving = next(
        {
          ...draft,
          preparing: 'copy',
          preview: 'old preview',
          reviewError: 'Invalid manual response',
        },
        M.OpenModal({ modal: 'settings' })
      );
      const disabled = next(saving, M.ToggleLegacyClipboard());
      expect(disabled).toMatchObject({
        legacyClipboardEnabled: false,
        taskMode: mode,
        composerMode: 'edit',
        legacy: '',
        preview: '',
        reviewError: '',
        preparing: null,
        activeFilePath: base.activeFilePath,
        instructions: base.instructions,
      });
      expect(disabled.contestants[1].rawMarkdown).toBe('');
      expect(disabled.submittedComparison).toBe(base.submittedComparison);
      expect(
        next({ ...saving, legacyClipboardEnabled: false }, M.SaveSettings())
      ).toMatchObject({ taskMode: mode, legacy: '', preparing: null });
      expect(
        transition(
          disabled,
          M.Prepared({ action: 'copy', time: 1234, prompt: 'late' })
        ).jobs
      ).toEqual([]);
    }
  );

  it('remembers only the direct edit mode per project, and restores Q&A as Ask', () => {
    const state = legacy(next(sample(), M.SetTaskMode({ mode: 'single' })));
    const data = projectData(state);
    expect(data.lastEditTaskMode).toBe('single');
    expect(data).not.toHaveProperty('legacyClipboardEnabled');
    expect(data).not.toHaveProperty('taskMode');
    for (const composerMode of ['qa', 'edit'] as const) {
      const loaded = next(
        { ...initialModel(), legacyClipboardEnabled: true },
        M.LoadedWorkspace({
          rootPath: DEMO_ROOT,
          version: 0,
          tree: state.fileTree!,
          project: { ...data, composerMode },
        })
      );
      expect(loaded.taskMode).toBe(composerMode === 'qa' ? 'ask' : 'single');
      expect(loaded.lastEditTaskMode).toBe('single');
    }
  });

  it('persists explicit Settings choices, without letting a URL or fixture grant clipboard access', async () => {
    const store = new Map<string, string>();
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => store.set(key, value),
      },
      location: { search: '?demo=1&manual=1&legacyClipboardEnabled=true' },
    });
    const load = async () => {
      const event = await Effect.runPromise(InitWorkspace.make().effect);
      if (!Schema.is(M)(event) || event._tag !== 'DemoWorkspaceLoaded')
        throw Error('Expected sample');
      return next(initialModel(), {
        ...event,
        patch: {
          ...event.patch,
          taskMode: 'clipboard',
          legacyClipboardEnabled: true,
        },
      });
    };
    store.set('app-settings.json', JSON.stringify({ theme: 'violet' }));
    const orig = await load();
    expect(orig).toMatchObject({
      legacyClipboardEnabled: false,
      taskMode: 'compare',
      theme: 'violet',
    });
    for (const enabled of [true, false]) {
      const { jobs } = transition(
        next(await load(), M.OpenModal({ modal: 'settings' })),
        M.ToggleLegacyClipboard()
      );
      const save = jobs.find(job => job.name === 'SaveSettings');
      if (save?._tag !== 'Effect') throw Error('Missing settings write');
      await Effect.runPromise(save.effect);
      expect(
        JSON.parse(store.get('app-settings.json')!).legacyClipboardEnabled
      ).toBe(enabled);
      expect(await load()).toMatchObject({
        legacyClipboardEnabled: enabled,
        taskMode: 'compare',
      });
    }
  });
  it('resolves file and directory artwork from the original distribution', () => {
    for (const file of [
      'main.rs',
      'index.tsx',
      'tests.spec.ts',
      'package.json',
      'a.py',
      'Dockerfile',
      'readme.md',
      'file.unknown',
    ]) {
      expect(existsSync('public/icons/' + iconName(file) + '.svg')).toBe(true);
    }
    for (const dir of [
      'src',
      'docs',
      'tests',
      'lib',
      'dist',
      'scripts',
      'other',
    ]) {
      for (const open of [true, false])
        expect(existsSync('public/icons/' + iconName(dir, open) + '.svg')).toBe(
          true
        );
    }
    expect(readFileSync('public/wand.svg', 'utf8')).toBe(
      readFileSync('src-tauri/icons/512x512.svg', 'utf8')
    );
  });
});
