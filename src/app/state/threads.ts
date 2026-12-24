import { OpenTask } from './results';
import { isDemoPath } from '#lib/demo_sentinel';
import {
  M,
  ThreadDraft,
  type AppModel,
  type AppMessage,
  type ThreadSession,
  type ThreadStatus,
  type ThreadRound,
  type WorktreeInfo,
  type Project,
} from '../types';
import { freshProject, initialModel, taskTimeouts } from './domain';
import { canAccept, isApplied, toneOf, totalStat } from './trial';
import type { Transition } from './AppStore';
import * as acp from './acp';
import * as cmd from './commands';

export const activeThread = (m: AppModel) =>
  m.threads.find(s => s.id === m.activeThreadId);
export const activeRound = (s: ThreadSession) =>
  s.rounds.find(r => r.id === s.activeRoundId)!;
export const leftDrawer = (m: AppModel) => !!m.paneWidth && m.paneWidth < 960;
export const rightDrawer = (m: AppModel) => !!m.paneWidth && m.paneWidth < 1120;
export const wideDiff = (m: AppModel) =>
  m.view === 'review' && !!m.review?.sideBySide;
/** Runs and engine calls in flight. An open result needs no session to stay valid. */
export const hasPendingSessions = (m: AppModel) =>
  m.threads.some(s => s.reviewBusy || s.runs.length);
export const siblingWorktreeContention = (
  m: AppModel,
  worktreePath: string,
  excludeThreadId: string | null | undefined = m.activeThreadId
) =>
  !isDemoPath(worktreePath) &&
  m.threads.some(
    s =>
      s.id !== excludeThreadId &&
      s.worktreePath === worktreePath &&
      // The engine holds one lock per folder while it works there. An open
      // result holds nothing: its change lives in the engine's own store.
      (s.reviewBusy || s.runs.length > 0)
  );
export const projectPath = (m: AppModel) => m.projectRoot || m.rootPath;
const availableTree = (m: AppModel, path: string) =>
  m.worktrees.find(w => w.path === path && !w.prunable) ??
  (isDemoPath(m.rootPath) && isDemoPath(path) ? localTree(path) : undefined);
/**
 * A task keeps its history after its worktree is removed. Only a folder Git
 * still lists, with its directory in place, can be opened or asked about.
 */
export const folderAvailable = (
  m: AppModel,
  s: Pick<ThreadSession, 'worktreePath'>
) => !!availableTree(m, s.worktreePath);
const isEligibleActiveThread = (m: AppModel, s: ThreadSession) =>
  !s.settled && !s.archived && folderAvailable(m, s);
export const resumeBlock = (m: AppModel, s: ThreadSession) =>
  folderAvailable(m, s)
    ? undefined
    : 'This worktree was removed. Restore it to resume the task.';
/**
 * A change that still waits to be written or discarded. Both happen in the
 * task's folder, so once the folder is gone the change holds nothing back.
 * An earlier step in view is read-only: what waits is the result behind it.
 */
const unsettledChange = (
  m: AppModel,
  s: ThreadSession,
  state: Pick<AppModel, 'review' | 'viewing' | 'storedReview'> = s
) => {
  const waiting = state.viewing ? state.storedReview : state.review;
  return !!waiting && !isApplied(waiting.receipt) && folderAvailable(m, s);
};
/**
 * The generation a deletion may name. Naming one tells the engine that this
 * window has shown what the task holds, so a task that was never read names
 * none, and neither does a step set aside by an Undo outside this window
 * until the task is in front on History or on that step. This is asked again
 * on every click: having read the task is not having shown it.
 */
function knownGeneration(m: AppModel, s: ThreadSession) {
  if (!s.task || !folderAvailable(m, s)) return null;
  const { displaced, generation } = s.task;
  const shown =
    s.id === m.activeThreadId &&
    (m.panel === 'history' || m.viewing === displaced);
  return !displaced || shown ? generation : null;
}
export function localTree(
  path: string,
  branch = 'main',
  managed = false
): WorktreeInfo {
  return {
    path,
    branch,
    head: '',
    isMain: !managed,
    isManaged: managed,
    isDetached: false,
    isBare: false,
    isLocked: false,
    prunable: false,
  };
}

const fields = Object.keys(
  ThreadDraft.fields
) as (keyof typeof ThreadDraft.Type)[];
const emptyRecordings = [] as const,
  emptyMarks = {};
