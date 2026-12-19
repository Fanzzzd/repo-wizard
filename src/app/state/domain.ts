import type {
  AcpDiscoveredAgent,
  AcpProbeResult,
  ChangeOperation,
  FileNode,
} from '../../types';
import {
  Preferences,
  Project,
  type AppModel,
  type ArenaContestantState,
} from '../types';

export const settings: Preferences = {
  theme: 'cornflower',
  dark: true,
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
  metaPrompts: [],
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
export function contestant(id: string, name: string): ArenaContestantState {
  return {
    ...idle,
    id,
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
    contestants: [contestant('A', 'Model A'), contestant('B', 'Model B')],
    selectedWinners: [],
    arenaComparePath: null,
    arenaCompareModels: null,
    review: null,
    reviewBusy: false,
    cliStatus: 'Check CLI',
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
  const best = new Map<string, { id: string; score: number }>();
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
export function mergedOperations(m: AppModel) {
  return m.selectedWinners.flatMap(([path, id]) => {
    const row = m.contestants.find(c => c.id === id);
    const operation = row && operationFor(row, path);
    return row && operation ? [{ operation, sourceModel: row.name }] : [];
  });
}
