import { computeChangeRiskScore } from '#lib/prompt_optimizer';
import type {
  AcpDiscoveredAgent,
  MetaPromptDefinition,
  AcpProbeResult,
  ChangeOperation,
  ReviewChange,
  FileNode,
} from '../../types';
import {
  M,
  type ReviewSessionState,
  Preferences,
  Project,
  type AppModel,
} from '../types';

export const starterRules: MetaPromptDefinition[] = [
  {
    id: 'starter-tree',
    name: 'File tree',
    mode: 'universal',
    promptType: 'magic',
    magicType: 'file-tree',
    content: '{FILE_TREE_CONTENT}',
    fileTreeConfig: {
      scope: 'all',
      ignorePatterns: '',
      maxFilesPerDirectory: 35,
    },
  },
  {
    id: 'starter-reviewer',
    name: 'Code reviewer',
    mode: 'universal',
    promptType: 'meta',
    content:
      'Check the change for edge cases and explain which scenarios the tests cover.',
  },
];
export const settings: Preferences = {
  theme: 'paper',
  dark: false,
  letterShortcutsEnabled: true,
  legacyClipboardEnabled: false,
  terminalOpen: false,
  terminalHeight: 260,
  arcaneQuipsEnabled: false,
  sfxEnabled: false,
  respectGitignore: true,
  customIgnorePatterns: '.git',
  customSystemPrompt:
    'Follow existing conventions and keep changes focused. Ask for clarification when requirements are ambiguous.',
  contextBudgetLimit: 64000,
  editFormat: 'whole',
  uShapedOrdering: true,
  promptHistoryLimit: 50,
  recentProjects: [],
  customAcpAgents: [],
  metaPrompts: starterRules,
};
export const project: Project = {
  instructions: '',
  composerMode: 'edit',
  promptHistory: [],
  enabledMetaPromptIds: [],
  selectedFilePaths: [],
  skeletonFilePaths: [],
};
export const idle = {
  rawMarkdown: '',
  thought: '',
  elapsed: 0,
  streamStatus: '',
};
export function initialModel(): AppModel {
  return {
    ...settings,
    ...project,
    threads: [],
    activeThreadId: null,
    projectRoot: '',
    worktrees: [],
    gitStatus: null,
    leftRailOpen: true,
    rightRailOpen: false,
    workbenchFilesOpen: false,
    leftRailWidth: 228,
    rightRailWidth: 268,
    threadFilter: '',
    threadFilterMode: 'active',
    settledExpanded: false,
    threadTitle: '',
    threadTarget: null,
    branchName: '',
    baseRef: '',
    worktreeBusy: false,
    worktreeError: '',
    forceRequired: false,
    view: 'workspace',
    panel: 'compose',
    modal: null,
    menu: null,
    log: [],
    serial: 0,
    rootPath: '',
    fileTree: null,
    files: [],
    expanded: [],
    filter: '',
    activeFilePath: null,
    content: '',
    media: null,
    context: [],
    contextPending: false,
    contextVersion: 0,
    fileVersion: 0,
    workspaceVersion: 0,
    graphVersion: 0,
    loading: false,
    deps: [],
    contextBusy: false,
    selectedOnly: false,
    tokenSort: true,
    constellation: null,
    archaeology: null,
    starPath: null,
    lens: 'gravity',
    starSearch: '',
    tarotSeed: 0,
    evo: null,
    evoFilter: '',
    evoCategory: '',
    evoPath: null,
    evoText: '',
    paletteQuery: '',
    paletteIndex: 0,
    diskMatches: [],
    customName: '',
    customCommand: '',
    ignoreDraft: '',
    systemDraft: '',
    metaName: '',
    metaContent: '',
    legacy: '',
    preview: '',
    terminalTab: 'shell',
    shells: [],
    checkRun: null,
    agents: [],
    probes: [],
    probing: [],
    discovering: false,
    selectedAgentId: '',
    selectedModelId: '',
    runs: [],
    preparing: null,
    single: idle,
    singleLabel: '',
    taskMode: 'single',
    drawer: null,
    confirmation: null,
    paneWidth: typeof window === 'undefined' ? 0 : window.innerWidth,
    savedDark: null,
    savedTheme: null,
    review: null,
    reviewBusy: false,
    cliStatus: '',
  };
}
export const basename = (path: string) =>
  path.split(/[\\/]/).filter(Boolean).pop() ?? path;
