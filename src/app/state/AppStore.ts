import { foreignTask, scopeOf } from './steps';
import { isDemoPath } from '#lib/demo_sentinel';
import { Schema as S } from 'effect';
import { Command } from 'effect/ui';
import {
  eventOwner,
  folderAvailable,
  hasPendingSessions,
  hydrate,
  leftDrawer,
  projectPath,
  refreshWorktrees,
  restoreThreads,
  rightDrawer,
  syncThread,
  updateThreads,
  wideDiff,
} from './threads';
import { getSpellById } from '#lib/spellbook';
import { inertLine } from './trial';
import type { MetaPromptDefinition } from '../../types';
import {
  M,
  Preferences,
  Project,
  type AppMessage,
  type AppModel,
  type Sound,
  type ToastItem,
} from '../types';
import { paletteChoice, paletteItems } from '../components/CommandPalette';
import {
  freshProject,
  ignore,
  isIdle,
  noTask,
  validTimeout,
  initialModel,
  starterRules,
  listFiles,
  relative,
  toggle,
  unique,
  updateDisabledReason,
} from './domain';
import * as cmd from './commands';
import * as results from './results';
import { updateTurn } from './turns';

export interface Transition {
  readonly model: AppModel;
  patch: (changes: Partial<AppModel>) => void;
  issue: (...jobs: cmd.Job[]) => void;
  send: (message: AppMessage) => void;
  sound: (sound: Sound, combo?: number) => void;
  notice: (title: string, type?: ToastItem['type']) => void;
}
const decodePreferences = S.decodeUnknownSync(Preferences);
const preferences = (m: AppModel) =>
  decodePreferences({
    ...m,
    theme: m.savedTheme ?? m.theme,
    dark: m.savedDark ?? m.dark,
  });
const decodeProject = S.decodeUnknownSync(Project);
export const projectData = (m: AppModel) =>
  decodeProject({
    ...m,
    threads: isDemoPath(m.rootPath)
      ? []
      : m.threads
          .filter(
            s => s.projectRoot === projectPath(m) && !isDemoPath(s.projectRoot)
          )
          // A saved result is a pointer to the engine's receipt. The file
          // text is reloaded from the engine when the folder opens.
          .map(s => ({ ...s, review: null })),
    activeThreadId: isDemoPath(m.rootPath) ? null : m.activeThreadId,
  });
const prefKeys = Object.keys(Preferences.fields) as (keyof Preferences)[];
const projectKeys = Object.keys(Project.fields) as (keyof Project)[];
export const projectChanged = (a: AppModel, b: AppModel) =>
  projectKeys.some(k => a[k] !== b[k]);
/**
 * A task answers for one thread. A message never meets another thread's task,
 * steps or result on the thread it runs for, and never leaves one there, so
 * Back one, View step, Accept and Undo can only reach that thread's folder.
 */
function ownTaskOnly(t: Transition) {
  const m = t.model;
  if (!foreignTask(m)) return;
  t.patch({
    ...noTask,
    recheck: 'idle',
    // A step in view belongs to the task it was read from.
    ...(m.viewing ? { review: m.storedReview ?? null } : {}),
  });
}
/**
 * What an event may still leave behind for a task whose folder is gone. Every
 * other command reads or watches that folder.
 */
