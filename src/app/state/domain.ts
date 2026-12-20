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
export const relative = (m: AppModel, path: string) =>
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
export const proposal = (op: ChangeOperation) =>
  op.type === 'delete'
    ? ''
    : op.type === 'move'
      ? 'MOVE ' + op.fromPath + ' TO ' + op.toPath
      : op.content;
export const variant = (op: ChangeOperation) =>
  op.type === 'delete'
    ? 'delete'
    : op.type === 'move'
      ? 'move:' + op.toPath
      : op.matchInfo?.canonicalHash
        ? 'hash:' + op.matchInfo.canonicalHash
        : 'content:' + op.content;
export function operationFor(c: ArenaContestantState, path: string) {
  return c.analysis?.operations.find(op => getOperationTargetPath(op) === path);
}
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

export function agentsReady(m: AppModel) {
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
export const isIdle = (m: AppModel) =>
  !m.runs.length &&
  !m.preparing &&
  !m.reviewBusy &&
  !m.submittedComparison?.slots.some(c => c.isAnalyzing || c.isStreaming);

export const ordinal = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function sameOperation(a: ChangeOperation, b: ChangeOperation) {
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
export const identical = (a: ChangeOperation, b: ChangeOperation) =>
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