export const relative = (m: Pick<AppModel, 'rootPath'>, path: string) =>
  (m.rootPath && path.startsWith(m.rootPath)
    ? path.slice(m.rootPath.length).replace(/^[\\/]/, '')
    : path
  ).replaceAll('\\', '/');
export const listFiles = (tree: FileNode): string[] =>
  tree.isDirectory ? (tree.children?.flatMap(listFiles) ?? []) : [tree.path];
export const ignore = (m: AppModel) => ({
  respectGitignore: m.respectGitignore,
  customIgnorePatterns: m.customIgnorePatterns,
});
export const toggle = (xs: readonly string[], key: string) =>
  xs.includes(key) ? xs.filter(x => x !== key) : [...xs, key];
export const sumTokens = (m: AppModel) =>
  m.context.reduce((a, f) => a + f.tokens, 0);
export const savings = (m: AppModel) =>
  m.context.reduce((a, f) => a + Math.max(0, f.originalTokens - f.tokens), 0);
export const unique = (xs: readonly string[]) => [...new Set(xs)];
export const allAgents = (m: AppModel): AcpDiscoveredAgent[] => [
  ...m.agents,
  ...m.customAcpAgents.map(a => ({
    ...a,
    available: true,
    source: 'custom',
    note: [a.command, ...a.args].join(' '),
  })),
];
export const getProbe = (m: AppModel, id = m.selectedAgentId) =>
  m.probes.find(([key]) => key === id)?.[1];
export function agentConfig(m: AppModel, id: string) {
  const custom = m.customAcpAgents.find(a => a.id === id);
  if (custom) return custom;
  const agent = m.agents.find(a => a.id === id);
  return agent?.available
    ? { id, name: agent.name, command: agent.command, args: agent.args }
    : null;
}
export function isNativeFastAgent(a: AcpDiscoveredAgent) {
  return (
    a.available &&
    a.source !== 'custom' &&
    !/^(npx|bunx)(\.(exe|cmd|bat))?$/i.test(basename(a.command.trim()))
  );
}
export function pickDefaultModelId(p?: AcpProbeResult) {
  if (!p?.ok) return '';
  return (
    (p.currentModel && !p.currentModel.startsWith('mlx-local/')
      ? p.currentModel
      : p.models.find(m => !m.id.startsWith('mlx-local/'))?.id) ?? ''
  );
}
export function getOperationTargetPath(op: ChangeOperation) {
  return op.type === 'move' ? op.fromPath : op.filePath;
}
const slashed = (path: string) => path.replaceAll('\\', '/');
/** Every path a staged change writes, with the folders above each one. */
export function touchedPaths(r: Pick<ReviewSessionState, 'changes'>) {
  const touched = new Set<string>();
  for (const { operation: op } of r.changes)
    for (const path of op.type === 'move'
      ? [op.fromPath, op.toPath]
      : [op.filePath]) {
      // Writing a file can create or update the folders above it.
      const parts = slashed(path).split('/');
      for (let i = 1; i <= parts.length; i++)
        touched.add(parts.slice(0, i).join('/'));
    }
  return touched;
}
/**
 * True when a watcher event names a path the change does not write. Such an
 * edit is never our own. An event without paths is unknown and counts too.
 */
export function foreignChange(
  r: Pick<ReviewSessionState, 'changes'>,
  paths: readonly string[] | undefined
) {
  if (!paths?.length) return true;
  const touched = touchedPaths(r);
  return paths.some(path => !touched.has(slashed(path)));
}
/**
 * Marks what a review claimed about the files as no longer current: a checked
 * verdict becomes out of date and a finished check is invalidated. A check
 * that is still running is marked only when `running` is set.
 */
export function outdated<R extends ReviewSessionState>(
  r: R,
  running = false
): R {
  const check =
    r.check && !r.check.invalidated && (running || r.check.state !== 'running')
      ? { ...r.check, invalidated: true }
      : r.check;
  const verdict = r.harnessVerification;
  const stale = !!verdict?.checked && !verdict.stale;
  if (check === r.check && !stale) return r;
  return {
    ...r,
    ...(check ? { check } : {}),
    ...(stale && verdict
      ? { harnessVerification: { ...verdict, stale: true } }
      : {}),
  };
}
/** Changes when any file status does, so a folder check of older statuses is dropped. */
export const statusToken = (r: Pick<ReviewSessionState, 'changes'>) =>
  r.changes.map(c => c.id + ':' + c.status).join('|');
