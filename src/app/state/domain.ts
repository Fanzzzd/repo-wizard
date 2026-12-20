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
  type Slot,
  type ReviewSessionState,
  Preferences,
  Project,
  type AppModel,
  type ArenaContestantState,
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
export function contestant(
  id: Slot,
  name = 'Agent ' + id
): ArenaContestantState {
  return {
    ...idle,
    id,
    slot: id,
    name,
    acpAgentId: '',
    acpModelId: '',
    isAnalyzing: false,
    isStreaming: false,
    revision: 0,
    error: null,
    analysis: null,
  };
}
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
    rightRailOpen: true,
    workbenchFilesOpen: true,
    leftRailWidth: 228,
    rightRailWidth: 268,
    specCollapsed: false,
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
    terminalCommand: '',
    terminalInput: '',
    terminalOutput: '',
    terminalBusy: false,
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
    contestants: [contestant('A'), contestant('B')],
    taskMode: 'compare',
    lastEditTaskMode: 'compare',
    submittedComparison: null,
    preparingComparison: null,
    drawer: null,
    confirmation: null,
    paneWidth: typeof window === 'undefined' ? 0 : window.innerWidth,
    savedDark: null,
    savedTheme: null,
    arenaComparePath: null,
    arenaCompareModels: null,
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
export function bindDuel(
  rows: AppModel['contestants'],
  id: string,
  p: AcpProbeResult,
  includeEmpty = true
) {
  const models = p.models.filter(x => !x.id.startsWith('mlx-local/'));
  const preferred = [/big[\s_-]*pickle/i, /deepseek.*v4[._-]?1.*flash/i];
  const used = new Set(
    rows.filter(c => c.acpAgentId === id).map(c => c.acpModelId)
  );
  return rows.map((c, i) => {
    if (
      (!includeEmpty && !c.acpAgentId) ||
      (c.acpAgentId && c.acpAgentId !== id) ||
      c.acpModelId ||
      c.rawMarkdown ||
      c.isStreaming ||
      !p.ok
    )
      return c;
    const candidates = models.filter(x => !used.has(x.id));
    const model =
      candidates.find(x => preferred[i]?.test(x.name + ' ' + x.id)) ??
      candidates[0];
    if (!model) return c;
    used.add(model.id);
    return { ...c, acpAgentId: id, acpModelId: model.id, name: model.name };
  });
}
export function getOperationTargetPath(op: ChangeOperation) {
  return op.type === 'move' ? op.fromPath : op.filePath;
}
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
/** What one proposal adds to and removes from one file. Patch telemetry when
 * the engine reported it, else a count against the file selected in full.
 * Unknown stays unknown: no original, no number. */
export function fileDelta(
  m: Pick<AppModel, 'context' | 'rootPath'>,
  op: ChangeOperation
) {
  const info = telemetry(op);
  if (info)
    return { addedLines: info.addedLines, removedLines: info.removedLines };
  if (op.type === 'move') return undefined;
  const path = relative(m, op.filePath);
  const file = m.context.find(f => f.path === path && !f.isSkeleton);
  if (!file) return undefined;
  const delta = lineCounts(
    file.content,
    op.type === 'delete' ? '' : op.content
  );
  return delta.addedLines || delta.removedLines ? delta : undefined;
}
export const proposal = (op: ChangeOperation) =>
  op.type === 'delete'
    ? ''
    : op.type === 'move'
      ? 'MOVE ' + op.fromPath + ' TO ' + op.toPath
      : op.content;
const variant = (op: ChangeOperation) =>
  op.type === 'delete'
    ? 'delete'
    : op.type === 'move'
      ? 'move:' + op.toPath
      : op.matchInfo?.canonicalHash
        ? 'hash:' + op.matchInfo.canonicalHash
        : 'content:' + op.content;
