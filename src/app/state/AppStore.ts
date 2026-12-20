import { isDemoPath } from '#lib/demo_sentinel';
import { Schema as S } from 'effect';
import { Command } from 'effect/ui';
import {
  eventOwner,
  hasPendingSessions,
  hydrate,
  leftDrawer,
  projectPath,
  restoreThreads,
  rightDrawer,
  siblingWorktreeContention,
  syncThread,
  updateThreads,
  wideDiff,
} from './threads';
import { getSpellById } from '#lib/spellbook';
import type { MetaPromptDefinition } from '../../types';
import {
  M,
  Confirmation,
  Preferences,
  Project,
  type AppMessage,
  type AppModel,
  type Sound,
  type ToastItem,
} from '../types';
import { paletteChoice, paletteItems } from '../components/CommandPalette';
import {
  ignore,
  isIdle,
  reviewCounts,
  checkBusy,
  getOperationTargetPath,
  initialModel,
  starterRules,
  idle,
  listFiles,
  relative,
  telemetry,
  toggle,
  unique,
  appliedIds,
  checkVerdict,
  foreignChange,
  outdated,
  statusToken,
} from './domain';
import * as cmd from './commands';
import * as review from './review';
import { compactVerifyOutput, updateTurn } from './turns';

const checkRunId = (serial: number) =>
  'check-' + crypto.randomUUID() + '-' + serial;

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
      : m.threads.filter(
          s => s.projectRoot === projectPath(m) && !isDemoPath(s.projectRoot)
        ),
    activeThreadId: isDemoPath(m.rootPath) ? null : m.activeThreadId,
  });
const prefKeys = Object.keys(Preferences.fields) as (keyof Preferences)[];
const projectKeys = Object.keys(Project.fields) as (keyof Project)[];
export const projectChanged = (a: AppModel, b: AppModel) =>
  projectKeys.some(k => a[k] !== b[k]);
const noVerdict = (
  o: { cancelled: boolean; timedOut: boolean } | null,
  error: string | null
) =>
  o?.cancelled
    ? 'Check stopped. No result.'
    : o?.timedOut
      ? 'Check timed out. No result.'
      : error || 'The check did not finish. No result.';