export const telemetry = (op: ChangeOperation) =>
  op.type === 'modify' || op.type === 'rewrite' ? op.matchInfo : undefined;
/** Lines added and removed between two versions, counted as a line multiset. */
export function lineCounts(before: string, after: string) {
  const old = before.split('\n'),
    next = after.split('\n');
  const counts = new Map<string, number>();
  for (const line of old) counts.set(line, (counts.get(line) ?? 0) + 1);
  let matches = 0;
  for (const line of next) {
    const n = counts.get(line) ?? 0;
    if (n) {
      matches++;
      counts.set(line, n - 1);
    }
  }
  return {
    addedLines: next.length - matches,
    removedLines: old.length - matches,
  };
}
export const proposal = (op: ChangeOperation) =>
  op.type === 'delete'
    ? ''
    : op.type === 'move'
      ? 'MOVE ' + op.fromPath + ' TO ' + op.toPath
      : op.content;
/**
 * Edit always runs the closed loop: read, edit, check, then put the folder
 * back. Without a check command the result is reported as unchecked.
 */
export const closedLoop = (m: Pick<AppModel, 'taskMode' | 'composerMode'>) =>
  m.taskMode === 'single' && m.composerMode === 'edit';

/** A non-TTY check is running in this folder. Writes and runs wait for it. */
export const checkBusy = (
  m: Pick<AppModel, 'checkRun' | 'rootPath'>,
  rootPath = m.rootPath
) => !!m.checkRun && m.checkRun.rootPath === rootPath;

export function taskAction(m: AppModel) {
  if (m.taskMode === 'clipboard' && m.legacyClipboardEnabled)
    return { label: 'Generate & Copy Prompt', message: M.CopyPrompt() };
  return {
    label: closedLoop(m) ? 'Run' : 'Ask',
    message: M.RunAcpSingle(),
  };
}

const agentReady = (m: AppModel) =>
  !!agentConfig(m, m.selectedAgentId) && !!getProbe(m, m.selectedAgentId)?.ok;
export function canRunTask(m: AppModel) {
  return (
    !!m.rootPath &&
    m.view === 'workspace' &&
    m.taskMode !== 'clipboard' &&
    m.panel === 'compose' &&
    !m.review &&
    !m.loading &&
    isIdle(m) &&
    !!m.instructions.trim() &&
    !checkBusy(m) &&
    agentReady(m) &&
    (closedLoop(m) || (!m.contextBusy && !m.contextPending))
  );
}
export const appliedIds = (s: ReviewSessionState) =>
  s.changes.filter(c => c.status === 'applied').map(c => c.id);
/**
 * A check result in words. With nothing applied the command ran on the
 * unchanged files, so the result says nothing about the change yet.
 */
export const checkVerdict = (exitCode: number | null, applied: number) =>
  (exitCode === 0 ? 'Check passed' : 'Check failed (exit ' + exitCode + ')') +
  (applied ? '' : ' before applying');
/**
 * The check as the footer may state it. A result is stale once the applied
 * set differs from the one it ran against, and a run that ended without a
 * typed outcome is unknown, never passed.
 */
export function reviewCheckStatus(s: ReviewSessionState, running: boolean) {
  const check = s.check;
  if (!check) return null;
  const state = check.state === 'running' && !running ? 'unknown' : check.state;
  const now = appliedIds(s);
  return {
    ...check,
    state,
    stale:
      state !== 'running' &&
      (!!check.invalidated ||
        now.length !== check.appliedIds.length ||
        now.some(id => !check.appliedIds.includes(id))),
    applied: check.appliedIds.length,
    total: s.changes.length,
  };
}
export type RunReadiness = {
  kind:
    | 'ready'
    | 'detecting'
    | 'none'
    | 'connect'
    | 'connecting'
    | 'failed'
    | 'instructions'
    | 'context';
  /** The agent one Connect press will start. */
  targets: readonly string[];
  /** Label for the primary button while the run itself is blocked. */
  label: string;
  /** One line that names the blocker. Empty when the task can run. */
  hint: string;
};
const firstAgent = (m: AppModel) => {
  const available = allAgents(m).filter(a => a.available);
  return available.find(isNativeFastAgent) ?? available[0];
};
/** The agent a Connect press falls back to when none is selected. */
export const defaultAgentId = (m: AppModel) =>
  agentConfig(m, m.selectedAgentId)
    ? m.selectedAgentId
    : (firstAgent(m)?.id ?? '');