function workingState(m: AppModel | ThreadSession) {
  const draft = Object.fromEntries(
    fields.map(k => [k, m[k]])
  ) as typeof ThreadDraft.Type;
  return {
    ...draft,
    task: m.task ?? null,
    viewing: m.viewing ?? null,
    activeStep: m.activeStep ?? null,
    storedReview: m.storedReview ?? null,
    recordings: m.recordings ?? emptyRecordings,
    marks: m.marks ?? emptyMarks,
    ...taskTimeouts(m),
    verifyCmd: m.verifyCmd ?? '',
    // An optional key must be absent or a value. Undefined fails the save.
    setupCommand: m.setupCommand ?? '',
    promptPermissions: m.promptPermissions ?? true,

    maxTurns: m.maxTurns ?? 2,
    autoVerify: m.autoVerify ?? true,
    preparing: m.preparing,
    runs: m.runs,
    harness: m.harness ?? null,
    reviewBusy: m.reviewBusy,
    reviewError: m.reviewError ?? '',
    content: m.content,
    media: m.media,
    context: m.context,
  };
}

function newRound(number: number, mode: AppModel['taskMode']): ThreadRound {
  return {
    id: 'round-' + number,
    number,
    instructions: '',
    mode,
    status: 'draft',
    summary: '',
    touchedFiles: [],
    addedLines: 0,
    removedLines: 0,
  };
}
/** A run after a settled change starts the next round. Its history stays. */
export function nextRound(m: AppModel): Partial<AppModel> {
  const active = m.threads.find(s => s.id === m.activeThreadId);
  if (!active) return {};
  const current =
    active.rounds.find(r => r.id === active.activeRoundId) ?? active.rounds[0];
  if (current?.status !== 'applied' && current?.status !== 'done') return {};
  const round = newRound(active.rounds.length + 1, m.taskMode);
  return {
    threads: m.threads.map(s =>
      s === active
        ? { ...s, rounds: [...s.rounds, round], activeRoundId: round.id }
        : s
    ),
  };
}
export function makeThread(
  m: AppModel,
  tree: WorktreeInfo,
  title = 'New task',
  id: string = crypto.randomUUID()
): ThreadSession {
  const now = Date.now(),
    round = newRound(1, m.taskMode);
  return {
    ...workingState(m),
    id,
    title,
    projectRoot: projectPath(m),
    worktreePath: tree.path,
    branch: tree.branch ?? (tree.head.slice(0, 8) || 'Detached'),
    isManagedWorktree: tree.isManaged && !tree.isMain,
    pinned: false,
    settled: false,
    archived: false,
    unread: false,
    createdAt: now,
    updatedAt: now,
    rounds: [round],
    activeRoundId: round.id,
  };
}
function working(s: ThreadSession | AppModel) {
  return !!(s.runs.length || s.preparing || (s.reviewBusy && !s.review));
}
/** The word an open result shows in the rail. */
function resultBadge({ receipt }: NonNullable<AppModel['review']>) {
  if (isApplied(receipt)) return 'Applied';
  if (toneOf(receipt) === 'bad') return 'Failed';
  if (receipt.verdict_id === 'stale') return 'Stale';
  return canAccept(receipt) ? 'Ready' : 'No change';
}
/**
 * The word a result left on its round. A task is saved without its result,
 * so after a restart the round speaks for it: until the engine answers, and
 * for good when the worktree is gone and there is no folder to ask about.
 */
function savedBadge(s: ThreadSession) {
  const round = activeRound(s);
  return round.status === 'reviewing' ? round.badge : undefined;
}
export function threadStatus(s: ThreadSession): ThreadStatus {
  if (working(s)) return 'working';
  if (s.review) return 'review';
  const { status } = activeRound(s);
  if (status === 'failed' || s.reviewError) return 'failed';
  if (status === 'applied' || status === 'done') return 'done';
  if (savedBadge(s)) return 'review';
  return 'idle';
}
/** The one status word a task shows in the rail. */
export function threadBadge(s: ThreadSession) {
  switch (threadStatus(s)) {
    case 'working':
      return 'Working';
    case 'review':
      return s.review ? resultBadge(s.review) : savedBadge(s)!;
    case 'failed':
      return 'Failed';
    case 'done':
      return 'Completed';
    case 'idle':
      return 'Draft';
  }
}