export function computeFileConsensus(rows: AppModel['contestants']) {
  // A contestant gets at most one vote per file, even if the reply repeats an operation.
  const votes = new Map<string, Map<string, string>>();
  for (const c of rows)
    for (const op of c.analysis?.operations ?? []) {
      const path = getOperationTargetPath(op);
      const byModel = votes.get(path) ?? new Map<string, string>();
      if (!byModel.has(c.id)) byModel.set(c.id, variant(op));
      votes.set(path, byModel);
    }
  return [...votes].map(([filePath, entries]) => {
    const counts = new Map<string, number>();
    for (const hash of entries.values())
      counts.set(hash, (counts.get(hash) ?? 0) + 1);
    return {
      filePath,
      contestantIds: [...entries.keys()],
      agreeingCount: Math.max(...counts.values()),
      totalTouching: entries.size,
      isUnanimous: entries.size >= 2 && counts.size === 1,
      distinctVariants: counts.size,
    };
  });
}
export function autoPick(rows: AppModel['contestants']) {
  const best = new Map<string, { id: Slot; score: number }>();
  for (const c of rows)
    for (const op of c.analysis?.operations ?? []) {
      const path = getOperationTargetPath(op),
        t = telemetry(op);
      const bonus =
        t?.strategy === 'exact' || t?.strategy === 'unified_diff'
          ? 8
          : t?.strategy === 'indent_normalized'
            ? 3
            : 0;
      const score =
        (t?.confidence ?? 0.95) * 100 +
        bonus -
        (c.analysis?.errors.length ?? 0) * 15 -
        Math.min(20, (t ? t.addedLines + t.removedLines : 20) / 40);
      if (score > (best.get(path)?.score ?? -Infinity))
        best.set(path, { id: c.id, score });
    }
  return [...best].map(([path, c]) => [path, c.id] as const);
}
export const harnessArmed = (m: AppModel) =>
  m.taskMode === 'single' &&
  m.composerMode === 'edit' &&
  (m.autoVerify ?? true) &&
  !!m.verifyCmd?.trim();

export function taskAction(m: AppModel) {
  if (m.taskMode === 'clipboard' && m.legacyClipboardEnabled)
    return { label: 'Generate & Copy Prompt', message: M.CopyPrompt() };
  if (m.taskMode === 'compare')
    return {
      label: 'Run ' + m.contestants.length + ' agents',
      message: M.RunAcpDuel(),
    };
  return {
    label:
      m.taskMode === 'ask'
        ? 'Ask agent'
        : harnessArmed(m)
          ? 'Run & Verify'
          : 'Generate patch',
    message: M.RunAcpSingle(),
  };
}

function agentsReady(m: AppModel) {
  const ready = (id: string) => !!agentConfig(m, id) && !!getProbe(m, id)?.ok;
  if (m.taskMode !== 'compare') return ready(m.selectedAgentId);
  return (
    m.contestants.every(c => ready(c.acpAgentId)) &&
    new Set(
      m.contestants.map(c => JSON.stringify([c.acpAgentId, c.acpModelId]))
    ).size === m.contestants.length
  );
}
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
    agentsReady(m) &&
    (harnessArmed(m) || (!m.contextBusy && !m.contextPending))
  );
}
const checkMark = (token: string) => '__RW_CHECK_' + token + '_';
/**
 * The terminal reports no exit code, so a Review check prints its own. `sh`
 * keeps the line valid in every Unix login shell, and the typed echo never
 * matches because it still holds `$?` where the result holds digits.
 */
export const wrapCheckCommand = (command: string, token: string) =>
  "sh -c '" +
  command.replaceAll("'", "'\\''") +
  '; echo ' +
  checkMark(token) +
  "$?__'; exit";
export function readCheckExit(output: string, token: string) {
  const match = new RegExp(checkMark(token) + '(\\d+)__').exec(output);
  return match ? Number(match[1]) : null;
}
export const cleanCheckOutput = (
  output: string,
  check: { command: string; token: string }
) =>
  output
    .replace(wrapCheckCommand(check.command, check.token), check.command)
    .replace(new RegExp('\\r?\\n?' + checkMark(check.token) + '\\d+__'), '');