/**
 * Why the current task cannot run yet, and the one action that unblocks it.
 * Opening a folder never starts an agent, so an unprobed agent is the normal
 * first state: the run button then connects instead of sitting disabled.
 */
export function runReadiness(m: AppModel): RunReadiness {
  const base = defaultAgentId(m);
  const targets = [base].filter(Boolean);
  const state = (kind: RunReadiness['kind'], label: string, hint: string) => ({
    kind,
    targets,
    label,
    hint,
  });
  if (!base)
    return m.discovering
      ? state(
          'detecting',
          'Looking for agents…',
          'Checking this machine for ACP agents.'
        )
      : state('none', 'Set up an agent', 'No ACP agent found on this machine.');
  const name = agentConfig(m, base)?.name ?? base;
  const probe = getProbe(m, base);
  if (!probe?.ok) {
    if (m.probing.includes(base))
      return state('connecting', 'Connecting…', 'Starting ' + name + '.');
    if (probe)
      return state(
        'failed',
        'Retry ' + name,
        probe.error || name + ' did not respond.'
      );
    return state(
      'connect',
      'Connect ' + name,
      'Starts ' + name + ' locally to list models.'
    );
  }
  if (!m.instructions.trim())
    return state('instructions', '', 'Write a goal to run.');
  if (!closedLoop(m) && (m.contextBusy || m.contextPending))
    return state('context', '', 'Reading the selected files…');
  return state('ready', '', '');
}
export const isIdle = (m: AppModel) =>
  !m.runs.length && !m.preparing && !m.reviewBusy;

const ordinal = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function reviewCounts(session: ReviewSessionState) {
  const counts = { pending: 0, applied: 0, error: 0, identical: 0 };
  for (const change of session.changes) counts[change.status]++;
  return counts;
}

/** Lines a staged change adds and removes, from patch telemetry or the originals. */
export function reviewDelta(
  review: ReviewSessionState,
  changes: readonly ReviewChange[] = review.changes
) {
  const originals = new Map(review.originals);
  let addedLines = 0,
    removedLines = 0;
  for (const c of changes) {
    const op = c.operation,
      info = telemetry(op);
    if (info) {
      addedLines += info.addedLines;
      removedLines += info.removedLines;
      continue;
    }
    if (op.type === 'move') continue;
    const delta = lineCounts(
      originals.get(c.id) ?? '',
      op.type === 'delete' ? '' : op.content
    );
    addedLines += delta.addedLines;
    removedLines += delta.removedLines;
  }
  return { addedLines, removedLines };
}

export function compareReviewChanges(a: ReviewChange, b: ReviewChange) {
  return (
    computeChangeRiskScore(b) - computeChangeRiskScore(a) ||
    ordinal(
      getOperationTargetPath(a.operation).replaceAll('\\', '/'),
      getOperationTargetPath(b.operation).replaceAll('\\', '/')
    )
  );
}

export function validateReviewItems(
  items: readonly { operation: ChangeOperation }[]
) {
  if (!items.length)
    throw Error('No patch operations found. Check the response format.');
  const seen = new Set<string>();
  for (const { operation: op } of items) {
    for (const path of op.type === 'move'
      ? [op.fromPath, op.toPath]
      : [op.filePath]) {
      const target = path.replaceAll('\\', '/');
      if (
        /^[A-Za-z]:/.test(target) ||
        target.includes('\0') ||
        target.split('/').some(part => !part || part === '..' || part === '.')
      )
        throw Error('Expected a workspace-relative path · ' + path);
      if (seen.has(target))
        throw Error(
          'Multiple operations target ' + path + '. Review separately.'
        );
      seen.add(target);
    }
  }
}