/** A verdict that still vouches for the files, so their content is worth checking. */
const vouches = (r: AppModel['review']) =>
  !!r &&
  ((!!r.harnessVerification?.checked && !r.harnessVerification.stale) ||
    (!!r.check && !r.check.invalidated));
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
      toasts.push({ title, type });
    },
  };
  const owner = eventOwner(model, message);
  if (owner && owner !== model.activeThreadId) {
    const s = model.threads.find(s => s.id === owner);
    if (s) {
      const foreground = model;
      model = {
        ...foreground,
        ...hydrate(foreground, s),
        activeThreadId: owner,
        loading: false,
        worktreeBusy: false,
      };
      t.send(message);
      syncThread(t, previous, message);
      model = { ...foreground, threads: model.threads };
      return {
        model,
        toasts,
        jobs: jobs.map(job =>
          Command.map(job, result =>
            '_tag' in result &&
            (result._tag === 'ReviewReady' ||
              (result._tag === 'Failed' && result.scope === 'review'))
              ? { ...result, owner }
              : result
          )
        ),
      };
    }
  } else t.send(message);
  syncThread(t, previous, message);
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
function update(t: Transition, msg: AppMessage, confirmed = false): void {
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
      (msg._tag === 'SetField' && msg.field === 'instructions'))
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
      const accept = (action: AppMessage) => update(t, action, true);
      switch (intent._tag) {
        case 'ReplaceInstructions':
          return accept(
            M.CastTarot({
              path: intent.path,
              mode: intent.mode,
              instructions: intent.instructions,
            })
          );
        case 'Discard':
          return accept(M.FinishReview());
      }
      break;
    }
    case 'Initialized':
      patch({ ...msg.preferences });
      if (msg.rootPath) send(M.OpenProject({ rootPath: msg.rootPath }));
      else send(M.DiscoverAcp());
      break;
    case 'LoadDemoWorkspace':
      if (!isIdle(m) || session || m.checkRun || hasPendingSessions(m))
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
        (!isIdle(m) || session || m.checkRun || hasPendingSessions(m))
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
        pendingVerification: null,
        harness: msg.patch.harness ?? null,
        // The sample shows the recorded check command. Nothing runs here.
        verifyCmd: msg.patch.verifyCmd ?? '',
        autoVerify: true,
        terminalOpen: false,
        serial,
        log: m.log,
        workspaceVersion: serial,
        graphVersion: serial,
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
      if (
        m.reviewBusy ||
        session ||
        m.threads.some(s => s.review || s.reviewBusy)
      )
        return warn('Accept or discard the change before changing folders.');
      if (!isIdle(m) || m.checkRun || hasPendingSessions(m))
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
        graphVersion: serial,
      });
      issue(
        cmd.RefreshFiles.make({
          ...scan,
          rootPath: msg.rootPath,
          restore: true,
        })
      );
      break;
    }
    case 'FileChanged': {
      // Our own writes echo back through the watcher, so the paths decide. A
      // path the change does not write is an outside edit and ends the
      // verdict at once, even while we are writing. A path we do write is
      // ours only if the file holds what its status says, which the folder
      // check reads from disk once no write is in flight.
      const touch = (r: AppModel['review']): AppModel['review'] => {
        if (!r) return r;
        const check =
          r.check && !r.check.invalidated
            ? { ...r.check, invalidated: true }
            : r.check;
        const verdict = r.harnessVerification;
        const stale =
          !!verdict?.checked && !verdict.stale && foreignChange(r, msg.paths);
        if (check === r.check && !stale) return r;
        return {
          ...r,
          ...(check ? { check } : {}),
          ...(stale && verdict
            ? { harnessVerification: { ...verdict, stale: true } }
            : {}),
        };
      };
      const recheck = (r: AppModel['review'], busy: boolean) =>
        !!r && !busy && vouches(touch(r)) && !foreignChange(r, msg.paths);
      if (rootPath === msg.rootPath && session) {
        const next = touch(session);
        if (next !== session) patch({ review: next });
        // A trial that saw an outside edit cannot end with a current verdict.
        const run = m.checkRun;
        if (
          run?.kind === 'trial' &&
          run.rootPath === msg.rootPath &&
          !run.spoiled &&
          foreignChange(session, msg.paths)
        )
          patch({ checkRun: { ...run, spoiled: true } });
        if (recheck(session, m.reviewBusy))
          issue(review.VerifyFolder.make({ rootPath: msg.rootPath, session }));
      }
      if (
        m.threads.some(
          s => s.worktreePath === msg.rootPath && touch(s.review) !== s.review
        )
      )
        patch({
          threads: m.threads.map(s =>
            s.worktreePath === msg.rootPath
              ? { ...s, review: touch(s.review) }
              : s
          ),
        });
      for (const s of m.threads)
        if (
          s.id !== m.activeThreadId &&
          s.worktreePath === msg.rootPath &&
          s.review &&
          recheck(s.review, s.reviewBusy)
        )
          issue(
            review.VerifyFolder.make({
              rootPath: msg.rootPath,
              session: s.review,
            })
          );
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
    case 'FolderVerified': {
      // A result for statuses that have moved on, or one that raced a write,
      // is dropped: the write that follows asks again.
      const settle = (r: AppModel['review'], busy: boolean) =>
        r &&
        r.backupId === msg.backupId &&
        !busy &&
        msg.drift.length &&
        statusToken(r) === msg.token
          ? outdated(r, true)
          : r;
      if (session && settle(session, m.reviewBusy) !== session)
        patch({ review: settle(session, m.reviewBusy) });
      if (m.threads.some(s => settle(s.review, s.reviewBusy) !== s.review))
        patch({
          threads: m.threads.map(s => ({
            ...s,
            review: settle(s.review, s.reviewBusy),
          })),
        });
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
      patch({ loading: true, menu: null, graphVersion: serial });
      issue(cmd.RefreshFiles.make({ ...scan, restore: false }));
      break;
    case 'LoadedWorkspace': {
      if (msg.version !== m.graphVersion) break;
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
          shells: m.shells,
          serial,
          log: m.log,
          rootPath: msg.rootPath,
          workspaceVersion: nextWorkspaceVersion,
          graphVersion: serial,
          contextVersion: serial,
          fileVersion: serial,
          recentProjects: [
            msg.rootPath,
            ...m.recentProjects.filter(p => p !== msg.rootPath),
          ].slice(0, 20),
          expanded: (msg.tree.children ?? [])
            .filter(x => x.name === 'src')
            .map(x => x.path),
          verifyCmd: '',
          autoVerify: true,
          harness: null,
          pendingVerification: null,
        });
        restoreThreads(t, msg.project, msg.worktrees ?? []);
        send(M.DiscoverAcp());
        if (t.model.rootPath !== msg.rootPath) {
          patch({ loading: false, workspaceVersion: serial });
          send(M.RefreshFiles());
          issue(
            cmd.DetectVerify.make({
              rootPath: t.model.rootPath,
              version: serial,
            })
          );
          break;
        }
        issue(
          cmd.DetectVerify.make({
            rootPath: msg.rootPath,
            version: nextWorkspaceVersion,
          })
        );
      }
      if (!msg.project && msg.worktrees?.length && !isDemoPath(rootPath)) {
        const trees = msg.worktrees;
        patch({
          worktrees: trees,
          threads: t.model.threads.map(s => {
            const w = trees.find(w => w.path === s.worktreePath);
            return w && w.branch && w.branch !== s.branch
              ? { ...s, branch: w.branch }
              : s;
          }),
        });
      }
      patch({
        files,
        fileTree: msg.tree,
        gitStatus: msg.gitStatus ?? null,
        loading: false,
      });
      send(M.ReloadThreadFiles());
      send(M.LoadConstellation());
      break;
    }
    case 'VerifyDetected':
      // Never overwrite a command the user typed while detection ran.
      if (
        msg.version === m.workspaceVersion &&
        msg.rootPath === rootPath &&
        !(m.verifyCmd ?? '').trim() &&
        msg.command
      )
        patch({ verifyCmd: msg.command });
      break;
    case 'LoadConstellation':
      if (rootPath && !m.loading) {
        patch({ graphVersion: serial, graphError: '', graphLoading: true });
        issue(
          cmd.LoadConstellation.make(scan),
          cmd.LoadArchaeology.make({ rootPath, version: serial }),
          cmd.LoadEvoKit.make({ rootPath, version: serial })
        );
      }
      break;
    case 'LoadedConstellation':
      if (msg.version === m.graphVersion)
        patch({
          constellation: msg.graph,
          graphError: '',
          graphLoading: false,
        });
      break;
    case 'LoadedArchaeology':
      if (msg.version === m.graphVersion) patch({ archaeology: msg.data });
      break;
    case 'LoadedEvoKit':
      if (msg.version === m.graphVersion) patch({ evo: msg.evo });
      break;
    case 'ReadEvo':
      if (m.evo?.records.some(r => r.relativePath === msg.path)) {
        patch({
          evoPath: msg.path,
          evoText: '',
          evoLoading: true,
          evoVersion: serial,
        });
        issue(cmd.ReadEvo.make({ rootPath, path: msg.path, version: serial }));
      }
      break;
    case 'ReadEvoResult':
      if (
        msg.path === m.evoPath &&
        (msg.version === undefined || msg.version === m.evoVersion)
      )
        patch({ evoText: msg.text, evoLoading: false });
      break;
    case 'SetLens':
      patch({ lens: msg.lens });
      break;
    case 'SelectStar':
      patch({ starPath: msg.path });
      break;
    case 'ShuffleTarot':
      patch({ tarotSeed: m.tarotSeed + 1 });
      sound('summon');
      break;
    case 'CastTarot':
      patch({
        instructions: msg.instructions,
        ...modePatch(msg.mode),
        view: 'workspace',
        panel: 'compose',
      });
      send(M.AddContext({ paths: [msg.path], skeleton: false }));
      if (m.files.includes(msg.path)) send(M.ReadFile({ path: msg.path }));
      notice('File added to your task');
      sound('summon');
      break;
    case 'ExportTarotPoster':
      issue(cmd.ExportTarotPoster.make({ input: msg.input }));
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
    case 'SetField':
      if (msg.field === 'legacy' && !m.legacyClipboardEnabled) break;
      if (msg.field === 'instructions') {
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
    case 'ShellEnter': {
      // Conservative: a command typed in this folder may change the files a
      // completed check vouched for. One more check run settles it.
      const spoil = (r: AppModel['review']) =>
        r?.check && r.check.state !== 'running' && !r.check.invalidated
          ? { ...r, check: { ...r.check, invalidated: true } }
          : r;
      if (rootPath === msg.cwd && session && spoil(session) !== session)
        patch({ review: spoil(session) });
      if (
        m.threads.some(
          s => s.worktreePath === msg.cwd && spoil(s.review) !== s.review
        )
      )
        patch({
          threads: m.threads.map(s =>
            s.worktreePath === msg.cwd ? { ...s, review: spoil(s.review) } : s
          ),
        });
      break;
    }
    case 'TerminalAction': {
      if (isDemoPath(rootPath)) break;
      if (m.terminalTab === 'check' && msg.action !== 'evict') {
        if (msg.action === 'stop') send(M.StopCheck());
        else if (msg.action === 'clear')
          issue(cmd.TerminalAction.make({ action: 'clear', target: 'check' }));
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
    case 'StopCheck':
      if (m.checkRun) issue(cmd.StopCheck.make({ runId: m.checkRun.runId }));
      break;
    case 'RunReviewCheck': {
      if (!session) break;
      if (isDemoPath(rootPath))
        return warn('Checks run in the desktop app. Nothing ran here.');
      if (m.checkRun || m.reviewBusy)
        return warn('Wait for the current operation to finish.');
      if (
        m.runs.length ||
        m.threads.some(
          s => s.worktreePath === rootPath && s.runs.some(r => !!r.harness)
        )
      )
        return warn('A task is editing this folder.');
      const command = (m.verifyCmd ?? '').trim();
      if (!command) {
        // No check command: the docked shell lets the user run their own.
        patch({ terminalOpen: true, terminalTab: 'shell' });
        return warn(
          'No check command is set. Set one under Change…, or run your own in the terminal.'
        );
      }
      const runId = checkRunId(serial);
      patch({
        checkRun: {
          runId,
          rootPath,
          command,
          kind: 'review',
          owner: m.activeThreadId ?? '',
        },
        terminalTab: 'check',
        review: {
          ...session,
          check: {
            command,
            runId,
            state: 'running',
            exitCode: null,
            elapsedMs: 0,
            appliedIds: appliedIds(session),
          },
        },
      });
      issue(cmd.RunCheck.make({ runId, rootPath, command }));
      break;
    }
    case 'CheckAgain': {
      if (!session) break;
      if (isDemoPath(rootPath))
        return warn('Checks run in the desktop app. Nothing ran here.');
      // Written files are checked where they are. A staged change is tried
      // in the folder for the check, then put back.
      if (reviewCounts(session).applied) return send(M.RunReviewCheck());
      if (m.checkRun || m.reviewBusy)
        return warn('Wait for the current operation to finish.');
      const command = (
        (m.verifyCmd ?? '').trim() ||
        session.harnessVerification?.verifyCmd ||
        ''
      ).trim();
      if (!command) {
        patch({ menu: 'change', view: 'workspace' });
        return warn('No check command is set. Set one under Change….');
      }
      const runId = checkRunId(serial);
      patch({
        checkRun: {
          runId,
          rootPath,
          command,
          kind: 'trial',
          owner: m.activeThreadId ?? '',
        },
        terminalTab: 'check',
        reviewBusy: true,
        reviewError: '',
      });
      issue(review.TrialCheck.make({ rootPath, session, runId, command }));
      break;
    }
    case 'CheckFinished': {
      const run = m.checkRun;
      if (!run || run.runId !== msg.runId) break;
      patch({ checkRun: null });
      const check = session?.check;
      if (!session || check?.runId !== msg.runId || check.state !== 'running')
        break;
      // The verdict is the typed outcome. A stopped, timed-out or broken
      // check has none and stays unknown.
      const o = msg.outcome;
      const exit = o && !o.cancelled && !o.timedOut ? o.exitCode : null;
      patch({
        review: {
          ...session,
          check: {
            ...check,
            state: exit === null ? 'unknown' : exit === 0 ? 'passed' : 'failed',
            exitCode: exit,
            elapsedMs: o?.elapsedMs ?? 0,
            ...(o?.timedOut ? { timedOut: true } : {}),
          },
        },
      });
      if (exit !== null)
        notice(
          checkVerdict(exit, check.appliedIds.length) +
            (check.invalidated ? ' (files changed)' : '') +
            ' · ' +
            check.command,
          exit !== 0
            ? 'error'
            : check.appliedIds.length && !check.invalidated
              ? 'success'
              : 'info'
        );
      else notice(noVerdict(o, msg.error), 'warning');
      break;
    }
    case 'TrialChecked': {
      const run = m.checkRun;
      if (run?.runId === msg.runId) patch({ checkRun: null });
      if (!session || !m.reviewBusy || msg.review.backupId !== session.backupId)
        break;
      const o = msg.outcome;
      const exit = o && !o.cancelled && !o.timedOut ? o.exitCode : null;
      // The verdict counts only when the folder is back as it was.
      const restored =
        !msg.review.error && reviewCounts(msg.review).applied === 0;
      const old = session.harnessVerification;
      // An outside edit during the trial is not undone by the trial ending:
      // the result is recorded and is already out of date.
      const spoiled = run?.runId === msg.runId && !!run.spoiled;
      const verdict =
        exit !== null && restored && run
          ? {
              turns: 0,
              promptTokens: 0,
              skeletonTokensSaved: 0,
              ...old,
              verified: exit === 0,
              checked: true,
              stale: spoiled,
              verifyCmd: run.command,
              verifyMs: o!.elapsedMs,
              compactOutput: exit === 0 ? '' : compactVerifyOutput(o!.tail),
            }
          : old?.checked && (!restored || spoiled)
            ? { ...old, stale: true }
            : old;
      const next = {
        ...msg.review,
        ...(session.check
          ? { check: { ...session.check, invalidated: true } }
          : {}),
        ...(verdict ? { harnessVerification: verdict } : {}),
      };
      patch({ review: next, reviewBusy: false });
      // The files we put back echo through the watcher after this. Read them
      // once now, so an edit made to one of them during the check is caught.
      if (vouches(next))
        issue(review.VerifyFolder.make({ rootPath, session: next }));
      if (msg.review.error) notice(msg.review.error, 'error');
      else if (exit === null) notice(noVerdict(o, msg.error), 'warning');
      else if (exit === 0 && spoiled)
        notice('The check passed, but files changed while it ran.', 'warning');
      else if (exit === 0) notice('The change passed your check.');
      else notice('The check failed (exit ' + exit + ').', 'error');
      break;
    }
    case 'CopyText':
      if (!m.legacyClipboardEnabled) break;
      issue(cmd.CopyText.make({ text: msg.text }));
      break;
    case 'CopyAnswer':
      if (m.single.rawMarkdown.trim())
        issue(cmd.CopyText.make({ text: m.single.rawMarkdown }));
      break;
    case 'CheckCli':
    case 'InstallCli':
      issue(cmd.Cli.make({ install: msg._tag === 'InstallCli' }));
      break;
    case 'CliResult':
      patch({ cliStatus: msg.status });
      break;
    case 'CloseWindow':
      if (
        !rootPath ||
        m.loading ||
        !isIdle(m) ||
        session ||
        m.checkRun ||
        hasPendingSessions(m)
      )
        return warn('Finish the run or settle the change before closing.');
      patch({ menu: null });
      issue(
        cmd.CloseWindow.make({ rootPath: projectPath(m), data: projectData(m) })
      );
      break;
    case 'NewWindow':
      issue(cmd.NewWindow.make());
      break;
    case 'ReviewAgentResponse':
    case 'StartReviewFromMarkdown': {
      if (msg._tag === 'StartReviewFromMarkdown' && !m.legacyClipboardEnabled)
        break;
      const response =
        msg._tag === 'ReviewAgentResponse'
          ? { markdown: m.single.rawMarkdown, sourceModel: m.singleLabel }
          : msg._tag === 'StartReviewFromMarkdown'
            ? msg
            : null;
      if (!rootPath) return send(M.OpenFolder());
      if (m.loading && msg._tag !== 'ReviewAgentResponse')
        return warn('A repository is loading.');
      if (!isIdle(m) || session)
        return warn('Accept or discard the current change first.');
      if (siblingWorktreeContention(m, rootPath))
        return warn('Another task is working in this folder.');
      if (!response || !response.markdown.trim())
        return warn('No response to review.');
      patch({ reviewBusy: true, reviewError: '', pendingVerification: null });
      issue(
        review.StartReviewFromMarkdown.make({
          rootPath,
          markdown: response.markdown,
          sourceModel: response.sourceModel,
        })
      );
      break;
    }
    case 'ReviewReady': {
      if (!m.reviewBusy || session) break;
      // Run facts come from the run that produced the change. The sample
      // carries its recording, and a pasted reply has none.
      const verdict =
        m.pendingVerification ?? msg.review.harnessVerification ?? null;
      const files = msg.review.changes.length;
      patch({
        review: {
          ...msg.review,
          ...(verdict ? { harnessVerification: verdict } : {}),
        },
        pendingVerification: null,
        reviewBusy: false,
        modal: null,
        view: verdict ? 'workspace' : 'review',
        drawer: null,
        reviewError: '',
      });
      if (isDemoPath(rootPath))
        notice('Sample: recorded result. Nothing ran here.', 'info');
      else if (!verdict)
        notice('Change ready · ' + files + (files === 1 ? ' file' : ' files'));
      else if (verdict.verified) notice('The change passed your check.');
      else if (verdict.checked)
        notice('The check still fails. The change is staged.', 'warning');
      else notice('Ready, not checked.', 'info');
      break;
    }
    case 'SelectChange': {
      patch({ drawer: null });
      const c = session?.changes.find(x => x.id === msg.id);
      if (session && c && !m.reviewBusy) {
        patch({ review: { ...session, activeId: msg.id } });
        if (telemetry(c.operation)?.entropy?.curseLevel === 'cursed')
          sound('curse');
      }
      break;
    }
    case 'StepReviewChange': {
      if (!session || m.reviewBusy || !session.changes.length) break;
      const idx = Math.max(
        0,
        session.changes.findIndex(x => x.id === session.activeId)
      );
      const next =
        session.changes[
          (idx + msg.delta + session.changes.length) % session.changes.length
        ];
      if (next && next.id !== session.activeId)
        send(M.SelectChange({ id: next.id }));
      break;
    }
    case 'ToggleDiff':
      if (session)
        patch({ review: { ...session, sideBySide: !session.sideBySide } });
      break;
    case 'ApplyChange':
    case 'RevertChange':
    case 'ApplyAllChanges':
    case 'ResetAllChanges':
    case 'FinishReview': {
      if (!session || m.reviewBusy) break;
      if (checkBusy(m))
        return warn(
          'Wait for the check to finish, or stop it in the terminal.'
        );
      // Accept and Undo are reversible while the undo copy exists. Only
      // deleting a change that was never written asks first.
      if (
        !confirmed &&
        msg._tag === 'FinishReview' &&
        !reviewCounts(session).applied
      )
        return patch({ confirmation: Confirmation.Discard() });
      if (msg._tag === 'ApplyChange' || msg._tag === 'RevertChange') {
        const change = session.changes.find(c => c.id === msg.id);
        if (
          !change ||
          change.status === 'identical' ||
          (change.status === 'applied') !== (msg._tag === 'RevertChange')
        )
          break;
      }
      patch({ reviewBusy: true, reviewError: '' });
      const args = { rootPath, session };
      if (msg._tag === 'ApplyChange' || msg._tag === 'RevertChange')
        issue(review[msg._tag].make({ ...args, id: msg.id }));
      else if (msg._tag === 'FinishReview')
        issue(review.FinishReview.make({ backupId: session.backupId }));
      else issue(review[msg._tag].make(args));
      break;
    }
    case 'ReviewUpdated': {
      if (!session || !m.reviewBusy || msg.review.backupId !== session.backupId)
        break;
      // The file commands carry the session they started with. Keep the check
      // recorded since then, and permanently invalidate it once any file status
      // changes so reverting and reapplying never resurrects an older pass.
      const mutated =
        !!msg.review.error ||
        msg.review.changes.some(
          (c, i) => c.status !== session.changes[i]?.status
        );
      const nextCheck = session.check
        ? mutated
          ? { ...session.check, invalidated: true }
          : session.check
        : undefined;
      // A failed write with nothing written means the folder no longer
      // matches what was staged.
      const before = session.harnessVerification;
      const verdict = before && {
        ...before,
        ...(msg.review.error &&
        before.checked &&
        !reviewCounts(msg.review).applied
          ? { stale: true }
          : {}),
      };
      const next = {
        ...msg.review,
        ...(nextCheck ? { check: nextCheck } : {}),
        ...(verdict ? { harnessVerification: verdict } : {}),
      };
      patch({ review: next, reviewBusy: false });
      // Watcher events for these paths were held back while we wrote. Read
      // the files once now, so an outside edit to one of them is not missed.
      if (!isDemoPath(rootPath) && vouches(next))
        issue(review.VerifyFolder.make({ rootPath, session: next }));
      const delta =
        reviewCounts(msg.review).applied - reviewCounts(session).applied;
      if (msg.review.error) notice(msg.review.error, 'error');
      else if (delta) {
        const file = msg.review.changes.find(
          (c, i) => c.status !== session.changes[i]?.status
        );
        const target =
          Math.abs(delta) === 1 && file
            ? getOperationTargetPath(file.operation)
            : Math.abs(delta) + ' files';
        notice((delta > 0 ? 'Applied ' : 'Reverted ') + target);
      }
      break;
    }
    case 'ReviewFinished': {
      if (!session || !m.reviewBusy) break;
      const applied = reviewCounts(session).applied;
      const rerun = !!m.rerunAfterDiscard && !applied;
      patch({
        review: null,
        reviewBusy: false,
        view: 'workspace',
        legacy: '',
        pendingVerification: null,
        harness: null,
        single: idle,
        drawer: null,
        confirmation: null,
        rerunAfterDiscard: false,
      });
      if (applied) send(M.RefreshFiles());
      if (rerun) send(M.RunAcpSingle());
      break;
    }
    case 'Notice':
      notice(msg.title);
      break;
    case 'Failed': {
      const { scope, version } = msg;
      if (
        version !== undefined &&
        version !==
          (scope === 'context'
            ? m.contextVersion
            : scope === 'file'
              ? m.fileVersion
              : scope === 'evo'
                ? m.evoVersion
                : m.graphVersion)
      )
        break;
      if (scope === 'create-worktree' || scope === 'remove-worktree')
        patch({
          worktreeBusy: false,
          worktreeError: msg.error,
          forceRequired:
            scope === 'remove-worktree' &&
            /uncommitted changes/i.test(msg.error),
        });
      if (scope === 'workspace' || scope === 'demo') patch({ loading: false });
      if (scope === 'file') patch({ fileLoading: false, fileError: msg.error });
      if (['workspace', 'demo', 'open', 'init'].includes(scope))
        patch({ openError: msg.error });
      if (scope === 'graph' && !m.constellation)
        patch({ graphLoading: false, graphError: msg.error });
      if (scope === 'evo') patch({ evoLoading: false });
      if (scope === 'review')
        patch({
          reviewBusy: false,
          pendingVerification: null,
          reviewError: msg.error,
          rerunAfterDiscard: false,
          ...(m.checkRun?.kind === 'trial' ? { checkRun: null } : {}),
        });
      if (scope === 'context')
        patch({ contextBusy: false, contextPending: false });
      if (scope === 'prompt')
        patch({ preparing: null, pendingVerification: null });
      if (scope === 'discover') patch({ discovering: false });
      if (scope === 'init') send(M.DiscoverAcp());
      notice(msg.error, 'error');
      break;
    }
    default:
      updateTurn(t, msg);
  }
}