export const appliedIds = (s: ReviewSessionState) =>
  s.changes.filter(c => c.status === 'applied').map(c => c.id);
/**
 * A check result in words. With nothing applied the command ran on the
 * unpatched files, so the result says nothing about the patch yet.
 */
export const checkVerdict = (exitCode: number | null, applied: number) =>
  (exitCode === 0 ? 'Check passed' : 'Check failed (exit ' + exitCode + ')') +
  (applied ? '' : ' before applying');
/**
 * The check as the footer may state it. A result is stale once the applied
 * set differs from the one it ran against, and a run whose terminal is gone
 * without an exit code is unknown, never passed.
 */
export function reviewCheckStatus(
  s: ReviewSessionState,
  terminalBusy: boolean
) {
  const check = s.check;
  if (!check) return null;
  const state =
    check.state === 'running' && !terminalBusy ? 'unknown' : check.state;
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
    | 'models'
    | 'instructions'
    | 'context';
  /** Agents that one Connect press will start or bind. */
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
/** The agent a Connect press falls back to when a slot has none. */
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
  const compare = m.taskMode === 'compare';
  const base = defaultAgentId(m);
  const usable = (id: string) => !!agentConfig(m, id);
  const targets = unique(
    compare
      ? m.contestants.map(c => (usable(c.acpAgentId) ? c.acpAgentId : base))
      : [base]
  ).filter(Boolean);
  const state = (kind: RunReadiness['kind'], label: string, hint: string) => ({
    kind,
    targets,
    label,
    hint,
  });
  if (!targets.length)
    return m.discovering
      ? state(
          'detecting',
          'Looking for agents…',
          'Checking this machine for ACP agents.'
        )
      : state('none', 'Set up an agent', 'No ACP agent found on this machine.');
  const name = (id: string) => agentConfig(m, id)?.name ?? id;
  const pending = targets.filter(id => !getProbe(m, id)?.ok);
  const unbound = compare && m.contestants.some(c => !usable(c.acpAgentId));
  const subject = (ids: readonly string[]) => {
    const text = ids.map(name).join(' + ');
    return ids.length > 2 || text.length > 26 ? ids.length + ' agents' : text;
  };
  if (pending.some(id => m.probing.includes(id)))
    return state(
      'connecting',
      'Connecting…',
      'Starting ' + pending.map(name).join(' and ') + '.'
    );
  const failed = pending.filter(id => getProbe(m, id));
  if (failed.length)
    return state(
      'failed',
      'Retry ' + subject(pending),
      getProbe(m, failed[0]!)?.error || name(failed[0]!) + ' did not respond.'
    );
  if (pending.length || unbound) {
    const ids = pending.length ? pending : targets;
    return state(
      'connect',
      'Connect ' + subject(ids),
      'Starts ' +
        (ids.length > 1
          ? 'their local processes'
          : name(ids[0]!) + ' locally') +
        ' to list models.'
    );
  }
  if (
    compare &&
    new Set(
      m.contestants.map(c => JSON.stringify([c.acpAgentId, c.acpModelId]))
    ).size < m.contestants.length
  )
    return state('models', '', 'Pick a different model for each agent.');
  if (!m.instructions.trim())
    return state('instructions', '', 'Write task instructions to run.');
  if (!harnessArmed(m) && (m.contextBusy || m.contextPending))
    return state('context', '', 'Reading the selected files…');
  return state('ready', '', '');
}
export const isIdle = (m: AppModel) =>
  !m.runs.length &&
  !m.preparing &&
  !m.reviewBusy &&
  !m.submittedComparison?.slots.some(c => c.isAnalyzing || c.isStreaming);