export function threadGroups(m: AppModel) {
  const query = m.threadFilter.trim().toLowerCase();
  const all = m.threads.filter(s =>
    (s.title + ' ' + s.branch).toLowerCase().includes(query)
  );
  const active = all.filter(s => isEligibleActiveThread(m, s));
  const working: ThreadSession[] = [],
    done: ThreadSession[] = [],
    other: ThreadSession[] = [];
  for (const s of active) {
    const status = threadStatus(s);
    if (status === 'working') working.push(s);
    else if (status === 'done') done.push(s);
    else if (!s.pinned) other.push(s);
  }
  const settled = all.filter(s => !s.archived && s.settled);
  const archived = all.filter(s => s.archived);
  const lists = { active, working, done, settled, archived, all };
  const mode = m.threadFilterMode;
  // The default view is one list: open work first, finished work after it.
  // A heading appears only once pinned or running threads split the list.
  const pinned = active.filter(s => s.pinned),
    running = working.filter(s => !s.pinned);
  const groups =
    mode === 'active'
      ? [
          { title: 'Pinned', items: pinned },
          { title: 'Working', items: running },
          {
            title: pinned.length || running.length ? 'Active' : '',
            items: [...other, ...done.filter(s => !s.pinned)],
          },
        ]
      : [{ title: '', items: lists[mode] }];
  return { lists, groups: groups.filter(g => g.items.length) };
}

type Result = 'failed' | 'done' | 'draft';
function runResult(
  s: ThreadSession,
  m: AppModel,
  msg: AppMessage
): Result | undefined {
  switch (msg._tag) {
    case 'Failed':
      if (msg.scope === 'prompt') return 'failed';
      break;
    case 'TrialDone':
      // A run that ended without a receipt could not start or finish.
      if (s.runs.some(r => r.id === msg.id) && !msg.receipt) return 'failed';
      break;
    case 'EditGoal':
      // Editing the goal after a stopped run puts the task back in Draft.
      if (activeRound(s).status === 'failed' && !m.reviewError && !m.review)
        return 'draft';
      break;
  }
}
function outcome(
  m: AppModel,
  round: ThreadRound,
  completed?: AppModel['review'],
  result?: Result
): ThreadRound {
  const applied = !!completed && isApplied(completed.receipt);
  const review = applied ? completed : m.review;
  let status: ThreadRound['status'];
  if (applied) status = 'applied';
  else if (review) status = 'reviewing';
  else if (result) status = result;
  else if (m.runs.length) status = 'running';
  else if (
    round.status === 'applied' ||
    round.status === 'done' ||
    round.status === 'failed'
  )
    return round;
  // A discarded change and a run with no edit both leave the goal as a draft.
  else status = 'draft';
  const touchedFiles = review?.receipt.operations.map(op => op.path) ?? [];
  const stat = review ? totalStat(review.files) : { added: 0, removed: 0 };
  const delta = { addedLines: stat.added, removedLines: stat.removed };
  const summary =
    status === 'applied'
      ? 'Applied ' +
        touchedFiles.length +
        ' file' +
        (touchedFiles.length === 1 ? '' : 's')
      : status;
  // The word belongs to the result this round holds now, or to none.
  const { badge: _, ...kept } = round;
  return {
    ...kept,
    instructions: m.instructions,
    mode: m.taskMode,
    status,
    summary,
    touchedFiles,
    ...delta,
    ...(status === 'reviewing' && review ? { badge: resultBadge(review) } : {}),
  };
}
export function snapshot(
  m: AppModel,
  s: ThreadSession,
  completed?: AppModel['review'],
  result?: Result
): ThreadSession {
  const state = workingState(m);
  const keys = Object.keys(state) as (keyof typeof state)[];
  const before = activeRound(s);
  if (
    (!completed ||
      (completed.receipt === s.review?.receipt &&
        before.status === 'applied')) &&
    !result &&
    keys.every(k => state[k] === s[k]) &&
    (['applied', 'done', 'failed'].includes(before.status) ||
      before.instructions === m.instructions)
  )
    return s;
  const round =
    m.review &&
    m.review.receipt === s.review?.receipt &&
    before.status === 'reviewing'
      ? before
      : outcome(m, before, completed, result);
  return {
    ...s,
    ...state,
    updatedAt: Date.now(),
    rounds: s.rounds.map(r => (r.id === round.id ? round : r)),
  };
}
export function syncThread(t: Transition, previous: AppModel, msg: AppMessage) {
  const m = t.model,
    s = activeThread(m);
  if (s) {
    const result = runResult(s, m, msg);
    const applied =
      !m.runs.length && m.review && isApplied(m.review.receipt)
        ? m.review
        : null;
    let next = snapshot(m, s, applied, result);
    if (next !== s) {
      const background = s.id !== previous.activeThreadId;
      const finished =
        (!!result && result !== 'draft') ||
        msg._tag === 'TrialDone' ||
        (msg._tag === 'TaskLoaded' && !!msg.review && !msg.refresh);
      const resume =
        working(next) ||
        (!s.reviewBusy && m.reviewBusy) ||
        (!s.review && m.review) ||
        (finished && threadStatus(next) === 'failed');
      if (resume && (s.archived || s.settled)) {
        next = { ...next, archived: false, settled: false };
        if (
          !background &&
          (m.threadFilterMode === 'settled' ||
            m.threadFilterMode === 'archived')
        )
          t.patch({ threadFilterMode: 'active' });
      }
      if (background && finished) next = { ...next, unread: true };
      t.patch({ threads: m.threads.map(x => (x === s ? next : x)) });
    }
  }
  if (
    previous.view !== m.view ||
    wideDiff(previous) !== wideDiff(m) ||
    previous.activeThreadId !== m.activeThreadId
  )
    t.patch({ rightRailOpen: wideDiff(m) ? false : m.workbenchFilesOpen });
}
/** Automatic selection never opens history, even when it is all that remains. */
function ensureEligibleActiveThread(
  t: Transition,
  preferredPath?: string,
  preferredId?: string | null
) {
  const m = t.model;
  const root = projectPath(m);
  const eligible = m.threads.filter(s => isEligibleActiveThread(m, s));
  const selected =
    eligible.find(s => s.id === preferredId) ??
    eligible.find(s => s.worktreePath === preferredPath) ??
    eligible.find(s => s.worktreePath === root) ??
    eligible[0];
  if (selected) return selected;

  const home =
    availableTree(m, root) ?? m.worktrees.find(w => w.isMain && !w.prunable);
  if (!home) {
    t.patch({
      ...freshProject,
      rootPath: '',
      activeThreadId: null,
      loading: false,
      openError: 'This folder is no longer available.',
    });
    return;
  }
  // A project saved before tasks existed still has its original draft.
  const draft = !m.activeThreadId && !m.threads.length ? m : initialModel();
  const fresh = makeThread(
    { ...draft, rootPath: root, autoVerify: !isDemoPath(m.rootPath) },
    home
  );
  t.patch({ threads: [fresh, ...m.threads], threadFilterMode: 'active' });
  return fresh;
}

