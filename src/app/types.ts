import { Effect, Schema as S } from 'effect';
import { UiSchema } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import type {
  AcpAgentConfig,
  AcpDiscoveredAgent,
  AcpProbeResult,
  ChangeOperation,
  CheckOutcome,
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
  'preview',
  'worktree',
  'thread',
  'deleteThread',
  'context',
]);
const TaskMode = S.Literals(['clipboard', 'single', 'ask']);
const Mode = S.Literals(['edit', 'qa']);
const Format = S.Literals(['whole', 'diff', 'unified']);
const Lens = S.Literals(['gravity', 'hotspots', 'ghosts']);
const Action = S.Literals(['single', 'copy', 'preview', 'harness']);
const Panel = S.Literals(['compose', 'history']);
const Menu = S.Literals([
  'studio',
  'spells',
  'recent',
  'actions',
  'threads',
  'change',
  'run',
]);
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
const Change = dto<ReviewChange>('id', 'status', 'operation');
export const ReviewItems = S.Array(
  S.Struct({ operation: dto<ChangeOperation>('type'), sourceModel: str })
);
export const Poster = dto<TarotPosterInput>(
  'repoName',
  'cards',
  'commitsScanned'
);
const Outcome = dto<CheckOutcome>('passed', 'elapsedMs', 'cancelled');
const TerminalTab = S.Literals(['shell', 'check']);
export type TerminalTab = typeof TerminalTab.Type;
/** One interactive shell per folder. The terminal itself lives outside the model. */
const Shell = S.Struct({
  id: str,
  cwd: str,
  state: S.Literals(['starting', 'running', 'exited']),
  exitCode: S.NullOr(num),
});
export type ShellState = typeof Shell.Type;
/** The one non-TTY check in flight. `trial` applies the change, checks, then puts it back. */
const CheckRun = S.Struct({
  runId: str,
  rootPath: str,
  command: str,
  kind: S.Literals(['review', 'trial']),
  owner: str,
  /** A file outside the change was edited during a trial. Its verdict starts out of date. */
  spoiled: S.optionalKey(bool),
});
export type CheckRun = typeof CheckRun.Type;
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
  terminalOpen: bool,
  terminalHeight: num,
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
});
const PackedFile = S.Struct({ path: str, mode: str });
// Closed-loop runs carry their check settings; plain ACP runs omit them.
const HarnessSpec = S.Struct({
  verifyCmd: str,
  autoVerify: bool,
  maxTurns: num,
  settings: Ignore,
});
const HarnessStage = S.Literals([
  'pack',
  'patch',
  'verify',
  'done',
  'empty',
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
  /** Files the harness packed for the agent, as sent by `Packed`. */
  packed: S.Array(PackedFile),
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
  /** True when the loop executed a check. False means the result is unchecked. */
  checked: S.optionalKey(bool),
  /** Files in the folder changed after this verdict. */
  stale: S.optionalKey(bool),
  /** No longer written or read. Saved projects may still carry it. */
  settledAt: S.optionalKey(num),
  /** Files the harness read for this run, kept with the change. */
  packed: S.optionalKey(S.Array(PackedFile)),
  maxTurns: S.optionalKey(num),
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
export const Confirmation = UiSchema.TaggedEnum({
  ReplaceInstructions: { path: str, instructions: str, mode: Mode },
  Discard: {},
});
/** A check the user ran on the folder. `passed` requires a typed exit code 0. */
export const ReviewCheck = S.Struct({
  command: str,
  runId: str,
  state: S.Literals(['running', 'passed', 'failed', 'unknown']),
  exitCode: S.NullOr(num),
  elapsedMs: num,
  timedOut: S.optionalKey(bool),
  /** Applied change ids when the check started, to detect a stale result. */
  appliedIds: S.Array(str),
  /** True once any file mutation or external disk change occurred after this check. */
  invalidated: S.optionalKey(bool),
});
export type ReviewCheck = typeof ReviewCheck.Type;
export const ReviewSession = S.Struct({
  origin: S.Literals(['task']),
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
  editFormat: Format,
  selectedAgentId: str,
  selectedModelId: str,
  review: S.NullOr(ReviewSession),
  activeFilePath: maybe,
  view: ViewMode,
  legacy: str,
  single: Frame,
  singleLabel: str,
  verifyCmd: str,
  autoVerify: bool,
  maxTurns: num,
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
  runs: S.Array(Run),
  harness: S.NullOr(HarnessProgress),
  pendingVerification: S.NullOr(HarnessVerification),
  reviewBusy: bool,
  reviewError: str,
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
  terminalTab: TerminalTab,
  shells: S.Array(Shell),
  checkRun: S.NullOr(CheckRun),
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
  taskMode: TaskMode,
  drawer: S.NullOr(
    S.Literals(['file', 'files', 'related', 'threads', 'inspector'])
  ),
  confirmation: S.NullOr(Confirmation),
  paneWidth: num,
  savedTheme: S.NullOr(ThemeName),
  savedDark: S.NullOr(bool),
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
  /** Run again on a staged change: discard it first, then start the run. */
  rerunAfterDiscard: S.optionalKey(bool),
  fileLoading: S.optionalKey(bool),
  evoLoading: S.optionalKey(bool),
  evoVersion: S.optionalKey(num),
});
export type AppModel = typeof AppModel.Type;
const request = { version: num };
const id = { id: str };
const file = { path: str };
export const AppMessage = UiSchema.TaggedEnum({
  Initialized: { rootPath: maybe, preferences: Preferences },
  ToggleLeftRail: {},
  ToggleRightRail: {},
  ResizeRail: { rail: Rail, width: num },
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
  /** `paths` are relative to the folder. Without them the edit is unknown. */
  FileChanged: { rootPath: str, paths: S.optionalKey(S.Array(str)) },
  /** `drift` lists files that differ from what the change's statuses say. */
  FolderVerified: { backupId: str, token: str, drift: S.Array(str) },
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
      'command',
    ]),
    value: str,
  },
  AddMeta: { kind: str },
  RemoveMeta: id,
  CopyPrompt: {},
  PreviewPrompt: {},
  CopyText: { text: str },
  CopyAnswer: {},
  ToggleTerminal: {},
  SetTerminalTab: { tab: TerminalTab },
  SetTerminalHeight: { height: num },
  ShellChanged: { shell: Shell },
  ShellClosed: { id: str },
  ShellEnter: { cwd: str },
  TerminalAction: {
    action: S.Literals(['clear', 'restart', 'stop', 'evict']),
  },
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
  AskQuestion: {},
  RunAgain: {},
  EditGoal: {},
  CancelAcpRun: id,
  VerifyDetected: { ...request, rootPath: str, command: maybe },
  SetVerifyCmd: { value: str },
  ResetVerifyCmd: {},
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
  StartReviewFromMarkdown: { markdown: str, sourceModel: str },
  ReviewAgentResponse: {},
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
  CheckAgain: {},
  StopCheck: {},
  CheckFinished: {
    runId: str,
    outcome: S.NullOr(Outcome),
    error: maybe,
  },
  TrialChecked: {
    runId: str,
    review: ReviewSession,
    outcome: S.NullOr(Outcome),
    error: maybe,
  },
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
