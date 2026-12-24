import { isTauri } from '@tauri-apps/api/core';
import { isDemoPath } from '#lib/demo_sentinel';
import type {
  AcpDiscoveredAgent,
  MetaPromptDefinition,
  AcpProbeResult,
  FileNode,
} from '../../types';
import { M, Preferences, Project, type AppModel } from '../types';

export const maxTimeoutSecs = 86_400;
export const validTimeout = (n: number | undefined): n is number =>
  n !== undefined && Number.isInteger(n) && n >= 1 && n <= maxTimeoutSecs;
export const taskTimeouts = (
  m: Pick<AppModel, 'agentTimeoutSecs' | 'checkTimeoutSecs'>
) => ({
  agentTimeoutSecs: validTimeout(m.agentTimeoutSecs) ? m.agentTimeoutSecs : 900,
  checkTimeoutSecs: validTimeout(m.checkTimeoutSecs) ? m.checkTimeoutSecs : 600,
});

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
/**
 * No task on screen: what a thread shows before the engine has answered for
 * its folder. Nothing of a task that was open before stays in control.
 */
export const noTask = {
  task: null,
  viewing: null,
  activeStep: null,
  storedReview: null,
  recordings: [],
  marks: {},
} satisfies Partial<AppModel>;
/**
 * The trial settings and run state of a project that was just opened. They
 * belong to a task, so none of them follows the user from another project.
 */
export const freshProject = {
  ...noTask,
  reviewError: '',
  recheck: 'idle',
  detected: null,
  timeoutDraft: null,
  verifyCmd: '',
  setupCommand: '',
  autoVerify: true,
  maxTurns: 2,
  promptPermissions: true,
  harness: null,
  ...taskTimeouts({}),
} satisfies Partial<AppModel>;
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
    leftRailWidth: 232,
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
    loadVersion: 0,
    loading: false,
    deps: [],
    contextBusy: false,
    selectedOnly: false,
    tokenSort: true,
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
    appUpdate: { _tag: 'Idle' },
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
/**
 * Edit runs the agent in a private copy and the check in a second fresh copy.
 * Ask uses the same trial with the check off, so no agent ever starts in the
 * folder itself.
 */
export const closedLoop = (m: Pick<AppModel, 'taskMode' | 'composerMode'>) =>
  m.taskMode === 'single' && m.composerMode === 'edit';

/**
 * Only the legacy Copy and Paste prompt is built from hand-picked files. An
 * agent in a trial copy reads the folder with its own tools.
 */
export const picksFiles = (
  m: Pick<AppModel, 'taskMode' | 'legacyClipboardEnabled'>
) => m.taskMode === 'clipboard' && m.legacyClipboardEnabled;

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
    agentReady(m)
  );
}
export type RunReadiness = {
  kind:
    | 'ready'
    | 'detecting'
    | 'none'
    | 'connect'
    | 'connecting'
    | 'failed'
    | 'instructions';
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
  return state('ready', '', '');
}
export const isIdle = (m: AppModel) =>
  !m.runs.length && !m.preparing && !m.reviewBusy;

export function updateDisabledReason(m: AppModel) {
  if (isDemoPath(m.rootPath) || m.review?.sample)
    return 'Updates are unavailable in the sample project.';
  if (!isTauri()) return 'Open the desktop app to check for updates.';
  if (m.appUpdate._tag === 'Checking') return 'Checking for updates…';
  if (m.appUpdate._tag === 'Installing')
    return 'Installing the update. Repo Wizard will restart…';
  return '';
}