const needsNoFolder = (job: cmd.Job) => job.name === cmd.PlaySound.name;
export function transition(previous: AppModel, message: AppMessage) {
  const jobs: cmd.Job[] = [];
  const toasts: ToastItem[] = [];
  let model = { ...previous, serial: previous.serial + 1 };
  const t: Transition = {
    get model() {
      return model;
    },
    patch: changes => {
      model = { ...model, ...changes };
    },
    issue: (...commands) => {
      jobs.push(...commands);
    },
    send: msg => {
      if (msg._tag !== 'AcpChunk' && msg._tag !== 'ThreadClockTick')
        model = { ...model, log: [msg._tag, ...model.log.slice(0, 59)] };
      update(t, msg);
    },
    sound: (sound, combo = 0) => {
      if (model.sfxEnabled) jobs.push(cmd.PlaySound.make({ sound, combo }));
    },
    notice: (title, type = 'success') => {
      // Engine and agent sentences reach toasts. Control sequences do not.
      toasts.push({ title: inertLine(title), type });
    },
  };
  const run = () => {
    ownTaskOnly(t);
    t.send(message);
    ownTaskOnly(t);
  };
  ownTaskOnly(t);
  const owner = eventOwner(model, message);
  if (owner && owner !== model.activeThreadId) {
    const s = model.threads.find(s => s.id === owner);
    const available = !!s && folderAvailable(model, s);
    // A task hears the end of what it started even after its folder is gone:
    // a run or an engine call left waiting would hold the window open. Any
    // other word about a missing folder is a late answer and is dropped.
    if (s && (available || s.reviewBusy || s.runs.length)) {
      const foreground = model;
      model = {
        ...foreground,
        ...hydrate(foreground, s),
        activeThreadId: owner,
        loading: false,
        worktreeBusy: false,
      };
      run();
      syncThread(t, previous, message);
      model = { ...foreground, threads: model.threads };
      return {
        model,
        toasts,
        // Nothing is read from a folder that is gone.
        jobs: (available ? jobs : jobs.filter(needsNoFolder)).map(job =>
          Command.map(job, result =>
            '_tag' in result &&
            result._tag === 'Failed' &&
            result.scope === 'review'
              ? { ...result, owner }
              : result
          )
        ),
        // Engine commands carry their owner themselves.
      };
    }
  } else run();
  syncThread(t, previous, message);
  if (model.timeoutDraft && model.menu !== 'change')
    t.patch({ timeoutDraft: null });
  if (model.confirmation) t.patch({ menu: null, modal: null, drawer: null });
  // The thread filter menu belongs to the thread list, which a narrow window
  // shows in a drawer. Every other menu closes under a dialog or drawer.
  if (
    model.modal ||
    (model.drawer && !(model.drawer === 'threads' && model.menu === 'threads'))
  )
    t.patch({ menu: null });
  if (
    message._tag === 'Initialized' ||
    message._tag === 'DemoWorkspaceLoaded' ||
    previous.savedTheme !== model.savedTheme ||
    previous.savedDark !== model.savedDark ||
    previous.dark !== model.dark ||
    previous.theme !== model.theme ||
    previous.sfxEnabled !== model.sfxEnabled
  )
    t.issue(
      cmd.ApplyTheme.make({
        dark: model.dark,
        theme: model.theme,
        sfx: model.sfxEnabled,
        persistTheme: model.savedTheme === null,
        persistScheme: model.savedDark === null,
      })
    );
  if (
    message._tag !== 'DemoWorkspaceLoaded' &&
    (prefKeys.some(k => model[k] !== previous[k]) ||
      previous.savedTheme !== model.savedTheme ||
      previous.savedDark !== model.savedDark)
  )
    t.issue(cmd.SaveSettings.make({ preferences: preferences(model) }));
  return { model, jobs, toasts };
}
function update(t: Transition, msg: AppMessage): void {
  const { model: m, patch, issue, send, notice, sound } = t;
  const {
    rootPath,
    serial,
    review: session,
    selectedFilePaths: selected,
    skeletonFilePaths: skeleton,
  } = m;
  const scan = { rootPath, settings: ignore(m), version: serial };
  const warn = (title: string) => notice(title, 'warning');
  function contextCounts() {
    const skel = t.model.skeletonFilePaths.length;
    return `${t.model.selectedFilePaths.length - skel} full · ${skel} outlines`;
  }
  function select(
    paths: readonly string[],
    lite: readonly string[] = skeleton,
    forceReload = false
  ) {
    const chosen = unique(paths);
    const set = new Set(chosen),
      skel = unique(lite).filter(x => set.has(x));
    const skelSet = new Set(skel);
    const wanted = new Map<string, boolean>();
    for (const p of chosen) wanted.set(relative(t.model, p), skelSet.has(p));
    const retained = t.model.context.filter(
      f => wanted.get(f.path) === f.isSkeleton
    );
    const have = new Set(retained.map(f => f.path));
    const needsRead =
      chosen.length > 0 &&
      (forceReload ||
        t.model.contextPending ||
        chosen.some(p => !have.has(relative(t.model, p))));
    patch({
      selectedFilePaths: chosen,
      skeletonFilePaths: skel,
      contextVersion: serial,
      contextPending: needsRead,
      contextBusy: false,
      context: retained,
      selectedOnly: chosen.length > 0 && t.model.selectedOnly,
    });
    if (needsRead)
      issue(
        cmd.ReadContext.make({
          rootPath: t.model.rootPath,
          paths: chosen,
          skeleton: skel,
          version: serial,
        })
      );
  }
  if (
    m.preparing &&
    ([
      'SetTaskMode',
      'SetMode',
      'ApplySpell',
      'CastTarot',
      'RestoreHistory',
    ].includes(msg._tag) ||
      (msg._tag === 'SetField' &&
        msg.field === 'instructions' &&
        m.preparing === 'copy'))
  )
    return;
  if (
    isDemoPath(rootPath) &&
    [
      'OpenFolder',
      'OpenProject',
      'InstallCli',
      'CheckCli',
      'NewWindow',
      'CloseWindow',
    ].includes(msg._tag)
  )
    return warn('Sample runs in memory.');
  function leaveLegacy() {
    // Clear editable response drafts, never a running ACP turn or an active
    // change (including its snapshot and provenance).
    patch({
      legacy: '',
      preview: '',
      ...(!m.review && m.taskMode === 'clipboard' ? { reviewError: '' } : {}),
      ...(m.preparing === 'copy' ? { preparing: null } : {}),
      ...(m.taskMode === 'clipboard'
        ? { taskMode: 'single' as const, composerMode: 'edit' as const }
        : {}),
    });
  }
  function modePatch(mode: AppModel['composerMode']) {
    if (m.taskMode === 'clipboard')
      return { composerMode: mode, taskMode: 'clipboard' as const };
    return {
      composerMode: mode,
      taskMode: mode === 'qa' ? ('ask' as const) : ('single' as const),
    };
  }
  if (
    m.worktreeBusy &&
    [
      'OpenProject',
      'LoadDemoWorkspace',
      'CloseModal',
      'RefreshFiles',
      'RunAcpSingle',
      'AskQuestion',
      'RunAgain',
      'StartReviewFromMarkdown',
      'CloseWindow',
    ].includes(msg._tag)
  )
    return;
  switch (msg._tag) {
    case 'ToggleLeftRail':
      if (leftDrawer(m))
        send(
          M.SetDrawer({ drawer: m.drawer === 'threads' ? null : 'threads' })
        );
      else patch({ leftRailOpen: !m.leftRailOpen });
      break;
    case 'ToggleRightRail':
      if (rightDrawer(m))
        send(
          M.SetDrawer({ drawer: m.drawer === 'inspector' ? null : 'inspector' })
        );
      else
        patch({
          rightRailOpen: !m.rightRailOpen,
          ...(!wideDiff(m) ? { workbenchFilesOpen: !m.rightRailOpen } : {}),
        });
      break;
    case 'ResizeRail':
      if (msg.rail === 'left')
        patch({ leftRailWidth: Math.max(196, Math.min(300, msg.width)) });
      else patch({ rightRailWidth: Math.max(220, Math.min(360, msg.width)) });
      break;
    case 'ThreadClockTick':
      // Re-render relative activity without changing or persisting the sessions.
      break;
    case 'ToggleSettled':
      patch({ settledExpanded: !m.settledExpanded });
      break;
    case 'SetThreadFilterMode':
      // Picking a status is the whole errand, so the filter menu closes.
      patch({
        threadFilterMode: msg.mode,
        menu: m.menu === 'threads' ? null : m.menu,
      });
      break;
    case 'ResetThreadFilter':
      patch({ threadFilter: '', threadFilterMode: 'active' });
      break;
    case 'PinThread':
    case 'SettleThread':
    case 'ArchiveThread':
    case 'MarkThreadUnread':
    case 'SelectThread':
    case 'NewThreadInWorktree':
    case 'NewThread':
    case 'EditThread':
    case 'RenameThread':
    case 'DeleteThread':
    case 'CreateWorktreeThread':
    case 'WorktreeCreated':
    case 'TaskDeletionResult':
    case 'WorktreeChecked':
    case 'CleanupWorktree':
    case 'WorktreeRemoved':
      return updateThreads(t, msg);
    case 'SetDrawer':
      patch({ drawer: msg.drawer, menu: null, modal: null });
      break;
    case 'SetPaneWidth':
      if (
        (m.drawer === 'threads' && msg.width >= 960) ||
        (m.drawer === 'inspector' && msg.width >= 1120)
      )
        patch({ drawer: null });
      if (msg.width !== m.paneWidth) patch({ paneWidth: msg.width });
      break;
    case 'RequestConfirmation':
      patch({
        confirmation: msg.intent,
        menu: null,
        modal: null,
        drawer: null,
      });
      break;
    case 'CancelConfirmation':
      patch({ confirmation: null });
      break;
    case 'Confirm': {
      const intent = m.confirmation;
      if (!intent) break;
      patch({ confirmation: null });
      if (intent._tag === 'Write')
        return update(t, M.WriteStep({ target: intent.target }));
      if (intent._tag === 'Undo') {
        if (
          m.task?.id === intent.taskId &&
          m.task.generation === intent.generation
        )
          return update(t, M.UndoTrial());
        return;
      }
      return update(t, M.DiscardTrial());
    }
    case 'Initialized':
      patch({ ...msg.preferences });
      if (msg.rootPath) send(M.OpenProject({ rootPath: msg.rootPath }));
      else send(M.DiscoverAcp());
      break;
    case 'LoadDemoWorkspace':
      if (!isIdle(m) || session || hasPendingSessions(m))
        return warn('Finish the run or settle the change first.');
      if (!m.loading) {
        patch({
          loading: true,
          menu: null,
          modal: null,
          openingPath: 'shop-app',
          openError: '',
        });
        issue(cmd.LoadDemoWorkspace.make());
      }
      break;
    case 'DemoWorkspaceLoaded': {
      // Nothing real runs in the sample, so it can always be reset.
      if (
        !isDemoPath(rootPath) &&
        (!isIdle(m) || session || hasPendingSessions(m))
      )
        break;
      const prefs = msg.preferences ?? preferences(m);
      patch({
        ...initialModel(),
        paneWidth: m.paneWidth,
        ...prefs,
        ...msg.patch,
        // The URL and sample fixtures can choose a view, never user settings.
        legacyClipboardEnabled: prefs.legacyClipboardEnabled,
        taskMode: msg.patch.composerMode === 'qa' ? 'ask' : 'single',
        legacy: '',
        metaPrompts: [
          ...prefs.metaPrompts,
          ...starterRules.filter(
            rule => !prefs.metaPrompts.some(p => p.id === rule.id)
          ),
        ],
        savedTheme: msg.patch.theme === undefined ? null : prefs.theme,
        savedDark: msg.patch.dark === undefined ? null : prefs.dark,
        review: msg.patch.review ?? null,
        harness: msg.patch.harness ?? null,
        // The sample shows the recorded check command. Nothing runs here.
        verifyCmd: msg.patch.verifyCmd ?? '',
        autoVerify: true,
        terminalOpen: false,
        serial,
        log: m.log,
        workspaceVersion: serial,
        loadVersion: serial,
        contextVersion: serial,
        fileVersion: serial,
        loading: false,
      });
      break;
    }
    case 'OpenFolder':
      patch({ menu: null });
      issue(cmd.OpenFolder.make());
      break;
    case 'OpenProject': {
      if (m.loading) return warn('A repository is loading.');
      // An open result stays with the engine and comes back when its folder
      // is opened again. Only work in flight blocks the switch.
      if (!isIdle(m) || hasPendingSessions(m))
        return warn('Stop the active run before changing folders.');
      if (rootPath && !isDemoPath(rootPath))
        issue(
          cmd.SaveProject.make({
            rootPath: projectPath(m),
            data: projectData(m),
          })
        );
      patch({
        loading: true,
        openingPath: msg.rootPath,
        openError: '',
        menu: null,
        modal: null,
        loadVersion: serial,
      });
      issue(
        cmd.RefreshFiles.make({
          ...scan,
          rootPath: msg.rootPath,
          projectRoot: msg.rootPath,
          restore: true,
        })
      );
      break;
    }
    case 'FileChanged': {
      // The engine decides whether an edit made a result out of date: it
      // compares the folder with the fingerprint the result was checked on.
      // Our own Accept and Undo echo back here too and come back unchanged.
      if (rootPath === msg.rootPath) send(M.RecheckTrial());
      if (
        rootPath !== msg.rootPath ||
        m.loading ||
        m.reviewBusy ||
        m.contextBusy
      )
        return;
      send(M.RefreshFiles());
      break;
    }
    case 'ReloadThreadFiles':
      if (selected.length) {
        const files = new Set(m.files);
        select(
          selected.filter(path => files.has(path)),
          skeleton,
          true
        );
      }
      if (m.activeFilePath) {
        if (m.files.includes(m.activeFilePath)) {
          patch({ fileLoading: true, fileVersion: serial });
          issue(cmd.ReadFile.make({ path: m.activeFilePath, version: serial }));
        } else send(M.CloseFile());
      }
      break;
    case 'RefreshFiles':
      if (!rootPath) return send(M.OpenFolder());
      if (m.loading) break;
      patch({ loading: true, menu: null, loadVersion: serial });
      issue(
        cmd.RefreshFiles.make({
          ...scan,
          projectRoot: projectPath(m),
          restore: false,
        })
      );
      break;
    case 'LoadedWorkspace': {
      if (msg.version !== m.loadVersion) break;
      const files = listFiles(msg.tree);
      if (msg.project) {
        const switched = !!m.rootPath && m.rootPath !== msg.rootPath;
        const nextWorkspaceVersion = switched ? serial : m.workspaceVersion;
        patch({
          ...initialModel(),
          paneWidth: m.paneWidth,
          ...preferences(m),
          ...msg.project,
          threads: [],
          activeThreadId: null,
          leftRailWidth: m.leftRailWidth,
          rightRailWidth: m.rightRailWidth,
          leftRailOpen: m.leftRailOpen,
          workbenchFilesOpen: m.workbenchFilesOpen,
          legacyClipboardEnabled: m.legacyClipboardEnabled,
          taskMode: msg.project.composerMode === 'qa' ? 'ask' : 'single',
          terminalTab: m.terminalTab,
          appUpdate: m.appUpdate,
          shells: m.shells,
          serial,
          log: m.log,
          rootPath: msg.rootPath,
          workspaceVersion: nextWorkspaceVersion,
          loadVersion: serial,
          contextVersion: serial,
          fileVersion: serial,
          recentProjects: [
            msg.rootPath,
            ...m.recentProjects.filter(p => p !== msg.rootPath),
          ].slice(0, 20),
          expanded: (msg.tree.children ?? [])
            .filter(x => x.name === 'src')
            .map(x => x.path),
          // The task, steps and result of the folder that was open before
          // must not answer for this one.
          ...freshProject,
          trusted: m.trusted ?? [],
          trustNotice: m.trustNotice ?? '',
        });
        restoreThreads(t, msg.project, msg.worktrees ?? []);
        if (!t.model.activeThreadId) break;
        send(M.DiscoverAcp());
        // Recover interrupted sessions and bring back the open results of
        // every folder this project's tasks work in. A task whose worktree
        // was removed keeps its history and has no folder to open.
        for (const s of t.model.threads.filter(s => !s.archived).reverse())
          if (folderAvailable(t.model, s))
            issue(
              results.OpenTask.make({ owner: s.id, rootPath: s.worktreePath })
            );
        if (t.model.rootPath !== msg.rootPath) {
          patch({ loading: false, workspaceVersion: serial });
          send(M.RefreshFiles());
          issue(cmd.DetectCheck.make({ rootPath: t.model.rootPath }));
          break;
        }
        issue(cmd.DetectCheck.make({ rootPath: msg.rootPath }));
      }
      // Git's list says which folders exist. A folder that could not be read
      // is gone whatever the last list said, and whether or not Git answered.
      const trees = msg.missing
        ? (msg.worktrees ?? m.worktrees).filter(w => w.path !== msg.rootPath)
        : msg.worktrees;
      if (!msg.project && trees && !isDemoPath(rootPath)) {
        refreshWorktrees(t, trees);
        if (t.model.rootPath !== rootPath) break;
      }
      patch({
        files,
        fileTree: msg.tree,
        gitStatus: msg.gitStatus ?? null,
        loading: false,
      });
      send(M.ReloadThreadFiles());
      break;
    }
    case 'CheckDetected':
      if (msg.rootPath === rootPath) patch({ detected: msg.check });
      break;
    case 'ReadFile': {
      const path = msg.path;
      const parts = path.split(/[\\/]/);
      const sep = path.includes('\\') ? '\\' : '/';
      patch({
        view: 'workspace',
        activeFilePath: path,
        drawer: null,
        fileError: '',
        content: '',
        media: null,
        fileLoading: true,
        fileVersion: serial,
        expanded: unique([
          ...m.expanded,
          ...parts.map((_, i) => parts.slice(0, i).join(sep)),
        ]),
      });
      issue(cmd.ReadFile.make({ path, version: serial }));
      break;
    }
    case 'FileLoaded':
      if (msg.version === m.fileVersion)
        patch({
          content: msg.content,
          media: msg.media,
          fileLoading: false,
          fileError: '',
        });
      break;
    case 'EditorChanged':
      patch({ content: msg.content });
      break;
    case 'CloseFile':
      patch({
        activeFilePath: null,
        content: '',
        media: null,
        fileLoading: false,
        fileVersion: serial,
      });
      break;
    case 'SortContext':
      patch({ tokenSort: !m.tokenSort });
      break;
    case 'ToggleFolder':
      patch({ expanded: toggle(m.expanded, msg.path) });
      break;
    case 'ToggleFolderFiles': {
      const paths = m.files.filter(
        p => p.startsWith(msg.path + '/') || p.startsWith(msg.path + '\\')
      );
      const set = new Set(paths);
      select(
        paths.every(p => selected.includes(p))
          ? selected.filter(p => !set.has(p))
          : [...selected, ...paths]
      );
      break;
    }
    case 'ToggleFile':
      select(toggle(selected, msg.path));
      break;
    case 'ToggleSelectedOnly':
      patch({ selectedOnly: !m.selectedOnly, filter: '' });
      break;
    case 'ToggleSkeleton':
      select([...selected, msg.path], toggle(skeleton, msg.path));
      break;
    case 'ClearSelection':
      select([]);
      break;
    case 'AddContext': {
      const allowed = new Set(m.files),
        added = new Set(msg.paths);
      const paths = [...selected, ...msg.paths].filter(p => allowed.has(p));
      select(
        paths,
        msg.skeleton
          ? [...skeleton, ...msg.paths]
          : skeleton.filter(p => !added.has(p))
      );
      if (msg.paths.length) patch({ modal: null });
      break;
    }
    case 'ContextLoaded': {
      if (msg.version !== m.contextVersion) break;
      const skipped = new Set(msg.skipped);
      patch({ context: msg.files, contextPending: false });
      if (skipped.size) {
        patch({
          selectedFilePaths: selected.filter(p => !skipped.has(p)),
          skeletonFilePaths: skeleton.filter(p => !skipped.has(p)),
          selectedOnly: m.selectedOnly && msg.files.length > 0,
        });
        warn(
          `Skipped ${skipped.size} binary or unreadable file${skipped.size === 1 ? '' : 's'} · ${contextCounts()} in context`
        );
      }
      break;
    }
    case 'SummonDeps':
    case 'AutoCastContext': {
      patch({ drawer: null });
      if (!rootPath) return send(M.OpenFolder());
      if (m.contextPending || m.contextBusy)
        return warn('Context is still loading.');
      if (msg._tag === 'SummonDeps') {
        const paths = selected.length
          ? selected
          : m.activeFilePath
            ? [m.activeFilePath]
            : [];
        if (!paths.length)
          return warn('Select a file to find its dependencies.');
        issue(cmd.SummonDeps.make({ ...scan, paths }));
      } else {
        if (!m.instructions.trim()) {
          patch({ view: 'workspace', panel: 'compose' });
          return warn('Write a goal to find relevant files.');
        }
        issue(cmd.AutoCastContext.make({ ...scan, prompt: m.instructions }));
      }
      patch({ contextVersion: serial, contextBusy: true });
      break;
    }
    case 'AutoCastResult': {
      if (msg.version !== m.contextVersion) break;
      const full = new Set([
        ...selected.filter(p => !skeleton.includes(p)),
        ...msg.full,
      ]);
      select(
        [...selected, ...msg.full, ...msg.skeleton],
        [...skeleton, ...msg.skeleton].filter(p => !full.has(p))
      );
      patch({
        view: 'workspace',
        panel: 'compose',
        selectedOnly: t.model.selectedFilePaths.length > 0,
        filter: '',
      });
      if (msg.full.length + msg.skeleton.length === 0)
        return warn('No source matches. Try a filename or symbol.');
      const added = t.model.selectedFilePaths.length - selected.length;
      notice(
        `${contextCounts()} in context (+${added} added)` +
          (msg.terms.length ? ' · ' + msg.terms.slice(0, 4).join(', ') : '')
      );
      sound('summon');
      break;
    }
    case 'FoundDeps':
      if (msg.version === m.contextVersion) {
        patch({ deps: msg.files, contextBusy: false, modal: 'deps' });
        sound('summon');
      }
      break;
    case 'Optimize': {
      const targets = selected.filter(p => msg.paths.includes(relative(m, p)));
      if (msg.kind === 'optimize-order') patch({ uShapedOrdering: true });
      else if (msg.kind === 'remove-lockfiles')
        select(selected.filter(p => !targets.includes(p)));
      else select(selected, [...skeleton, ...targets]);
      break;
    }
    case 'SetView':
      if (msg.view === 'review' && !session) break;
      patch({
        view: msg.view,
        ...(session && msg.view === 'workspace'
          ? { review: scopeOf(session, false) }
          : {}),
        menu: null,
        modal: null,
        drawer: null,
        ...(msg.view === 'workspace' ? { panel: 'compose' as const } : {}),
      });
      break;
    case 'OpenModal':
      if (msg.modal === 'worktree')
        patch({
          branchName: '',
          baseRef: '',
          worktreeError: '',
          forceRequired: false,
          threadTarget: null,
        });
      patch({
        modal: msg.modal,
        drawer: null,
        menu: null,
        paletteIndex: 0,
        paletteQuery: '',
        diskMatches: [],
      });
      if (msg.modal === 'settings')
        patch({
          ignoreDraft: m.customIgnorePatterns,
          systemDraft: m.customSystemPrompt,
        });
      if (msg.modal === 'acp' && !m.agents.length) send(M.DiscoverAcp());
      break;
    case 'CloseModal':
      patch({
        modal: null,
        menu: null,
        forceRequired: false,
        worktreeError: '',
        threadTarget: null,
      });
      break;
    case 'Menu':
      patch({ menu: msg.menu });
      break;
    case 'Panel':
      patch({
        panel: msg.panel,
        menu: null,
        view: 'workspace',
      });
      break;
    case 'TogglePalette':
      send(
        m.modal === 'palette'
          ? M.CloseModal()
          : M.OpenModal({ modal: 'palette' })
      );
      break;
    case 'FindFile':
      send(M.OpenModal({ modal: 'palette' }));
      patch({ paletteQuery: '/' });
      break;
    case 'MovePalette': {
      const n = paletteItems(m).length;
      patch({ paletteIndex: n ? (m.paletteIndex + msg.delta + n) % n : 0 });
      break;
    }
    case 'SelectPalette': {
      const n = paletteItems(m).length;
      if (msg.index >= 0 && msg.index < n && msg.index !== m.paletteIndex)
        patch({ paletteIndex: msg.index });
      break;
    }
    case 'ChoosePalette': {
      const item = paletteItems(m)[msg.index];
      if (
        m.modal === 'palette' &&
        item &&
        msg.expected === paletteChoice(m, msg.index, item).expected
      ) {
        patch({ modal: null });
        send(item.action);
      }
      break;
    }
    case 'FilesFound':
      if (
        m.modal === 'palette' &&
        msg.rootPath === rootPath &&
        msg.query === m.paletteQuery
      )
        patch({ diskMatches: msg.results });
      break;
    case 'SetTimeoutSecs': {
      if (!isIdle(m) || isDemoPath(rootPath)) break;
      const value = Number(msg.value);
      if (validTimeout(value)) {
        patch({ [msg.field]: value, timeoutDraft: null });
      } else if (msg.editing) {
        // Allow a temporarily empty number field while the user replaces it.
        patch({ timeoutDraft: { field: msg.field, value: msg.value } });
      } else {
        patch({ timeoutDraft: null });
        notice(
          'Use a whole number from 1 to 86,400 seconds. The previous timeout was kept.',
          'warning'
        );
      }
      break;
    }
    case 'SetField':
      if (msg.field === 'legacy' && !m.legacyClipboardEnabled) break;
      if (msg.field === 'instructions') {
        if (m.viewing) return;
        const title = (value: string) =>
          value.trim().split('\n')[0].slice(0, 64) || 'New task';
        const active = m.threads.find(s => s.id === m.activeThreadId);
        if (
          active &&
          active.rounds.length === 1 &&
          (active.title === 'New task' ||
            active.title === title(m.instructions))
        ) {
          patch({
            threads: m.threads.map(s =>
              s === active ? { ...s, title: title(msg.value) } : s
            ),
          });
        }
      }
      patch({
        [msg.field]: msg.value,
        ...(msg.field === 'paletteQuery'
          ? { paletteIndex: 0, diskMatches: [] }
          : {}),
      });
      if (
        msg.field === 'paletteQuery' &&
        m.modal === 'palette' &&
        rootPath &&
        !isDemoPath(rootPath) &&
        msg.value.startsWith('/') &&
        msg.value.slice(1).trim().length >= 2
      )
        issue(
          cmd.SearchFiles.make({
            rootPath,
            query: msg.value,
            settings: ignore(m),
          })
        );
      break;
    case 'SetTheme':
      patch({ theme: msg.theme, savedTheme: null });
      break;
    case 'ToggleDark':
      patch({ dark: !m.dark, savedDark: null });
      break;
    case 'ToggleSfx':
      patch({ sfxEnabled: !m.sfxEnabled });
      sound('summon');
      break;
    case 'ToggleQuips':
      patch({ arcaneQuipsEnabled: !m.arcaneQuipsEnabled });
      break;
    case 'ToggleUOrder':
      patch({ uShapedOrdering: !m.uShapedOrdering });
      break;
    case 'ToggleGitignore':
      patch({ respectGitignore: !m.respectGitignore });
      if (rootPath) send(M.RefreshFiles());
      break;
    case 'ToggleLegacyClipboard':
      if (m.modal !== 'settings') break;
      if (m.legacyClipboardEnabled) {
        leaveLegacy();
        patch({
          threads: m.threads.map(s => ({
            ...s,
            legacy: '',
            ...(s.taskMode === 'clipboard'
              ? { taskMode: 'single' as const, composerMode: 'edit' as const }
              : {}),
          })),
        });
      }
      patch({ legacyClipboardEnabled: !m.legacyClipboardEnabled });
      break;
    case 'SaveSettings':
      if (!m.legacyClipboardEnabled && (m.taskMode === 'clipboard' || m.legacy))
        leaveLegacy();
      patch({
        customIgnorePatterns: m.ignoreDraft,
        customSystemPrompt: m.systemDraft,
        modal: null,
      });
      if (rootPath && m.ignoreDraft !== m.customIgnorePatterns)
        send(M.RefreshFiles());
      notice('Settings saved');
      break;
    case 'SetBudget':
      patch({ contextBudgetLimit: msg.value });
      break;
    case 'SetFormat':
      patch({ editFormat: msg.format });
      break;
    case 'ToggleLetterShortcuts':
      patch({ letterShortcutsEnabled: !m.letterShortcutsEnabled });
      break;
    case 'SetTaskMode':
      if (msg.mode === 'clipboard' && !m.legacyClipboardEnabled) break;
      patch({
        composerMode:
          msg.mode === 'ask'
            ? 'qa'
            : msg.mode === 'clipboard'
              ? m.composerMode
              : 'edit',
        taskMode: msg.mode,
      });
      break;
    case 'SetMode':
      patch(modePatch(msg.mode));
      break;
    case 'ApplySpell': {
      const spell = getSpellById(msg.id);
      if (spell) {
        patch({
          view: 'workspace',
          panel: 'compose',
          menu: null,
          instructions: spell.instructions,
          ...modePatch(spell.mode),
          editFormat: spell.recommendedFormat,
        });
        sound('summon');
        notice(spell.title + ' ready');
      }
      break;
    }
    case 'RestoreHistory': {
      const entry = m.promptHistory.find(h => h.id === msg.id);
      if (entry)
        patch({
          view: 'workspace',
          ...modePatch(entry.mode ?? m.composerMode),
          editFormat: entry.format ?? m.editFormat,
          instructions: entry.instructions,
          panel: 'compose',
        });
      break;
    }
    case 'ClearHistory':
      patch({ promptHistory: [] });
      break;
    case 'ToggleMeta':
      patch({ enabledMetaPromptIds: toggle(m.enabledMetaPromptIds, msg.id) });
      break;
    case 'EditMeta': {
      const { id, field, value } = msg;
      patch({
        metaPrompts: m.metaPrompts.map(p => {
          if (p.id !== id) return p;
          if (
            field === 'mode' &&
            (value === 'universal' || value === 'edit' || value === 'qa')
          )
            return { ...p, mode: value };
          if (field === 'name' || field === 'content')
            return { ...p, [field]: value };
          if (field === 'command' && p.terminalCommandConfig)
            return { ...p, terminalCommandConfig: { command: value } };
          const tree = p.fileTreeConfig,
            git = p.gitDiffConfig;
          if (tree) {
            if (field === 'scope' && (value === 'selected' || value === 'all'))
              return { ...p, fileTreeConfig: { ...tree, scope: value } };
            if (field === 'ignorePatterns')
              return {
                ...p,
                fileTreeConfig: { ...tree, ignorePatterns: value },
              };
            if (field === 'maxFilesPerDirectory')
              return {
                ...p,
                fileTreeConfig: {
                  ...tree,
                  maxFilesPerDirectory:
                    Number.isSafeInteger(+value) && +value > 0 ? +value : null,
                },
              };
          }
          if (git) {
            if (
              field === 'gitType' &&
              (value === 'staged' || value === 'unstaged' || value === 'commit')
            )
              return {
                ...p,
                name:
                  value === 'commit'
                    ? 'Commit diff'
                    : value === 'staged'
                      ? 'Staged changes'
                      : 'Unstaged changes',
                gitDiffConfig: { ...git, type: value, hash: null },
              };
            if (field === 'hash')
              return { ...p, gitDiffConfig: { ...git, hash: value } };
          }
          return p;
        }),
      });
      break;
    }
    case 'RemoveMeta':
      patch({
        metaPrompts: m.metaPrompts.filter(p => p.id !== msg.id),
        enabledMetaPromptIds: m.enabledMetaPromptIds.filter(
          id => id !== msg.id
        ),
      });
      break;
    case 'AddMeta': {
      let id = 'meta-' + serial;
      while (m.metaPrompts.some(x => x.id === id)) id += '-new';
      const base = {
        id,
        mode: 'universal' as const,
        promptType: 'magic' as const,
      };
      const def: MetaPromptDefinition =
        msg.kind === 'tree'
          ? {
              ...base,
              name: 'Repository tree',
              content: '{FILE_TREE_CONTENT}',
              magicType: 'file-tree',
              fileTreeConfig: {
                scope: 'all',
                maxFilesPerDirectory: 35,
                ignorePatterns: '',
              },
            }
          : msg.kind === 'git'
            ? {
                ...base,
                name: 'Unstaged changes',
                content: '{GIT_DIFF_CONTENT}',
                magicType: 'git-diff',
                gitDiffConfig: { type: 'unstaged', hash: null },
              }
            : msg.kind === 'terminal'
              ? {
                  ...base,
                  name: 'Command output',
                  content: '{TERMINAL_COMMAND_OUTPUT}',
                  magicType: 'terminal-command',
                  terminalCommandConfig: {
                    command: (m.verifyCmd ?? '').trim() || 'git status --short',
                  },
                }
              : {
                  ...base,
                  name: m.metaName.trim(),
                  content: m.metaContent,
                  promptType: 'meta',
                };
      if (!def.name || !def.content.trim())
        return warn('Enter a name and instructions.');
      patch({
        metaPrompts: [...m.metaPrompts, def],
        enabledMetaPromptIds: [...m.enabledMetaPromptIds, id],
        metaName: '',
        metaContent: '',
        modal: 'meta',
      });
      break;
    }
    case 'ToggleTerminal':
      patch({ terminalOpen: !m.terminalOpen, menu: null });
      break;
    case 'SetTerminalTab':
      patch({ terminalTab: msg.tab, terminalOpen: true });
      break;
    case 'SetTerminalHeight':
      patch({
        terminalHeight: Math.max(140, Math.min(900, Math.round(msg.height))),
      });
      break;
    case 'ShellChanged':
      patch({
        shells: m.shells.some(x => x.id === msg.shell.id)
          ? m.shells.map(x => (x.id === msg.shell.id ? msg.shell : x))
          : [...m.shells, msg.shell],
      });
      break;
    case 'ShellClosed':
      patch({ shells: m.shells.filter(x => x.id !== msg.id) });
      break;
    case 'TerminalAction': {
      if (isDemoPath(rootPath)) break;
      if (m.terminalTab === 'check' && msg.action !== 'evict') {
        // The check belongs to the trial, so stopping it stops the run.
        if (msg.action === 'stop' && m.runs[0])
          send(M.CancelAcpRun({ id: m.runs[0].id }));
        break;
      }
      const target =
        msg.action === 'evict'
          ? (m.shells.find(x => x.cwd !== rootPath && x.state === 'exited') ??
            m.shells.find(x => x.cwd !== rootPath))
          : m.shells.find(x => x.cwd === rootPath);
      if (target)
        issue(
          cmd.TerminalAction.make({ action: msg.action, target: target.id })
        );
      break;
    }
    case 'CopyText':
      if (!m.legacyClipboardEnabled) break;
      issue(cmd.CopyText.make({ text: msg.text }));
      break;
    case 'CopyAnswer': {
      const text = m.review?.answer || m.single.rawMarkdown;
      if (text.trim()) issue(cmd.CopyText.make({ text }));
      break;
    }
    case 'CheckForUpdates':
    case 'InstallUpdate':
      if (m.modal !== 'settings' || updateDisabledReason(m)) break;
      if (msg._tag === 'CheckForUpdates') {
        patch({ appUpdate: { _tag: 'Checking' } });
        issue(cmd.CheckForUpdates.make());
      } else if (m.appUpdate._tag === 'Available') {
        if (!isIdle(m) || hasPendingSessions(m) || m.worktreeBusy)
          return warn('Wait for active work to finish before restarting.');
        patch({ appUpdate: { _tag: 'Installing' } });
        issue(cmd.InstallUpdate.make());
      }
      break;
    case 'UpdateChecked':
      if (m.appUpdate._tag === 'Checking')
        patch({
          appUpdate: {
            _tag: msg.available ? 'Available' : 'Current',
            version: msg.version,
          },
        });
      break;
    case 'CheckCli':
    case 'InstallCli':
      issue(cmd.Cli.make({ install: msg._tag === 'InstallCli' }));
      break;
    case 'CliResult':
      patch({ cliStatus: msg.status });
      break;
    case 'CloseWindow':
      if (!rootPath || m.loading || !isIdle(m) || hasPendingSessions(m))
        return warn('Wait for the run to finish before closing.');
      patch({ menu: null });
      issue(
        cmd.CloseWindow.make({ rootPath: projectPath(m), data: projectData(m) })
      );
      break;
    case 'NewWindow':
      issue(cmd.NewWindow.make());
      break;
    case 'Notice':
      notice(msg.title);
      break;
    case 'Failed': {
      const { scope, version } = msg;
      if (scope === 'update') {
        if (
          m.appUpdate._tag === 'Checking' ||
          m.appUpdate._tag === 'Installing'
        )
          patch({
            appUpdate: {
              _tag: 'Failed',
              message:
                m.appUpdate._tag === 'Installing'
                  ? 'Could not install the update. Check for updates again.'
                  : 'Could not check for updates. Try again later.',
            },
          });
        break;
      }
      // The read a refused deletion asked for will not arrive.
      if (scope === 'trial') patch({ revealAside: null });
      if (
        msg.backgroundRead &&
        (m.reviewBusy || m.viewing || results.superseded(m, msg.backgroundRead))
      )
        break;
      if (
        version !== undefined &&
        version !==
          (scope === 'context'
            ? m.contextVersion
            : scope === 'file'
              ? m.fileVersion
              : m.loadVersion)
      )
        break;
      if (
        scope === 'delete-task' ||
        scope === 'create-worktree' ||
        scope === 'remove-worktree'
      )
        patch({
          worktreeBusy: false,
          worktreeError: msg.error,
          forceRequired: false,
        });
      if (scope === 'workspace' || scope === 'demo') patch({ loading: false });
      if (scope === 'file') patch({ fileLoading: false, fileError: msg.error });
      if (['workspace', 'demo', 'open', 'init'].includes(scope))
        patch({ openError: msg.error });
      if (scope === 'amend') return warn(msg.error);
      if (scope === 'review')
        patch({ reviewBusy: false, reviewError: msg.error });
      if (scope === 'trial')
        // An engine call for the open result failed. The card says why.
        patch({
          reviewBusy: false,
          recheck: 'idle',
          ...(m.review
            ? { review: { ...m.review, error: msg.error } }
            : { reviewError: msg.error }),
        });
      if (scope === 'trust') patch({ preparing: null });
      if (scope === 'context')
        patch({ contextBusy: false, contextPending: false });
      if (scope === 'prompt') patch({ preparing: null });
      if (scope === 'discover') patch({ discovering: false });
      if (scope === 'init') send(M.DiscoverAcp());
      notice(msg.error, 'error');
      break;
    }
    default:
      if (!results.updateResult(t, msg)) updateTurn(t, msg);
  }
}
