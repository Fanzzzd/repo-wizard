import { Effect, Schema as S } from 'effect';
import { UiSchema } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import type {
  AcpAgentConfig,
  AcpDiscoveredAgent,
  AcpProbeResult,
  ArenaAnalysis,
  ChangeOperation,
  EvoProjectSummary,
  FileNode,
  HarnessRunResult,
  MetaPromptDefinition,
  RepoArchaeology,
  RepoConstellation,
  ReviewChange,
  SummonedFile,
  WorktreeInfo,
  GitStatus,
} from '../types';
import type { TarotPosterInput } from '#lib/poster_export';

const str = S.String,
  num = S.Number,
  bool = S.Boolean,
  maybe = S.NullOr(str);
const paths = S.Array(str);
export const ViewMode = S.Literals([
  'workspace',
  'constellation',
  'tarot',
  'arena',
  'review',
]);
export type ViewMode = typeof ViewMode.Type;
export const themes = [
  'paper',
  'cornflower',
  'ember',
  'violet',
  'sage',
  'effect',
] as const;
export const ThemeName = S.Literals(themes);
export type ThemeName = typeof ThemeName.Type;
const Modal = S.Literals([
  'palette',
  'acp',
  'settings',
  'evo',
  'deps',
  'answer',
  'meta',
  'terminal',
  'preview',
  'worktree',
  'thread',
  'deleteThread',
  'context',
]);
const TaskMode = S.Literals(['clipboard', 'compare', 'single', 'ask']);
const EditTaskMode = S.Literals(['compare', 'single']);
const Mode = S.Literals(['edit', 'qa']);
const Format = S.Literals(['whole', 'diff', 'unified']);
const Lens = S.Literals(['gravity', 'hotspots', 'ghosts']);
const Action = S.Literals(['single', 'duel', 'copy', 'preview', 'harness']);
const Panel = S.Literals(['compose', 'history']);
const Menu = S.Literals(['studio', 'spells', 'recent', 'actions', 'threads']);
const Fields = S.Literals([
  'instructions',
  'threadFilter',
  'threadTitle',
  'branchName',
  'baseRef',
  'filter',
  'legacy',
  'paletteQuery',
  'customName',
  'customCommand',
  'evoFilter',
  'evoCategory',
  'ignoreDraft',
  'systemDraft',
  'metaName',
  'metaContent',
  'terminalInput',
  'terminalCommand',
  'starSearch',
]);
const Sound = S.Literals(['summon', 'cast', 'victory', 'combo', 'curse']);
export type Sound = typeof Sound.Type;
export interface ToastItem {
  readonly title: string;
  readonly type: 'success' | 'info' | 'error' | 'warning';
}

// Rust DTOs are shared with the IPC client. Keep their native object shape at the UI boundary.
const dto = <T extends object>(...keys: (keyof T)[]) =>
  S.declare(
    (v): v is T =>
      v !== null &&
      typeof v === 'object' &&
      keys.every(k => Object.hasOwn(v, k))
  );