// The folder picker also opens non-Git folders and subdirectories. Only
// that project folder can exist without its own entry in Git's list.
function projectTrees(root: string, trees: AppModel['worktrees']) {
  return trees.some(w => w.path === root)
    ? trees
    : [localTree(root, 'Local folder'), ...trees];
}

export function refreshWorktrees(t: Transition, trees: AppModel['worktrees']) {
  const m = t.model;
  const worktrees = projectTrees(projectPath(m), trees);
  t.patch({
    worktrees,
    threads: m.threads.map(s => {
      const w = worktrees.find(w => w.path === s.worktreePath);
      return w?.branch && w.branch !== s.branch
        ? { ...s, branch: w.branch }
        : s;
    }),
  });
  // A run cannot land in a folder that is gone, and its task can no longer be
  // opened to stop it. The engine ends the run and its last word still
  // reaches the task, so nothing is left waiting on it.
  const stranded = t.model.threads.filter(
    s =>
      folderAvailable(m, s) &&
      !folderAvailable(t.model, s) &&
      (s.id === m.activeThreadId ? m : s).runs.length > 0
  );
  for (const s of stranded) {
    const state = s.id === m.activeThreadId ? m : s;
    for (const asked of state.harness?.permissions ?? [])
      t.issue(
        acp.AnswerPermission.make({ requestId: asked.requestId, allow: false })
      );
    for (const run of state.runs)
      t.issue(acp.CancelAcpRun.make({ id: run.id }));
    t.notice(
      'The worktree of ' + s.title + ' was removed. Its run is stopping.',
      'warning'
    );
  }
  const current = activeThread(t.model);
  if (current && !folderAvailable(t.model, current)) {
    // A start that was still being prepared has no folder left to run in,
    // and its answer will not find this task in front any more.
    if (t.model.preparing) t.patch({ preparing: null });
    activate(t, ensureEligibleActiveThread(t));
    if (t.model.activeThreadId && !stranded.includes(current))
      t.notice('This worktree was removed. The task history is kept.', 'info');
  }
}

