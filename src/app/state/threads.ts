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
import {
  comparisonFiles,
  contestant,
  getOperationTargetPath,
  idle,
  initialModel,
  isIdle,
  reviewCounts,
  telemetry,
} from './domain';
import type { Transition } from './AppStore';
import * as cmd from './commands';

export const activeThread = (m: AppModel) =>
  m.threads.find(s => s.id === m.activeThreadId);
export const activeRound = (s: ThreadSession) =>
  s.rounds.find(r => r.id === s.activeRoundId)!;
export const leftDrawer = (m: AppModel) => !!m.paneWidth && m.paneWidth < 960;
export const rightDrawer = (m: AppModel) => !!m.paneWidth && m.paneWidth < 1120;
export const wideDiff = (m: AppModel) =>
  m.view === 'arena' || (m.view === 'review' && !!m.review?.sideBySide);
export const hasPendingSessions = (m: AppModel) =>
  m.threads.some(
    s =>
      s.review ||
      s.reviewBusy ||
      s.runs.length ||
      s.submittedComparison?.slots.some(c => c.isAnalyzing)
  );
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
      (!!s.review ||
        s.reviewBusy ||
        s.runs.some(r => !!r.harness || r.mode === 'edit'))
  );
export const projectPath = (m: AppModel) => m.projectRoot || m.rootPath;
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
function workingState(m: AppModel | ThreadSession) {
  const draft = Object.fromEntries(
    fields.map(k => [k, m[k]])
  ) as typeof ThreadDraft.Type;
  return {
    ...draft,
    verifyCmd: m.verifyCmd ?? '',
    maxTurns: m.maxTurns ?? 2,
    autoVerify: m.autoVerify ?? true,
    preparing: m.preparing,
    preparingComparison: m.preparingComparison,
    runs: m.runs,
    harness: m.harness ?? null,
    pendingVerification: m.pendingVerification ?? null,
    reviewBusy: m.reviewBusy,
    reviewError: m.reviewError ?? '',
    terminalCommand: m.terminalCommand,
    terminalOutput: m.terminalOutput,
    terminalInput: m.terminalInput,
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
export function makeThread(
  m: AppModel,
  tree: WorktreeInfo,
  title = 'New thread',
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
  return !!(
    s.runs.length ||
    s.preparing ||
    s.preparingComparison ||
    (s.reviewBusy && !s.review) ||
    s.submittedComparison?.slots.some(c => c.isAnalyzing)
  );
}
export function threadStatus(s: ThreadSession): ThreadStatus {
  if (working(s)) return 'working';
  if (s.review) return 'review';
  const { status } = activeRound(s);
  if (status === 'failed') return 'failed';
  if (status === 'applied' || status === 'done') return 'done';
  const slots = s.submittedComparison?.slots;
  if (slots?.some(c => c.analysis?.operations.length)) return 'review';
  if (slots?.some(c => c.error) || s.harness?.stage === 'failed')
    return 'failed';
  return slots?.some(c => c.analysis) ? 'done' : 'idle';
}
export function threadBadge(s: ThreadSession) {
  switch (threadStatus(s)) {
    case 'working': {
      const slots = s.submittedComparison?.slots;
      if (
        !slots ||
        slots.length < 2 ||
        !slots.some(c => c.isStreaming || c.isAnalyzing)
      )
        return 'Working';
      return (
        'Working · ' +
        slots.filter(c => !c.isStreaming && !c.isAnalyzing).length +
        '/' +
        slots.length
      );
    }
    case 'review': {
      if (s.review) {
        const n = reviewCounts(s.review);
        return n.pending + n.error
          ? n.pending + n.error + ' pending'
          : 'Review';
      }
      const files = comparisonFiles(s);
      const n = files.filter(f => f.kind === 'different').length;
      return n
        ? n + ' diff'
        : files.length + (files.length === 1 ? ' file' : ' files');
    }
    case 'failed':
      return 'Failed';
    case 'done':
      return 'Done';
    case 'idle':
      return 'Draft';
  }
}

export function threadGroups(m: AppModel) {
  const query = m.threadFilter.trim().toLowerCase();
  const all = m.threads.filter(s =>
    (s.title + ' ' + s.branch).toLowerCase().includes(query)
  );
  const active = all.filter(s => !s.archived && !s.settled);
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
  const groups =
    mode === 'active'
      ? [
          { title: 'Pinned', items: active.filter(s => s.pinned) },
          { title: 'Working', items: working.filter(s => !s.pinned) },
          { title: 'Active', items: other },
          { title: 'Done', items: done.filter(s => !s.pinned) },
        ]
      : [{ title: '', items: lists[mode] }];
  return { lists, groups: groups.filter(g => g.items.length) };
}

type Result = 'failed' | 'done';
function runResult(
  s: ThreadSession,
  m: AppModel,
  msg: AppMessage
): Result | undefined {
  switch (msg._tag) {
    case 'Failed':
      if (msg.scope === 'prompt' || msg.scope === 'review') return 'failed';
      break;
    case 'AcpDone':
      if (s.runs.some(r => r.id === msg.id && r.target === 'single'))
        return msg.error ? 'failed' : 'done';
      break;
    case 'HarnessDone':
      if (s.runs.some(r => r.id === msg.id && r.harness))
        return m.harness?.stage === 'failed' ? 'failed' : 'done';
      break;
  }
}
function outcome(
  m: AppModel,
  round: ThreadRound,
  completed?: AppModel['review'],
  result?: Result
): ThreadRound {
  const applied = completed && reviewCounts(completed).applied;
  const review = applied ? completed : m.review;
  const comparison =
    result || review?.origin === 'task' ? null : m.submittedComparison;
  let status: ThreadRound['status'];
  if (applied) status = 'applied';
  else if (review) status = 'reviewing';
  else if (result) status = result;
  else if (m.runs.length || comparison?.slots.some(c => c.isAnalyzing))
    status = 'running';
  else if (
    round.status === 'applied' ||
    round.status === 'done' ||
    round.status === 'failed'
  )
    return round;
  else if (comparison) {
    const slots = comparison.slots;
    status =
      !slots.some(c => c.analysis?.operations.length) &&
      slots.some(c => c.error)
        ? 'failed'
        : 'compared';
  } else status = completed ? 'done' : 'draft';
  const changes = review?.changes.filter(
    c => !applied || c.status === 'applied'
  );
  const touchedFiles =
    changes?.map(c => getOperationTargetPath(c.operation)) ??
    comparisonFiles({ submittedComparison: comparison }).map(f => f.path);
  // Before review the counts describe the first proposal, never a sum of
  // overlapping alternatives. Once staged, count only the selected operations.
  const baseline = comparison?.slots.find(c => c.analysis);
  const analysis = baseline?.analysis;
  let addedLines = analysis?.totalAddedLines ?? 0,
    removedLines = analysis?.totalRemovedLines ?? 0;
  if (changes && review) {
    const originals = new Map(review.originals);
    addedLines = removedLines = 0;
    for (const c of changes) {
      const op = c.operation,
        info = telemetry(op);
      if (info) {
        addedLines += info.addedLines;
        removedLines += info.removedLines;
        continue;
      }
      if (op.type === 'move') continue;
      const before = (originals.get(c.id) ?? '').split('\n'),
        after = (op.type === 'delete' ? '' : op.content).split('\n');
      const counts = new Map<string, number>();
      for (const line of before) counts.set(line, (counts.get(line) ?? 0) + 1);
      let matches = 0;
      for (const line of after) {
        const n = counts.get(line) ?? 0;
        if (n) {
          matches++;
          counts.set(line, n - 1);
        }
      }
      addedLines += after.length - matches;
      removedLines += before.length - matches;
    }
  }
  const summary =
    status === 'compared'
      ? comparison!.slots.length +
        ' proposals · ' +
        touchedFiles.length +
        ' files' +
        (baseline ? ' · ' + baseline.name : '')
      : status === 'applied'
        ? 'Applied ' +
          touchedFiles.length +
          ' file' +
          (touchedFiles.length === 1 ? '' : 's')
        : status;
  return {
    ...round,
    instructions: comparison?.taskText ?? m.instructions,
    mode: comparison ? 'compare' : m.taskMode,
    status,
    summary,
    touchedFiles,
    addedLines,
    removedLines,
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
    !completed &&
    !result &&
    keys.every(k => state[k] === s[k]) &&
    (['applied', 'done', 'failed'].includes(before.status) ||
      before.instructions ===
        (m.submittedComparison?.taskText ?? m.instructions))
  )
    return s;
  const round =
    m.review &&
    m.review.changes === s.review?.changes &&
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
    let next = snapshot(
      m,
      s,
      msg._tag === 'ReviewFinished' && !m.review ? s.review : null,
      result
    );
    if (next !== s) {
      const background = s.id !== previous.activeThreadId;
      const finished =
        !!result ||
        msg._tag === 'AcpDone' ||
        msg._tag === 'ReviewReady' ||
        msg._tag === 'AnalysisFailed' ||
        (msg._tag === 'Analyzed' && !working(next));
      const resume =
        working(next) ||
        (!s.reviewBusy && m.reviewBusy) ||
        (!s.review && m.review) ||
        (m.submittedComparison &&
          s.submittedComparison?.generation !==
            m.submittedComparison.generation) ||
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
export function restoreThreads(
  t: Transition,
  project: Project,
  trees: AppModel['worktrees']
) {
  const m = t.model,
    root = m.rootPath;
  const current =
    trees.find(w => w.path === root) ?? localTree(root, 'Local folder');
  const worktrees = trees.some(w => w.path === root)
    ? trees
    : [current, ...trees];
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
      branch: w?.branch ?? s.branch,
      isManagedWorktree: !!w?.isManaged && !w.isMain,
      content: '',
      context: [],
      media: null,
      preparing: null,
      preparingComparison: null,
      runs: [],
      reviewBusy: false,
      reviewError: '',
      terminalInput: '',
      terminalCommand: '',
      terminalOutput: '',
      harness: null,
      pendingVerification: null,
      rounds: s.rounds.map(r =>
        r.status === 'running'
          ? { ...r, status: 'draft', summary: 'Interrupted' }
          : r
      ),
      submittedComparison: s.submittedComparison && {
        ...s.submittedComparison,
        slots: s.submittedComparison.slots.map(c =>
          c.isStreaming || c.isAnalyzing
            ? {
                ...c,
                isStreaming: false,
                isAnalyzing: false,
                error: 'Interrupted',
              }
            : c
        ),
      },
    };
    return [session];
  });
  if (!threads.some(s => worktrees.some(w => w.path === s.worktreePath)))
    threads.push(
      makeThread(
        threads.length ? { ...initialModel(), rootPath: root } : m,
        current
      )
    );
  const thread =
    threads.find(
      s =>
        s.id === project.activeThreadId &&
        worktrees.some(w => w.path === s.worktreePath)
    ) ?? threads.find(s => worktrees.some(w => w.path === s.worktreePath))!;
  t.patch({
    projectRoot: root,
    threads,
    worktrees,
    activeThreadId: thread.id,
    ...hydrate(m, thread),
  });
}
export function hydrate(m: AppModel, s: ThreadSession) {
  const sample = isDemoPath(s.projectRoot);
  return {
    ...workingState(s),
    rootPath: sample ? s.projectRoot : s.worktreePath,
    ...(!m.legacyClipboardEnabled && s.taskMode === 'clipboard'
      ? {
          taskMode: s.lastEditTaskMode,
          legacy: '',
          composerMode: 'edit' as const,
        }
      : {}),
    panel: 'compose' as const,
    modal: null,
    drawer: null,
    menu: null,
    confirmation: null,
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
function activate(t: Transition, s: ThreadSession) {
  const m = t.model,
    changed = m.rootPath !== s.worktreePath && !isDemoPath(m.rootPath);
  const outgoing = activeThread(m);
  if (outgoing) {
    const saved = snapshot(m, outgoing);
    if (saved !== outgoing)
      t.patch({
        threads: m.threads.map(item => (item === outgoing ? saved : item)),
      });
  }
  t.patch({ ...hydrate(m, s), activeThreadId: s.id, threadFilter: '' });
  if (changed) {
    t.patch({
      fileTree: null,
      files: [],
      content: '',
      media: null,
      context: [],
      gitStatus: null,
      workspaceVersion: m.serial,
      constellation: null,
      archaeology: null,
      evo: null,
      evoText: '',
      evoPath: null,
      evoVersion: m.serial,
      starPath: null,
      probes: [],
      probing: [],
    });
    t.send(M.RefreshFiles());
    t.issue(
      cmd.DetectVerify.make({ rootPath: s.worktreePath, version: m.serial })
    );
  } else if (
    !isDemoPath(m.rootPath) ||
    s.context.length !== s.selectedFilePaths.length ||
    (s.activeFilePath && !s.content)
  ) {
    if (s.selectedFilePaths.length || s.activeFilePath)
      t.send(M.ReloadThreadFiles());
  }
}
export function removable(m: AppModel, s: ThreadSession) {
  return (
    s.isManagedWorktree &&
    s.worktreePath !== s.projectRoot &&
    m.worktrees.some(
      w => w.path === s.worktreePath && w.isManaged && !w.isMain && !w.isLocked
    ) &&
    !m.threads.some(x => x.id !== s.id && x.worktreePath === s.worktreePath)
  );
}
function removeSession(t: Transition, s: ThreadSession, removed: boolean) {
  const m = t.model,
    threads = m.threads.filter(x => x.id !== s.id);
  if (!threads.length)
    threads.push(
      makeThread(
        {
          ...initialModel(),
          rootPath: projectPath(m),
          autoVerify: !isDemoPath(m.rootPath),
        },
        m.worktrees.find(w => w.path === projectPath(m)) ??
          localTree(projectPath(m))
      )
    );
  t.patch({
    threads,
    modal: null,
    threadTarget: null,
    worktreeBusy: false,
    forceRequired: false,
    worktreeError: '',
    worktrees: removed
      ? m.worktrees.filter(w => w.path !== s.worktreePath)
      : m.worktrees,
  });
  if (s.id === m.activeThreadId)
    activate(
      t,
      threads.find(x => x.worktreePath === s.worktreePath) ?? threads[0]
    );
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
      (m.review ||
        m.threads.some(
          s => s.worktreePath === m.rootPath && (s.review || s.reviewBusy)
        ))
    ) {
      warn(
        'Finish or revert the active review on this worktree before switching worktrees.'
      );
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
  if (msg._tag === 'WorktreeCreated' && m.worktreeBusy) {
    patch({ worktreeBusy: false, worktrees: [...m.worktrees, msg.worktree] });
    if (!switching(msg.worktree.path)) return patch({ modal: null });
    return add(msg.worktree, msg.worktree.branch ?? 'New thread');
  }
  if (
    msg._tag === 'WorktreeRemoved' &&
    m.worktreeBusy &&
    msg.id === m.threadTarget
  ) {
    const s = m.threads.find(x => x.id === msg.id);
    if (s) removeSession(t, s, true);
    return;
  }
  switch (msg._tag) {
    case 'PinThread':
    case 'SettleThread':
    case 'ArchiveThread':
    case 'MarkThreadUnread': {
      const s = m.threads.find(x => x.id === msg.id);
      if (!s) return;
      const state = s === active ? m : s;
      if (
        msg._tag === 'ArchiveThread' &&
        msg.archived &&
        (state.review || state.reviewBusy || working(state))
      )
        return warn('Finish the active turn or review before archiving.');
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
      return;
    }
  }
  if (
    m.worktreeBusy ||
    m.loading ||
    m.terminalBusy ||
    m.preparing ||
    m.reviewBusy
  )
    return warn('Wait for the current operation to finish.');
  switch (msg._tag) {
    case 'SelectThread': {
      const s = m.threads.find(x => x.id === msg.id);
      if (!s || !switching(s.worktreePath)) break;
      if (!m.worktrees.some(w => w.path === s.worktreePath))
        return warn('This worktree is no longer available.');
      if (s.unread)
        patch({
          threads: m.threads.map(x => (x === s ? { ...x, unread: false } : x)),
        });
      if (s === active) return patch({ drawer: null });
      activate(t, s);
      break;
    }
    case 'NewThreadInWorktree':
    case 'NewThread': {
      const w = m.worktrees.find(
        w =>
          w.path ===
          (msg._tag === 'NewThreadInWorktree'
            ? msg.worktreePath
            : active.worktreePath)
      );
      if (w && !w.isBare && !w.prunable && switching(w.path)) add(w);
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
      if (
        s.review ||
        s.reviewBusy ||
        s.runs.length ||
        s.submittedComparison?.slots.some(c => c.isAnalyzing)
      )
        return warn('Finish the run or review before deleting this thread.');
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
      if (msg.removeWorktree && !sample) {
        if (
          msg.force &&
          !(
            m.threadTarget === s.id &&
            m.forceRequired &&
            m.modal === 'deleteThread'
          )
        )
          return warn('Try normal removal first.');
        patch({
          threadTarget: s.id,
          modal: 'deleteThread',
          worktreeBusy: true,
          worktreeError: '',
        });
        issue(
          cmd.RemoveWorktree.make({
            repoPath: projectPath(m),
            id: s.id,
            worktreePath: s.worktreePath,
            force: !!msg.force,
          })
        );
      } else removeSession(t, s, !!msg.removeWorktree);
      break;
    }
    case 'StartNewRound': {
      if (m.review || !isIdle(m))
        return warn('Finish the run or review first.');
      const round = newRound(active.rounds.length + 1, m.taskMode);
      patch({
        threads: m.threads.map(s =>
          s === active
            ? {
                ...s,
                updatedAt: Date.now(),
                settled: false,
                archived: false,
                rounds: [...s.rounds, round],
                activeRoundId: round.id,
              }
            : s
        ),
        threadFilterMode: 'active',
        view: 'workspace',
        panel: 'compose',
        specCollapsed: false,
        instructions: '',
        legacy: '',
        submittedComparison: null,
        arenaComparePath: null,
        arenaCompareModels: null,
        single: idle,
        singleLabel: '',
        harness: null,
        pendingVerification: null,
        reviewError: '',
        contestants: m.contestants.map(c => ({
          ...contestant(c.id, c.name),
          acpAgentId: c.acpAgentId,
          acpModelId: c.acpModelId,
        })),
      });
      break;
    }
  }
}

// ACP runs are keyed by run id, analysis by submission revision. Neither is
// tied to the foreground root. Staging a background result also carries its owner.
export function eventOwner(m: AppModel, msg: AppMessage) {
  switch (msg._tag) {
    case 'AcpChunk':
    case 'AcpDone':
    case 'HarnessProgressed':
    case 'HarnessDone':
      return m.threads.find(s => s.runs.some(r => r.id === msg.id))?.id;
    case 'Analyzed':
    case 'AnalysisFailed':
      return m.threads.find(s =>
        s.submittedComparison?.slots.some(
          c => c.id === msg.id && c.isAnalyzing && c.revision === msg.revision
        )
      )?.id;
    case 'ReviewReady':
    case 'Failed':
      return msg.owner;
  }
}
