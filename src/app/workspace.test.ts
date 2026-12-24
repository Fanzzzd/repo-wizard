import { readFileSync, existsSync } from 'node:fs';
import { Effect, Schema } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEMO_ROOT, DEMO_FILES } from '#lib/demo_workspace';
import { paletteItems } from './components/CommandPalette';
import { iconName } from './components/FileIcon';
import { projectData, transition } from './state/AppStore';
import {
  canRunTask,
  closedLoop,
  initialModel,
  project,
  taskAction,
} from './state/domain';
import { InitWorkspace } from './state/commands';
import { pickedSample, sampleModel } from './testing';
import { M, type AppModel } from './types';
import * as api from '../services/tauriApi';

const FOCUS = 'src/cart.js';
const sample = () => sampleModel();
// Questions and legacy copy use files picked by hand.
const picked = () => pickedSample();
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
  it('invokes only registered desktop commands, and reaches the folder through the trial engine alone', () => {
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
    for (const name of [
      'task_run_step',
      'task_retry_step',
      'task_replay_step',
      'task_recheck_step',
    ]) {
      expect(readFileSync('src/services/tauriApi.ts', 'utf8')).toContain(
        "'" + name + "'"
      );
      expect(registered).toContain(name);
    }
    expect(declared.sort()).toEqual(registered);
    expect([...invoked].filter(name => !registered.includes(name))).toEqual([]);
    for (const name of [
      'detect_trial_check',
      'get_folder_trust',
      'acknowledge_folder_trust',
      'trial_trust_notice',
      'open_or_create_task',
      'task_accept',
      'task_undo_write',
      'task_delete',
      'task_clear_pending',
      'view_step',
      'step_files',
      'task_result',
      'task_amend_step',
      'use_step',
      'cancel_trial',
      'answer_trial_permission',
    ])
      expect(invoked, name).toContain(name);
    // The app writes to the folder through Accept and Undo, nothing else.
    for (const name of [
      'run_acp_prompt',
      'cancel_acp_run',
      'write_file_content',
      'create_file_exclusive',
      'delete_file',
      'delete_file_if_matches',
      'move_file',
      'backup_files',
      'revert_file_from_backup',
      'parse_changes_from_markdown',
      'detect_verify_command',
    ])
      expect(invoked, name).not.toContain(name);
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

  it('opens on the task without opening a file or probing an agent', () => {
    const tree = sample().fileTree!;
    const path = DEMO_ROOT + '/test/cart.test.js';
    const { model, jobs } = transition(
      initialModel(),
      M.LoadedWorkspace({
        rootPath: DEMO_ROOT,
        version: 0,
        tree,
        project: { ...project, selectedFilePaths: [path] },
      })
    );
    // The task sheet is the center. A file opens only from Files.
    expect(model.activeFilePath).toBeNull();
    expect(model.selectedFilePaths).toEqual([path]);
    expect(model.view).toBe('workspace');
    expect(taskAction(model).message).toEqual(M.RunAcpSingle());
    expect(model.legacyClipboardEnabled).toBe(false);
    expect(jobs.map(j => j.name)).not.toContain('ReadFile');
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
    ).toBe('CheckTrust');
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
        taskMode: 'single',
        instructions: '',
        selectedFilePaths: [],
      },
    });
  });
  it.each(['whole', 'diff', 'unified'] as const)(
    'copies %s format with the open file, enabled rules and history',
    async format => {
      const m = next(legacy(picked()), M.SetFormat({ format }));
      const copy = await complete(m, M.CopyPrompt());
      const job = copy.jobs[0];
      if (job._tag !== 'Effect') throw Error('Expected clipboard');
      const args = job.args as { text: string };
      expect(args.text).toContain(DEMO_FILES[FOCUS]);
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
      next(legacy(picked()), M.SetMode({ mode: 'qa' })),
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
      tree(tree(picked(), 'scope', 'selected'), 'ignorePatterns', 'test/'),
      M.PreviewPrompt()
    );
    const preface = model.preview.split('--- END META PROMPT')[0];
    expect(preface).toContain('cart.js');
    expect(preface).not.toMatch(/package.json|cart.test.js/);
  });
  it('sorts without changing prompt order, and restores outlines after viewing files', async () => {
    const m = picked(),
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
        M.ReadFile({ path: DEMO_ROOT + '/src/format.js' })
      )
    ).model;
    expect(opened.content).toBe(DEMO_FILES['src/format.js']);
    expect(opened.skeletonFilePaths).toEqual([path]);
    expect(opened.instructions).toBe(m.instructions);
  });
  it('preserves the file and unsubmitted draft across a tool view and the diff', async () => {
    const m = legacy(picked());
    const reply =
      'REWRITE ' +
      FOCUS +
      '\n```js\n' +
      DEMO_FILES[FOCUS].replace('return subtotal;', 'return subtotal - 1;') +
      '```';
    const draft = next(m, M.SetField({ field: 'legacy', value: reply }));
    const back = next(
      next(draft, M.SetView({ view: 'review' })),
      M.SetView({ view: 'workspace' })
    );
    expect(back.activeFilePath).toBe(m.activeFilePath);
    expect(back.legacy).toBe(draft.legacy);
    // A pasted reply is never parsed or written: no message turns it into a change.
    expect(back.review).toBeNull();
  });
  it('runs the closed loop for an edit, with or without the check', () => {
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
      ...pickedSample(),
      rootPath: '/repo',
      selectedAgentId: 'one',
      agents: [agent],
      probes: [
        ['one', { ok: true, agentName: 'A', models: [], protocolVersion: 1 }],
      ],
      verifyCmd: 'pnpm test',
      autoVerify: true,
    };
    expect(m.activeFilePath).not.toBeNull();
    expect(m.taskMode).toBe('single');
    expect(closedLoop(m)).toBe(true);
    expect(canRunTask(m)).toBe(true);
    expect(taskAction(m)).toEqual({ label: 'Run', message: M.RunAcpSingle() });
    expect(paletteItems(m).map(i => i.action._tag)).not.toContain(
      'PreviewPrompt'
    );
    // The first run in a folder asks the engine for its trust record.
    expect(transition(m, M.RunAcpSingle()).jobs.map(j => j.name)).toEqual([
      'CheckTrust',
    ]);
    const trusted = { ...m, trusted: ['/repo'] };
    const started = next(trusted, M.RunAcpSingle());
    expect(started.runs).toMatchObject([
      { mode: 'edit', verifyCmd: 'pnpm test', autoVerify: true, maxTries: 2 },
    ]);
    // Turning the check off drops the check. The trial itself always runs.
    const unchecked = next(trusted, M.ToggleAutoVerify());
    expect(closedLoop(unchecked)).toBe(true);
    expect(taskAction(unchecked).label).toBe('Run');
    expect(next(unchecked, M.RunAcpSingle()).runs).toMatchObject([
      { mode: 'edit', autoVerify: false },
    ]);
    // An edit needs no picked files: the harness reads the repo itself.
    const bare = { ...m, selectedFilePaths: [], context: [] };
    expect(canRunTask(bare)).toBe(true);
    const ask = next(m, M.SetTaskMode({ mode: 'ask' }));
    expect(closedLoop(ask)).toBe(false);
    expect(taskAction(ask).label).toBe('Ask');
    // A question runs in a trial copy too, with nothing to check.
    expect(
      next({ ...ask, trusted: ['/repo'] }, M.RunAcpSingle()).runs
    ).toMatchObject([
      { mode: 'qa', verifyCmd: '', autoVerify: false, maxTries: 1 },
    ]);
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
      { ...desktop, preparing: 'single' as const },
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
    expect(m.taskMode).toBe('single');
    for (const event of [
      M.ToggleLegacyClipboard(),
      M.SetTaskMode({ mode: 'clipboard' }),
      M.SetField({ field: 'legacy', value: 'reply' }),
      M.CopyPrompt(),
      M.CopyText({ text: 'hidden' }),
    ]) {
      const { model, jobs } = transition(m, event);
      expect(model).toMatchObject({
        legacyClipboardEnabled: false,
        taskMode: 'single',
        legacy: '',
        reviewBusy: false,
      });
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

  it.each(['single', 'ask'] as const)(
    'disables legacy immediately, clears drafts and returns from %s to an edit task',
    mode => {
      const base = next(picked(), M.SetTaskMode({ mode }));
      const entered = legacy(base);
      expect(entered.taskMode).toBe('clipboard');
      const draft = next(
        entered,
        M.SetField({ field: 'legacy', value: 'clipboard response' })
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
        taskMode: 'single',
        composerMode: 'edit',
        legacy: '',
        preview: '',
        reviewError: '',
        preparing: null,
        activeFilePath: base.activeFilePath,
        instructions: base.instructions,
      });
      expect(
        next({ ...saving, legacyClipboardEnabled: false }, M.SaveSettings())
      ).toMatchObject({ taskMode: 'single', legacy: '', preparing: null });
      expect(
        transition(
          disabled,
          M.Prepared({ action: 'copy', time: 1234, prompt: 'late' })
        ).jobs
      ).toEqual([]);
    }
  );
  it('never persists the task mode, and restores Q&A as Ask', () => {
    const state = legacy(picked());
    const data = projectData(state);
    expect(data).not.toHaveProperty('legacyClipboardEnabled');
    expect(data).not.toHaveProperty('taskMode');
    expect(data).not.toHaveProperty('lastEditTaskMode');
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
      taskMode: 'single',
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
        taskMode: 'single',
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