export function restoreThreads(
  t: Transition,
  project: Project,
  trees: AppModel['worktrees']
) {
  const m = t.model,
    root = m.rootPath;
  const worktrees = projectTrees(root, trees);
  const threads = (project.threads ?? []).flatMap(s => {
    if (
      s.projectRoot !== root ||
      isDemoPath(s.worktreePath) ||
      !s.rounds.some(r => r.id === s.activeRoundId)
    )
      return [];
    const w = worktrees.find(w => w.path === s.worktreePath);
    const session: ThreadSession = {
      ...s,
      task: null,
      viewing: null,
      activeStep: null,
      storedReview: null,
      recordings: emptyRecordings,
      marks: emptyMarks,
      ...taskTimeouts(s),
      branch: w?.branch ?? s.branch,
      isManagedWorktree: !!w?.isManaged && !w.isMain,
      content: '',
      context: [],
      media: null,
      preparing: null,
      runs: [],
      reviewBusy: false,
      reviewError: '',
      harness: null,
      rounds: s.rounds.map(r =>
        r.status === 'running'
          ? { ...r, status: 'draft', summary: 'Interrupted' }
          : r
      ),
      // A saved result is a pointer. The engine answers for it once the
      // folder is reclaimed, and a result the engine no longer holds is dropped.
      review: s.review,
    };
    return [session];
  });
  t.patch({ projectRoot: root, threads, worktrees });
  const thread = ensureEligibleActiveThread(t, root, project.activeThreadId);
  if (thread) t.patch({ activeThreadId: thread.id, ...hydrate(m, thread) });
}
export function hydrate(m: AppModel, s: ThreadSession) {
  const sample = isDemoPath(s.projectRoot);
  return {
    ...workingState(s),
    rootPath: sample ? s.projectRoot : s.worktreePath,
    ...(!m.legacyClipboardEnabled && s.taskMode === 'clipboard'
      ? {
          taskMode: 'single' as const,
          legacy: '',
          composerMode: 'edit' as const,
        }
      : {}),
    panel: 'compose' as const,
    modal: null,
    drawer: null,
    menu: null,
    confirmation: null,
    recheck: 'idle' as const,
    revealAside: null,
    trustPrompt: null,
    pendingProbe: null,
    contextVersion: m.serial,
    fileVersion: m.serial,
    fileLoading: false,
    fileError: '',
    contextPending: false,
    contextBusy: false,
    preview: '',
    deps: [],
    diskMatches: [],
    openError: '',
  };
}
/**
 * Puts a task in front. With `reread` the engine is asked for the task once
 * more, whether or not this window already holds a copy of it.
 */