const ordinal = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function sameOperation(a: ChangeOperation, b: ChangeOperation) {
  if (
    a.type !== b.type ||
    getOperationTargetPath(a) !== getOperationTargetPath(b)
  )
    return false;
  switch (a.type) {
    case 'move':
      return b.type === 'move' && a.toPath === b.toPath;
    case 'delete':
      return b.type === 'delete' && a.expectedContent === b.expectedContent;
    case 'rewrite':
      return (
        b.type === 'rewrite' &&
        a.isNewFile === b.isNewFile &&
        a.requireAbsent === b.requireAbsent
      );
    case 'modify':
      return b.type === 'modify' && a.isNewFile === b.isNewFile;
  }
}
const identical = (a: ChangeOperation, b: ChangeOperation) =>
  sameOperation(a, b) && proposal(a) === proposal(b);

const groups = ['different', 'normalized', 'single', 'identical'] as const;
export interface ComparisonFile {
  path: string;
  kind: (typeof groups)[number];
  sources: { slot: ArenaContestantState; operation: ChangeOperation }[];
  winner: Slot | null;
}
export function comparisonFiles(
  m: Pick<AppModel, 'submittedComparison'>
): ComparisonFile[] {
  const comparison = m.submittedComparison;
  if (!comparison) return [];
  const winners = new Map(comparison.selectedWinners);
  const paths = new Map<string, ComparisonFile['sources']>();
  for (const slot of comparison.slots) {
    const ops = slot.analysis?.operations ?? [];
    const duplicates = duplicateTargets(ops);
    for (const operation of ops) {
      const path = getOperationTargetPath(operation);
      if (duplicates.has(path)) continue;
      const sources = paths.get(path) ?? [];
      sources.push({ slot, operation });
      paths.set(path, sources);
    }
  }
  const files: ComparisonFile[] = [];
  for (const [path, sources] of paths) {
    const first = sources[0].operation;
    const kind =
      sources.length === 1
        ? 'single'
        : sources.every(s => identical(first, s.operation))
          ? 'identical'
          : sources.every(
                s =>
                  sameOperation(first, s.operation) &&
                  variant(first) === variant(s.operation)
              )
            ? 'normalized'
            : 'different';
    const winner =
      sources.find(s => s.slot.id === winners.get(path))?.slot.id ?? null;
    files.push({ path, kind, sources, winner });
  }
  return files.sort(
    (a, b) =>
      groups.indexOf(a.kind) - groups.indexOf(b.kind) ||
      ordinal(a.path.replaceAll('\\', '/'), b.path.replaceAll('\\', '/'))
  );
}

export function duplicateTargets(ops: readonly ChangeOperation[]) {
  const seen = new Set<string>(),
    duplicates = new Set<string>();
  for (const op of ops) {
    const path = getOperationTargetPath(op);
    if (seen.has(path)) duplicates.add(path);
    seen.add(path);
  }
  return duplicates;
}

export function resolvePair(
  file: ComparisonFile,
  requested: AppModel['arenaCompareModels'] = null
): AppModel['arenaCompareModels'] {
  const { sources } = file;
  if (sources.length < 2 || file.kind === 'identical') return null;
  if (
    requested &&
    requested[0] !== requested[1] &&
    requested.every(id => sources.some(s => s.slot.id === id))
  )
    return requested;
  const first = sources[0];
  const other =
    sources.find(s => !identical(first.operation, s.operation)) ?? sources[1];
  return [first.slot.id, other.slot.id];
}

export function validChoices(m: Pick<AppModel, 'submittedComparison'>) {
  return comparisonFiles(m).flatMap(file =>
    file.winner ? [[file.path, file.winner] as const] : []
  );
}
export function mergedOperations(m: Pick<AppModel, 'submittedComparison'>) {
  return comparisonFiles(m).flatMap(file => {
    const source = file.sources.find(s => s.slot.id === file.winner);
    return source
      ? [
          {
            operation: source.operation,
            sourceModel: source.slot.id + ' · ' + source.slot.name,
          },
        ]
      : [];
  });
}

export function reviewCounts(session: ReviewSessionState) {
  const counts = { pending: 0, applied: 0, error: 0, identical: 0 };
  for (const change of session.changes) counts[change.status]++;
  return counts;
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