const Tree = dto<FileNode>('name', 'path', 'isDirectory');
const Graph = dto<RepoConstellation>(
  'nodes',
  'edges',
  'totalFiles',
  'totalTokens'
);
const Archaeology = dto<RepoArchaeology>(
  'hotspots',
  'coChangePairs',
  'forgottenTombs'
);
const Evo = dto<EvoProjectSummary>('records', 'counts');
const Deps = S.Array(dto<SummonedFile>('path', 'relativePath', 'score'));
export const Agent = dto<AcpAgentConfig>('id', 'name', 'command', 'args');
const Agents = S.Array(
  dto<AcpDiscoveredAgent>('id', 'name', 'command', 'args', 'available')
);
const Probe = dto<AcpProbeResult>('ok', 'models', 'agentName');
const Analysis = dto<ArenaAnalysis>('operations', 'errors', 'warnings');
const Change = dto<ReviewChange>('id', 'status', 'operation');
export const ReviewItems = S.Array(
  S.Struct({ operation: dto<ChangeOperation>('type'), sourceModel: str })
);
export const Poster = dto<TarotPosterInput>(
  'repoName',
  'cards',
  'commitsScanned'
);
export const Ignore = S.Struct({
  respectGitignore: bool,
  customIgnorePatterns: str,
});
export const Preferences = S.Struct({
  ...Ignore.fields,
  theme: ThemeName,
  dark: bool,
  letterShortcutsEnabled: bool,
  legacyClipboardEnabled: bool,
  arcaneQuipsEnabled: bool,
  sfxEnabled: bool,
  customSystemPrompt: str,
  editFormat: Format,
  contextBudgetLimit: num,
  uShapedOrdering: bool,
  promptHistoryLimit: num,
  recentProjects: paths,
  customAcpAgents: S.Array(Agent),
  metaPrompts: S.Array(
    dto<MetaPromptDefinition>('id', 'name', 'content', 'mode', 'promptType')
  ),
});
export type Preferences = typeof Preferences.Type;
const Draft = S.Struct({
  instructions: str,
  composerMode: Mode,
  lastEditTaskMode: S.optionalKey(EditTaskMode),
  selectedFilePaths: paths,
  skeletonFilePaths: paths,
  enabledMetaPromptIds: paths,
  promptHistory: S.Array(
    S.Struct({
      id: str,
      timestamp: num,
      instructions: str,
      mode: S.optionalKey(Mode),
      format: S.optionalKey(Format),
    })
  ),
});