function activate(t: Transition, s: ThreadSession | undefined, reread = false) {
  if (!s) return;
  const m = t.model;
  if (!folderAvailable(m, s))
    return s.settled || s.archived
      ? t.notice('This worktree was removed. The task history is kept.', 'info')
      : t.notice('This folder is no longer available.', 'warning');
  const changed = m.rootPath !== s.worktreePath && !isDemoPath(m.rootPath);
  const outgoing = activeThread(m);
  const open = OpenTask.make({ rootPath: s.worktreePath, owner: s.id });
  if (s.unread)
    t.patch({
      threads: m.threads.map(x => (x === s ? { ...x, unread: false } : x)),
    });
  if (s === outgoing) {
    t.patch({ drawer: null });
    if (reread) t.issue(open);
    return;
  }
  if (outgoing) {
    const saved = snapshot(m, outgoing);
    if (saved !== outgoing)
      t.patch({
        threads: t.model.threads.map(item =>
          item === outgoing ? saved : item
        ),
      });
  }
  t.patch({ ...hydrate(m, s), activeThreadId: s.id, threadFilter: '' });
  // Only the active folder is watched, so a result that was in the
  // background asks the engine whether its folder moved on.
  if (reread) t.issue(open);
  else if (!isDemoPath(s.projectRoot) && !s.runs.length && !s.viewing) {
    if (!s.task) t.issue(open);
    else t.send(M.RecheckTrial());
  }
  if (changed) {
    t.patch({
      loading: false,
      fileTree: null,
      files: [],
      content: '',
      media: null,
      context: [],
      gitStatus: null,
      workspaceVersion: m.serial,
      detected: null,
      probes: [],
      probing: [],
    });
    t.send(M.RefreshFiles());
    t.issue(cmd.DetectCheck.make({ rootPath: s.worktreePath }));
  } else if (
    !isDemoPath(m.rootPath) ||
    s.context.length !== s.selectedFilePaths.length ||
    (s.activeFilePath && !s.content)
  ) {
    if (s.selectedFilePaths.length || s.activeFilePath)
      t.send(M.ReloadThreadFiles());
  }
}
function managedCheckout(m: AppModel, s: ThreadSession) {
  const tree = availableTree(m, s.worktreePath);
  return (
    s.isManagedWorktree &&
    s.worktreePath !== s.projectRoot &&
    !!tree?.isManaged &&
    !tree.isMain &&
    !tree.isLocked
  );
}
function removable(m: AppModel, s: ThreadSession) {
  return (
    managedCheckout(m, s) &&
    !m.threads.some(x => x.id !== s.id && x.worktreePath === s.worktreePath)
  );
}
function settledCheckout(m: AppModel, s: ThreadSession) {
  return (
    managedCheckout(m, s) &&
    !m.threads.some(
      x =>
        x.worktreePath === s.worktreePath &&
        (isEligibleActiveThread(m, x) || x.reviewBusy || working(x))
    )
  );
}

function keepHistory(t: Transition, s: ThreadSession) {
  const m = t.model;
  t.patch({
    worktrees: m.worktrees.filter(w => w.path !== s.worktreePath),
    shells: m.shells.filter(x => x.cwd !== s.worktreePath),
    modal: null,
    threadTarget: null,
    worktreeBusy: false,
    worktreeError: '',
    forceRequired: false,
  });
  if (activeThread(m)?.worktreePath === s.worktreePath)
    activate(t, ensureEligibleActiveThread(t));
  t.notice(
    'Removed the worktree. The branch and task history are saved.',
    'info'
  );
}

function removeSession(t: Transition, s: ThreadSession, removed: boolean) {
  const m = t.model;
  t.patch({
    threads: m.threads.filter(x => x.id !== s.id),
    modal: null,
    threadTarget: null,
    worktreeBusy: false,
    forceRequired: false,
    worktreeError: '',
    worktrees: removed
      ? m.worktrees.filter(w => w.path !== s.worktreePath)
      : m.worktrees,
    shells: removed ? m.shells.filter(x => x.cwd !== s.worktreePath) : m.shells,
  });
  if (s.id === m.activeThreadId)
    activate(t, ensureEligibleActiveThread(t, s.worktreePath));
}
export function updateThreads(t: Transition, msg: AppMessage) {
  const { model: m, patch, issue, notice } = t,
    active = activeThread(m),
    sample = isDemoPath(m.rootPath);
  const warn = (text: string) => notice(text, 'warning');
  const switching = (path: string) => {
    if (
      !sample &&
      path !== m.rootPath &&
      (m.reviewBusy ||
        m.threads.some(s => s.worktreePath === m.rootPath && s.reviewBusy))
    ) {
      warn('Wait for the change in this folder to settle before switching.');
      return false;
    }
    return true;
  };
  function add(w: WorktreeInfo, title?: string) {
    const fresh = {
      ...initialModel(),
      rootPath: m.rootPath,
      projectRoot: m.projectRoot,
      editFormat: m.editFormat,
      autoVerify: !sample,
      verifyCmd: w.path === active?.worktreePath ? (m.verifyCmd ?? '') : '',
      selectedAgentId: m.selectedAgentId,
      selectedModelId: m.selectedModelId,
      expanded: sample || w.path === m.rootPath ? m.expanded : [],
    };
    const s = makeThread(fresh, w, title);
    patch({ threads: [s, ...m.threads], threadFilterMode: 'active' });
    activate(t, s);
  }
  if (!active) return;
  if (msg._tag === 'TaskDeletionResult') {
    const s = m.threads.find(s => s.id === msg.id);
    if (!s) return patch({ worktreeBusy: false });
    const { outcome } = msg;
    if (outcome.status === 'deleted') {
      if (outcome.worktreeRemoved) {
        for (const shell of m.shells.filter(x => x.cwd === s.worktreePath))
          issue(cmd.TerminalAction.make({ action: 'evict', target: shell.id }));
      }
      return removeSession(t, s, outcome.worktreeRemoved);
    }
    if (outcome.reload_task) {
      // The engine holds something this window has not shown. Nothing is
      // deleted from a dialog: the task opens on what it holds instead.
      patch({
        modal: null,
        threadTarget: null,
        worktreeBusy: false,
        worktreeError: '',
        forceRequired: false,
      });
      notice(outcome.message, 'error');
      const front = s === active,
        state = front ? m : s;
      // A task that is busy hears from the engine through its own call.
      if (m.loading || m.preparing || state.reviewBusy || state.runs.length)
        return;
      if (!front && (!switching(s.worktreePath) || m.reviewBusy)) return;
      activate(t, s, true);
      if (t.model.activeThreadId === s.id) patch({ revealAside: s.id });
      return;
    }
    patch({
      worktreeBusy: false,
      forceRequired: outcome.can_force,
      worktreeError: outcome.message,
      ...(outcome.can_force
        ? { modal: 'deleteThread' as const, threadTarget: s.id }
        : {}),
    });
    // An open dialog already says why. A toast beside it would outlast it.
    const shown =
      t.model.modal === 'deleteThread' && t.model.threadTarget === s.id;
    if (!shown) notice(outcome.message, 'error');
    return;
  }
  if (msg._tag === 'WorktreeCreated' && m.worktreeBusy) {
    patch({ worktreeBusy: false, worktrees: [...m.worktrees, msg.worktree] });
    if (!switching(msg.worktree.path)) return patch({ modal: null });
    return add(msg.worktree, msg.worktree.branch ?? 'New task');
  }
  if (
    msg._tag === 'WorktreeRemoved' &&
    m.worktreeBusy &&
    msg.id === m.threadTarget
  ) {
    const s = m.threads.find(x => x.id === msg.id);
    if (s && msg.keepTask) keepHistory(t, s);
    return;
  }
  switch (msg._tag) {
    case 'WorktreeChecked': {
      const s = m.threads.find(x => x.id === msg.id);
      if (
        msg.clean &&
        s?.settled &&
        s.worktreePath === msg.worktreePath &&
        settledCheckout(m, s) &&
        !m.modal &&
        !m.confirmation &&
        !m.worktreeBusy
      )
        patch({
          modal: 'cleanupWorktree',
          threadTarget: s.id,
          drawer: null,
          worktreeError: '',
          forceRequired: false,
        });
      return;
    }
    case 'CleanupWorktree': {
      const s = m.threads.find(x => x.id === msg.id);
      if (
        m.modal !== 'cleanupWorktree' ||
        m.threadTarget !== msg.id ||
        m.worktreeBusy ||
        !s?.settled ||
        !settledCheckout(m, s)
      )
        return;
      patch({ worktreeBusy: true, worktreeError: '' });
      issue(
        cmd.RemoveWorktree.make({
          repoPath: projectPath(m),
          worktreePath: s.worktreePath,
          id: s.id,
          force: false,
          keepTask: true,
        })
      );
      return;
    }
    case 'PinThread':
    case 'SettleThread':
    case 'ArchiveThread':
    case 'MarkThreadUnread': {
      const s = m.threads.find(x => x.id === msg.id);
      if (!s) return;
      if (
        (msg._tag === 'SettleThread' && !msg.settled) ||
        (msg._tag === 'ArchiveThread' && !msg.archived)
      ) {
        const reason = resumeBlock(m, s);
        if (reason) return notice(reason, 'info');
      }
      const state = s === active ? m : s;
      if (
        msg._tag === 'ArchiveThread' &&
        msg.archived &&
        (unsettledChange(m, s, state) || state.reviewBusy || working(state))
      )
        return warn('Finish the run or settle the change before archiving.');
      if (msg._tag === 'SettleThread' && msg.settled && working(state))
        return warn('Wait for the active run to finish before settling.');
      const changes =
        msg._tag === 'PinThread'
          ? { pinned: msg.pinned }
          : msg._tag === 'SettleThread'
            ? { settled: msg.settled }
            : msg._tag === 'ArchiveThread'
              ? { archived: msg.archived }
              : { unread: true };
      patch({
        threads: m.threads.map(x => (x === s ? { ...x, ...changes } : x)),
        ...(m.modal === 'thread' ? { modal: null, threadTarget: null } : {}),
      });
      if (
        msg._tag === 'SettleThread' &&
        msg.settled &&
        !s.settled &&
        !sample &&
        settledCheckout(t.model, s)
      )
        issue(
          cmd.CheckWorktree.make({ worktreePath: s.worktreePath, id: s.id })
        );
      return;
    }
  }
  if (m.worktreeBusy || m.loading || m.preparing || m.reviewBusy)
    return warn('Wait for the current operation to finish.');
  switch (msg._tag) {
    case 'SelectThread': {
      const s = m.threads.find(x => x.id === msg.id);
      if (!s || !switching(s.worktreePath)) break;
      activate(t, s);
      break;
    }
    case 'NewThreadInWorktree':
    case 'NewThread': {
      const path =
        msg._tag === 'NewThreadInWorktree'
          ? msg.worktreePath
          : folderAvailable(m, active)
            ? active.worktreePath
            : projectPath(m);
      const w = availableTree(m, path);
      if (!w || w.isBare) return warn('This folder is no longer available.');
      if (switching(w.path)) add(w);
      break;
    }
    case 'CreateWorktreeThread': {
      if (!switching('')) break;
      const branchName = msg.branchName.trim(),
        baseRef = msg.baseRef?.trim() || null;
      if (!branchName || m.worktrees.some(w => w.branch === branchName))
        return patch({ worktreeError: 'Choose a new branch name.' });
      if (sample) {
        const w = localTree(
          m.rootPath + '/worktrees/' + encodeURIComponent(branchName),
          branchName,
          true
        );
        patch({ worktrees: [...m.worktrees, w] });
        add(w, branchName);
      } else {
        patch({ worktreeBusy: true, worktreeError: '' });
        issue(
          cmd.CreateWorktree.make({
            repoPath: projectPath(m),
            branchName,
            baseRef,
          })
        );
      }
      break;
    }
    case 'EditThread':
    case 'RenameThread':
    case 'DeleteThread': {
      const s = m.threads.find(s => s.id === msg.id);
      if (!s) break;
      if (msg._tag === 'EditThread')
        return patch({
          threadTarget: s.id,
          threadTitle: s.title,
          drawer: null,
          modal: 'thread',
        });
      if (msg._tag === 'RenameThread') {
        const title = msg.title.trim();
        if (title)
          patch({
            modal: null,
            threads: m.threads.map(x =>
              x === s ? { ...s, title, updatedAt: Date.now() } : x
            ),
          });
        break;
      }
      if (unsettledChange(m, s) || s.reviewBusy || s.runs.length)
        return warn(
          'Finish the run or settle the change before deleting this task.'
        );
      const canRemove = removable(m, s);
      if (msg.removeWorktree && !canRemove)
        return warn(
          'Only unshared, managed secondary worktrees can be removed.'
        );
      if (msg.removeWorktree === undefined && canRemove)
        return patch({
          threadTarget: s.id,
          modal: 'deleteThread',
          drawer: null,
          forceRequired: false,
          worktreeError: '',
        });
      // The sample lives in memory. No engine holds anything for it.
      if (sample) {
        removeSession(t, s, !!msg.removeWorktree);
        break;
      }
      if (
        msg.force &&
        !(
          m.threadTarget === s.id &&
          m.forceRequired &&
          m.modal === 'deleteThread'
        )
      )
        return warn('Try normal removal first.');
      patch({ worktreeBusy: true, threadTarget: s.id, worktreeError: '' });
      issue(
        cmd.DeleteTask.make({
          rootPath: s.task?.root ?? s.worktreePath,
          repoPath: projectPath(m),
          id: s.id,
          generation: knownGeneration(m, s),
          removeWorktree: !!msg.removeWorktree,
          force: !!msg.force,
        })
      );
      break;
    }
  }
}

// ACP runs are keyed by run id and are not tied to the foreground root.
// Staging a background result also carries its owner.
export function eventOwner(m: AppModel, msg: AppMessage) {
  switch (msg._tag) {
    case 'TaskStarted':
    case 'FollowUpDeferred':
    case 'AmendmentSent':
    case 'AcpChunk':
    case 'TrialProgressed':
    case 'PermissionAsked':
    case 'TrialDone':
      return m.threads.find(s => s.runs.some(r => r.id === msg.id))?.id;
    case 'TaskLoaded':
    case 'Failed':
      return msg.owner;
  }
}