export const ContextFile = S.Struct({
  path: str,
  content: str,
  isSkeleton: bool,
  tokens: num,
  originalTokens: num,
});
export type ContextFile = typeof ContextFile.Type;
export const PromptInput = S.Struct({
  rootPath: str,
  fileTree: S.NullOr(Tree),
  files: S.Array(ContextFile),
  instructions: str,
  composerMode: Mode,
  customSystemPrompt: str,
  editFormat: Format,
  uShapedOrdering: bool,
  metaPrompts: Preferences.fields.metaPrompts,
  enabledMetaPromptIds: paths,
  terminalOutput: str,
});
// Closed-loop runs carry their verify settings; plain ACP runs omit them.
const HarnessSpec = S.Struct({
  verifyCmd: str,
  maxTurns: num,
  settings: Ignore,
});
const HarnessStage = S.Literals([
  'pack',
  'patch',
  'verify',
  'done',
  'failed',
  'canceled',
]);
export type HarnessStage = typeof HarnessStage.Type;
export const HarnessProgress = S.Struct({
  stage: HarnessStage,
  turn: num,
  maxTurns: num,
  files: num,
  skeletonFiles: num,
  promptTokens: num,
  skeletonTokensSaved: num,
  command: str,
  repairStage: maybe,
  diagnostic: str,
  verified: S.NullOr(bool),
});
export type HarnessProgress = typeof HarnessProgress.Type;
export const HarnessVerification = S.Struct({
  verified: bool,
  verifyCmd: str,
  verifyMs: num,
  turns: num,
  promptTokens: num,
  skeletonTokensSaved: num,
  compactOutput: str,
});
export type HarnessVerification = typeof HarnessVerification.Type;
const HarnessResult = dto<HarnessRunResult>(
  'success',
  'verified',
  'operations',
  'finalMarkdown'
);
export const Run = S.Struct({
  id: str,
  target: str,
  rootPath: str,
  config: Agent,
  modelId: str,
  prompt: str,
  mode: Mode,
  label: str,
  harness: S.optionalKey(HarnessSpec),
});
export type Run = typeof Run.Type;
const Frame = S.Struct({
  rawMarkdown: str,
  thought: str,
  elapsed: num,
  streamStatus: str,
});
export const slots = ['A', 'B', 'C', 'D'] as const;
const Slot = S.Literals(slots);
export type Slot = typeof Slot.Type;
const ArenaContestant = S.Struct({
  ...Frame.fields,
  id: Slot,
  slot: Slot,
  name: str,
  acpAgentId: str,
  acpModelId: str,
  error: maybe,
  analysis: S.NullOr(Analysis),
  isAnalyzing: bool,
  isStreaming: bool,
  revision: num,
});
export type ArenaContestantState = typeof ArenaContestant.Type;
const SubmittedComparison = S.Struct({
  generation: num,
  taskText: str,
  slots: S.Array(ArenaContestant),
  selectedWinners: S.Array(S.Tuple([str, Slot])),
});
export type SubmittedComparison = typeof SubmittedComparison.Type;
export const Confirmation = UiSchema.TaggedEnum({
  ReplaceInstructions: { path: str, instructions: str, mode: Mode },
  ReplaceComparison: {},
  ReplaceResponse: { id: Slot },
  ClearComparison: {},
  UseSource: { id: Slot },
  SuggestChoices: {},
  ReviewSelection: {},
  ApplyRemaining: {},
  RevertApplied: {},
  Finish: {},
});
/** A check the user ran from Review. `passed` requires a parsed exit code 0. */
export const ReviewCheck = S.Struct({
  command: str,
  token: str,
  state: S.Literals(['running', 'passed', 'failed', 'unknown']),
  exitCode: S.NullOr(num),
  /** Applied change ids when the check started, to detect a stale result. */
  appliedIds: S.Array(str),
  /** True once any file mutation or external disk change occurred after this check. */
  invalidated: S.optionalKey(bool),
});
export type ReviewCheck = typeof ReviewCheck.Type;
export const ReviewSession = S.Struct({
  origin: S.Literals(['compare', 'task']),
  comparisonGeneration: S.NullOr(num),
  errorChangeId: maybe,
  backupId: str,
  changes: S.Array(Change),
  activeId: str,
  combo: num,
  sideBySide: bool,
  originals: S.Array(S.Tuple([str, str])),
  error: maybe,
  harnessVerification: S.optionalKey(S.NullOr(HarnessVerification)),
  check: S.optionalKey(S.NullOr(ReviewCheck)),
});
export type ReviewSessionState = typeof ReviewSession.Type;
const Pair = S.Tuple([str, str]);
export type { WorktreeInfo } from '../types';
const Worktree = dto<WorktreeInfo>('path', 'branch', 'isManaged', 'isMain');
const Status = dto<GitStatus>('hasStagedChanges', 'hasUnstagedChanges');
export type ThreadStatus = 'working' | 'review' | 'failed' | 'done' | 'idle';
const ThreadFilterMode = S.Literals([
  'active',
  'working',
  'done',
  'settled',
  'archived',
  'all',
]);
export type ThreadFilterMode = typeof ThreadFilterMode.Type;
export const ThreadRound = S.Struct({
  id: str,
  number: num,
  instructions: str,
  mode: TaskMode,
  status: S.Literals([
    'draft',
    'running',
    'compared',
    'reviewing',
    'applied',
    'failed',
    'done',
  ]),
  summary: str,
  touchedFiles: paths,
  addedLines: num,
  removedLines: num,
});
export type ThreadRound = typeof ThreadRound.Type;
export const ThreadDraft = S.Struct({
  ...Draft.fields,
  taskMode: TaskMode,
  lastEditTaskMode: EditTaskMode,
  editFormat: Format,
  selectedAgentId: str,
  selectedModelId: str,
  contestants: S.Array(ArenaContestant),
  submittedComparison: S.NullOr(SubmittedComparison),
  arenaComparePath: maybe,
  arenaCompareModels: S.NullOr(Pair),
  review: S.NullOr(ReviewSession),
  activeFilePath: maybe,
  view: ViewMode,
  legacy: str,
  single: Frame,
  singleLabel: str,
  verifyCmd: str,
  autoVerify: bool,
  maxTurns: num,
  specCollapsed: bool,
  filter: str,
  selectedOnly: bool,
  tokenSort: bool,
  expanded: paths,
});
const defaultFalse = bool.pipe(S.withDecodingDefaultKey(Effect.succeed(false)));
const SavedThread = S.Struct({
  ...ThreadDraft.fields,
  id: str,
  title: str,
  projectRoot: str,
  worktreePath: str,
  branch: str,
  isManagedWorktree: bool,
  createdAt: num,
  updatedAt: num,
  pinned: defaultFalse,
  settled: defaultFalse,
  archived: defaultFalse,
  unread: defaultFalse,
  rounds: S.Array(ThreadRound),
  activeRoundId: str,
});
// Native runs, context buffers and progress never resume from disk.
export const ThreadSession = S.Struct({
  ...SavedThread.fields,
  preparing: S.NullOr(Action),
  preparingComparison: S.NullOr(SubmittedComparison),
  runs: S.Array(Run),
  harness: S.NullOr(HarnessProgress),
  pendingVerification: S.NullOr(HarnessVerification),
  reviewBusy: bool,
  reviewError: str,
  terminalCommand: str,
  terminalOutput: str,
  terminalInput: str,
  content: str,
  media: maybe,
  context: S.Array(ContextFile),
});
export type ThreadSession = typeof ThreadSession.Type;
export const Project = S.Struct({
  ...Draft.fields,
  threads: S.optionalKey(S.Array(SavedThread)),
  activeThreadId: S.optionalKey(maybe),
});
export type Project = typeof Project.Type;
const Rail = S.Literals(['left', 'right']);
export const AppModel = S.Struct({
  ...Preferences.fields,
  ...Draft.fields,
  threads: S.Array(ThreadSession),
  activeThreadId: maybe,
  projectRoot: str,
  worktrees: S.Array(Worktree),
  gitStatus: S.NullOr(Status),
  leftRailOpen: bool,
  rightRailOpen: bool,
  leftRailWidth: num,
  rightRailWidth: num,
  workbenchFilesOpen: bool,
  specCollapsed: bool,
  threadFilter: str,
  threadFilterMode: ThreadFilterMode,
  settledExpanded: bool,
  threadTitle: str,
  threadTarget: maybe,
  branchName: str,
  baseRef: str,
  worktreeBusy: bool,
  worktreeError: str,
  forceRequired: bool,
  view: ViewMode,
  modal: S.NullOr(Modal),
  menu: S.NullOr(Menu),
  panel: Panel,
  log: paths,
  serial: num,
  rootPath: str,
  fileTree: S.NullOr(Tree),
  files: paths,
  expanded: paths,
  filter: str,
  activeFilePath: maybe,
  content: str,
  media: maybe,
  context: S.Array(ContextFile),
  contextPending: bool,
  contextVersion: num,
  fileVersion: num,
  loading: bool,
  openingPath: S.optionalKey(str),
  openError: S.optionalKey(str),
  fileError: S.optionalKey(str),
  reviewError: S.optionalKey(str),
  workspaceVersion: num,
  graphVersion: num,
  graphLoading: S.optionalKey(bool),
  graphError: S.optionalKey(str),
  deps: Deps,
  contextBusy: bool,
  selectedOnly: bool,
  tokenSort: bool,
  constellation: S.NullOr(Graph),
  archaeology: S.NullOr(Archaeology),
  starPath: maybe,
  lens: Lens,
  starSearch: str,
  tarotSeed: num,
  evo: S.NullOr(Evo),
  evoFilter: str,
  evoCategory: str,
  evoPath: maybe,
  evoText: str,
  paletteQuery: str,
  paletteIndex: num,
  diskMatches: paths,
  customName: str,
  customCommand: str,
  ignoreDraft: str,
  systemDraft: str,
  metaName: str,
  metaContent: str,
  legacy: str,
  preview: str,
  terminalCommand: str,
  terminalInput: str,
  terminalOutput: str,
  terminalBusy: bool,
  agents: Agents,
  probes: S.Array(S.Tuple([str, Probe])),
  probing: paths,
  discovering: bool,
  selectedAgentId: str,
  selectedModelId: str,
  runs: S.Array(Run),
  preparing: S.NullOr(Action),
  single: Frame,
  singleLabel: str,
  contestants: S.Array(ArenaContestant),
  taskMode: TaskMode,
  lastEditTaskMode: EditTaskMode,
  submittedComparison: S.NullOr(SubmittedComparison),
  preparingComparison: S.NullOr(SubmittedComparison),
  drawer: S.NullOr(
    S.Literals(['run', 'file', 'files', 'related', 'threads', 'inspector'])
  ),
  confirmation: S.NullOr(Confirmation),
  paneWidth: num,
  savedTheme: S.NullOr(ThemeName),
  savedDark: S.NullOr(bool),
  arenaComparePath: maybe,
  arenaCompareModels: S.NullOr(Pair),
  review: S.NullOr(ReviewSession),
  reviewBusy: bool,
  cliStatus: str,
  // Closed-loop harness. Optional so absent keys mean defaults:
  // auto-verify on, two turns, no command until detection resolves.
  verifyCmd: S.optionalKey(str),
  autoVerify: S.optionalKey(bool),
  maxTurns: S.optionalKey(num),
  harness: S.optionalKey(S.NullOr(HarnessProgress)),
  pendingVerification: S.optionalKey(S.NullOr(HarnessVerification)),
  fileLoading: S.optionalKey(bool),
  evoLoading: S.optionalKey(bool),
  evoVersion: S.optionalKey(num),
});
export type AppModel = typeof AppModel.Type;
const request = { version: num };
const id = { id: str };
const file = { path: str };
const operation = { id: str, revision: num };
export const AppMessage = UiSchema.TaggedEnum({
  Initialized: { rootPath: maybe, preferences: Preferences },
  ToggleLeftRail: {},
  ToggleRightRail: {},
  ResizeRail: { rail: Rail, width: num },
  ToggleSpec: {},
  StartNewRound: {},
  NewThread: {},
  NewThreadInWorktree: { worktreePath: str },
  SelectThread: id,
  PinThread: { ...id, pinned: bool },
  SettleThread: { ...id, settled: bool },
  ArchiveThread: { ...id, archived: bool },
  MarkThreadUnread: id,
  SetThreadFilterMode: { mode: ThreadFilterMode },
  ResetThreadFilter: {},
  ToggleSettled: {},
  ThreadClockTick: {},
  EditThread: id,
  RenameThread: { ...id, title: str },
  DeleteThread: {
    ...id,
    removeWorktree: S.optionalKey(bool),
    force: S.optionalKey(bool),
  },
  CreateWorktreeThread: { branchName: str, baseRef: S.optionalKey(str) },
  WorktreeCreated: { worktree: Worktree },
  WorktreeRemoved: id,
  OpenFolder: {},
  OpenProject: { rootPath: str },
  LoadedWorkspace: {
    ...request,
    rootPath: str,
    tree: Tree,
    project: S.NullOr(Project),
    worktrees: S.optionalKey(S.Array(Worktree)),
    gitStatus: S.optionalKey(S.NullOr(Status)),
  },
  RefreshFiles: {},
  ReloadThreadFiles: {},
  FileChanged: { rootPath: str },
  ReadFile: file,
  FileLoaded: { ...request, content: str, media: maybe },
  EditorChanged: { content: str },
  CloseFile: {},
  SortContext: {},
  ToggleFolder: file,
  ToggleFile: file,
  ToggleFolderFiles: file,
  ToggleSkeleton: file,
  ClearSelection: {},
  ToggleSelectedOnly: {},
  AddContext: { paths, skeleton: bool },
  ContextLoaded: { ...request, files: S.Array(ContextFile), skipped: paths },
  AutoCastContext: {},
  AutoCastResult: { ...request, full: paths, skeleton: paths, terms: paths },
  SummonDeps: {},
  FoundDeps: { ...request, files: Deps },
  Optimize: { kind: str, paths },
  LoadConstellation: {},
  LoadedConstellation: { ...request, graph: Graph },
  LoadedArchaeology: { ...request, data: Archaeology },
  SetLens: { lens: Lens },
  SelectStar: { path: maybe },
  ShuffleTarot: {},
  CastTarot: { ...file, instructions: str, mode: Mode },
  ExportTarotPoster: { input: Poster },
  LoadedEvoKit: { ...request, evo: Evo },
  ReadEvo: file,
  ReadEvoResult: { ...file, text: str, version: S.optionalKey(num) },
  SetView: { view: ViewMode },
  TogglePalette: {},
  FindFile: {},
  MovePalette: { delta: num },
  SelectPalette: { index: num },
  ChoosePalette: { index: num, expected: str },
  OpenModal: { modal: Modal },
  CloseModal: {},
  Menu: { menu: S.NullOr(Menu) },
  Panel: { panel: Panel },
  SetField: { field: Fields, value: str },
  SetTheme: { theme: ThemeName },
  ToggleDark: {},
  ToggleQuips: {},
  ToggleSfx: {},
  ToggleUOrder: {},
  ToggleGitignore: {},
  SaveSettings: {},
  SetBudget: { value: num },
  SetFormat: { format: Format },
  SetMode: { mode: Mode },
  SetTaskMode: { mode: TaskMode },
  ToggleLetterShortcuts: {},
  ToggleLegacyClipboard: {},
  SetDrawer: { drawer: AppModel.fields.drawer },
  SetPaneWidth: { width: num },
  RequestConfirmation: { intent: Confirmation },
  CancelConfirmation: {},
  Confirm: {},
  ApplySpell: id,
  RestoreHistory: id,
  ClearHistory: {},
  ToggleMeta: id,
  EditMeta: {
    id: str,
    field: S.Literals([
      'name',
      'content',
      'scope',
      'ignorePatterns',
      'maxFilesPerDirectory',
      'gitType',
      'hash',
      'mode',
    ]),
    value: str,
  },
  AddMeta: { kind: str },
  ToggleExtra: { kind: S.Literals(['tree', 'git', 'terminal']) },
  RemoveMeta: id,
  CopyPrompt: {},
  PreviewPrompt: {},
  CopyText: { text: str },
  RunTerminal: {},
  TerminalChunk: { text: str, done: bool },
  TerminalSend: {},
  TerminalStop: {},
  CheckCli: {},
  InstallCli: {},
  CliResult: { status: str },
  NewWindow: {},
  CloseWindow: {},
  FilesFound: { rootPath: str, query: str, results: paths },
  DiscoverAcp: {},
  Discovered: { agents: Agents },
  ProbeAcp: id,
  ConnectAgents: {},
  Probed: { ...id, ...request, probe: Probe },
  SelectAgent: id,
  SelectModel: id,
  AddAgent: {},
  RemoveAgent: id,
  RunAcpSingle: {},
  RunAcpDuel: {},
  CancelAcpRun: id,
  VerifyDetected: { ...request, rootPath: str, command: maybe },
  SetVerifyCmd: { value: str },
  ToggleAutoVerify: {},
  SetMaxTurns: { value: num },
  HarnessProgressed: { ...id, progress: HarnessProgress },
  HarnessDone: {
    ...id,
    frame: Frame,
    result: S.NullOr(HarnessResult),
    error: maybe,
  },
  Prepared: { action: Action, prompt: str, time: num },
  AcpChunk: { ...id, frame: Frame },
  AcpDone: { ...id, frame: Frame, error: maybe },
  AddContestant: {},
  RemoveContestant: id,
  ResetArena: {},
  SetContestant: {
    ...id,
    field: S.Literals(['name', 'rawMarkdown', 'acpAgentId', 'acpModelId']),
    value: str,
  },
  AnalyzeArenaMarkdown: id,
  Analyzed: { ...operation, analysis: Analysis },
  AnalysisFailed: { ...operation, error: str },
  PickWinner: { ...file, ...operation, generation: num },
  IncludeIdentical: {},
  OpenComparisonFile: file,
  SetComparisonSide: { side: S.Literals(['left', 'right']), id: Slot },
  PickAll: id,
  AutoPick: {},
  OpenArenaCompare: { ...file, models: Pair },
  CloseArenaCompare: {},
  StartReviewFromMarkdown: { markdown: str, sourceModel: str },
  ReviewAgentResponse: {},
  StartReviewFromOps: {},
  ReviewReady: { review: ReviewSession, owner: S.optionalKey(str) },
  SelectChange: id,
  StepReviewChange: { delta: num },
  ToggleDiff: {},
  ApplyChange: id,
  RevertChange: id,
  ApplyAllChanges: {},
  ResetAllChanges: {},
  FinishReview: {},
  RunReviewCheck: {},
  ReviewUpdated: { review: ReviewSession },
  ReviewFinished: {},
  LoadDemoWorkspace: {},
  DemoWorkspaceLoaded: {
    patch: dto<Partial<AppModel>>(),
    preferences: S.optionalKey(Preferences),
  },
  Notice: { title: str },
  Failed: {
    scope: str,
    error: str,
    version: S.optionalKey(num),
    owner: S.optionalKey(str),
  },
});
export type AppMessage = typeof AppMessage.Type;
export type H = Html.H<AppMessage>;
export const M = AppMessage;
