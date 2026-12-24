import { Effect, Schema as S } from 'effect';
import { UiSchema } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import type {
  AcpAgentConfig,
  AcpDiscoveredAgent,
  AcpProbeResult,
  DetectedCheck,
  FileNode,
  MetaPromptDefinition,
  SummonedFile,
  TrialFile,
  TrialTask,
  ActiveStep,
  WriteTarget,
  TrialReceipt,
  WorktreeInfo,
  GitStatus,
} from '../types';

const str = S.String,
  num = S.Number,
  bool = S.Boolean,
  maybe = S.NullOr(str);
const paths = S.Array(str);
export const ViewMode = S.Literals(['workspace', 'review']);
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
  'deps',
  'meta',
  'preview',
  'worktree',
  'thread',
  'deleteThread',
  'cleanupWorktree',
  'context',
]);
const TaskMode = S.Literals(['clipboard', 'single', 'ask']);
const Mode = S.Literals(['edit', 'qa']);
const Format = S.Literals(['whole', 'diff', 'unified']);
const Action = S.Literals(['connect', 'single', 'copy', 'preview']);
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
const timeoutEdit = {
  field: S.Literals(['agentTimeoutSecs', 'checkTimeoutSecs']),
  value: str,
};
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

  'setupCommand',
  'ignoreDraft',
  'systemDraft',
  'metaName',
  'metaContent',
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
export const DeleteTaskOutcome = S.Union([
  S.Struct({ status: S.Literal('deleted'), worktreeRemoved: bool }),
  S.Struct({
    status: S.Literal('refused'),
    kind: S.Literals([
      'dirty_worktree',
      'standalone_pending',
      'unseen_pending',
      'busy',
      'worktree_locked',
      'error',
    ]),
    message: str,
    can_force: bool,
    reload_task: bool,
  }),
]);
export type DeleteTaskOutcome = typeof DeleteTaskOutcome.Type;
const Tree = dto<FileNode>('name', 'path', 'isDirectory');
const Deps = S.Array(dto<SummonedFile>('path', 'relativePath', 'score'));
export const Agent = dto<AcpAgentConfig>('id', 'name', 'command', 'args');
const Agents = S.Array(
  dto<AcpDiscoveredAgent>('id', 'name', 'command', 'args', 'available')
);
const Probe = dto<AcpProbeResult>('ok', 'models', 'agentName');
const Detected = dto<DetectedCheck>('command', 'class');
const Receipt = dto<TrialReceipt>(
  'schema',
  'run_id',
  'verdict_id',
  'verdict_sentence',
  'operations'
);
const ChangedFile = dto<TrialFile>('path', 'before', 'after');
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
/** What the engine reports while a trial runs. Never saved. */
export const TrialProgress = S.Struct({
  /** Step lines from the engine, oldest first. */
  steps: paths,
  /** The check pinned before the agent started. */
  pinned: S.NullOr(Detected),
  /** Permissions the agent is waiting on, oldest first. */
  permissions: S.Array(S.Struct({ requestId: str, title: str })),
  /** True once the check began to print. */
  checking: bool,
});
export type TrialProgress = typeof TrialProgress.Type;
export const Run = S.Struct({
  id: str,
  target: str,
  rootPath: str,
  config: Agent,
  modelId: str,
  prompt: str,
  mode: Mode,
  label: str,
  /** Empty means the engine detects the check. */
  verifyCmd: str,
  setupCommand: str,
  autoVerify: bool,
  maxTries: num,
  agentTimeoutSecs: num,
  checkTimeoutSecs: num,
  promptPermissions: bool,

  taskId: S.optionalKey(str),
  generation: S.optionalKey(num),
  source: S.optionalKey(maybe),
  operation: S.optionalKey(str),
  replayIfStale: S.optionalKey(str),
});
export type Run = typeof Run.Type;
const Frame = S.Struct({
  rawMarkdown: str,
  thought: str,
  elapsed: num,
  streamStatus: str,
});
export const Confirmation = UiSchema.TaggedEnum({
  Discard: {},
  Write: {
    target: dto<WriteTarget>(
      'taskId',
      'expectedGeneration',
      'stepId',
      'diffSha256',
      'subsetPaths'
    ),
  },
  Undo: { taskId: str, generation: num },
});
/** One trial result. The receipt is the engine's; the UI never rewrites it. */
export const ReviewSession = S.Struct({
  receipt: Receipt,
  /** Before and after text per changed file. Reloaded from the engine, never saved. */
  files: S.Array(ChangedFile),
  whole: S.optionalKey(S.Array(ChangedFile)),
  delta: S.optionalKey(S.Array(ChangedFile)),
  scope: S.optionalKey(S.Literals(['step', 'whole'])),
  usable: S.optionalKey(bool),
  /** Path of the file shown in the diff. */
  activeId: str,
  sideBySide: bool,
  error: maybe,
  /** The agent's final words, shown as plain text. */
  answer: str,
  /** A recorded sample. Its buttons act in memory and write nothing. */
  sample: S.optionalKey(bool),
  ask: S.optionalKey(str),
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
  /**
   * The word the round's open result showed in the task list. A saved task
   * keeps no result, so this speaks for it until the engine answers, and for
   * good once its worktree is gone. Absent in projects saved before it.
   */
  badge: S.optionalKey(str),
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
  setupCommand: S.optionalKey(str),
  agentTimeoutSecs: S.optionalKey(num),
  checkTimeoutSecs: S.optionalKey(num),
  autoVerify: bool,
  maxTurns: num,
  promptPermissions: S.optionalKey(bool),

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
export const TaskIndex = dto<TrialTask>(
  'id',
  'generation',
  'pointer',
  'steps',
  'folder_line'
);
const stepFields = {
  task: S.optionalKey(S.NullOr(TaskIndex)),
  viewing: S.optionalKey(maybe),
  activeStep: S.optionalKey(
    S.NullOr(dto<ActiveStep>('run_id', 'generation', 'step_id'))
  ),
  storedReview: S.optionalKey(S.NullOr(ReviewSession)),
  recordings: S.optionalKey(S.Array(ReviewSession)),
  marks: S.optionalKey(S.Record(str, str)),
};
export const ThreadSession = S.Struct({
  ...SavedThread.fields,
  ...stepFields,
  preparing: S.NullOr(Action),
  runs: S.Array(Run),
  harness: S.NullOr(TrialProgress),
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
  ...stepFields,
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
  /** Version of the folder load in flight. Older answers are dropped. */
  loadVersion: num,
  deps: Deps,
  contextBusy: bool,
  selectedOnly: bool,
  tokenSort: bool,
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
  drawer: S.NullOr(S.Literals(['file', 'files', 'threads', 'inspector'])),
  confirmation: S.NullOr(Confirmation),
  paneWidth: num,
  savedTheme: S.NullOr(ThemeName),
  savedDark: S.NullOr(bool),
  review: S.NullOr(ReviewSession),
  reviewBusy: bool,
  cliStatus: str,
  appUpdate: UiSchema.TaggedEnum({
    Idle: {},
    Checking: {},
    Current: { version: str },
    Available: { version: str },
    Installing: {},
    Failed: { message: str },
  }),
  // Trial settings. Absent keys mean defaults: check on, two tries,
  // permission prompts on, the detected check.
  verifyCmd: S.optionalKey(str),
  setupCommand: S.optionalKey(str),
  agentTimeoutSecs: S.optionalKey(num),
  checkTimeoutSecs: S.optionalKey(num),
  autoVerify: S.optionalKey(bool),
  maxTurns: S.optionalKey(num),
  promptPermissions: S.optionalKey(bool),
  /** The follow-up typed under a result. */

  harness: S.optionalKey(S.NullOr(TrialProgress)),
  /** The check the engine would pin for this folder. */
  detected: S.optionalKey(S.NullOr(Detected)),
  /** Folders whose trust notice the user acknowledged. */
  trusted: S.optionalKey(paths),
  /** The folder waiting on the trust notice before its run starts. */
  trustPrompt: S.optionalKey(maybe),
  pendingProbe: S.optionalKey(maybe),
  /** The agent whose Connect was pressed before any folder was open. */
  chosenAgent: S.optionalKey(maybe),
  trustNotice: S.optionalKey(str),
  timeoutDraft: S.optionalKey(S.NullOr(S.Struct(timeoutEdit))),
  /** A folder edit arrived while the open result was being rechecked. */
  recheck: S.optionalKey(S.Literals(['idle', 'busy', 'dirty'])),
  /** The task whose next read opens on History if it holds a set-aside step. */
  revealAside: S.optionalKey(maybe),
  fileLoading: S.optionalKey(bool),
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
  WorktreeChecked: { ...id, worktreePath: str, clean: bool },
  CleanupWorktree: id,
  WorktreeRemoved: { ...id, keepTask: S.optionalKey(bool) },
  OpenFolder: {},
  OpenProject: { rootPath: str },
  LoadedWorkspace: {
    ...request,
    rootPath: str,
    tree: Tree,
    project: S.NullOr(Project),
    worktrees: S.optionalKey(S.Array(Worktree)),
    gitStatus: S.optionalKey(S.NullOr(Status)),
    /** The folder is gone from disk, so there was no tree to read. */
    missing: S.optionalKey(bool),
  },
  RefreshFiles: {},
  ReloadThreadFiles: {},
  /** `paths` are relative to the folder. Without them the edit is unknown. */
  FileChanged: { rootPath: str, paths: S.optionalKey(S.Array(str)) },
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
  TerminalAction: {
    action: S.Literals(['clear', 'restart', 'stop', 'evict']),
  },
  CheckForUpdates: {},
  UpdateChecked: { available: bool, version: str },
  InstallUpdate: {},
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
  FollowUpDeferred: id,
  EditGoal: {},
  CancelAcpRun: id,
  CheckDetected: { rootPath: str, check: Detected },
  SetVerifyCmd: { value: str },
  ResetVerifyCmd: {},
  ToggleAutoVerify: {},
  SetMaxTurns: { value: num },
  SetTimeoutSecs: { ...timeoutEdit, editing: S.optionalKey(bool) },
  TogglePermissionPrompts: {},
  TrustChecked: { rootPath: str, trusted: bool, notice: str, run: bool },
  TrustFolder: {},
  DeclineTrust: {},
  TaskLoaded: {
    owner: str,
    task: TaskIndex,
    review: S.NullOr(ReviewSession),
    viewing: maybe,
    marks: S.Record(str, str),
    error: S.optionalKey(str),
    refresh: S.optionalKey(bool),
  },
  TaskStarted: {
    ...id,
    active: dto<ActiveStep>('run_id', 'generation', 'step_id'),
  },
  AmendmentSent: { ...id, text: str },
  ShowStep: { ...id },
  ReturnStep: {},
  UseStep: { target: maybe },
  BackOne: {},
  RedoStep: {},
  RunStep: { operation: str, source: maybe },
  ShowDiff: { step: bool, path: S.optionalKey(str) },
  WriteStep: {
    target: dto<WriteTarget>(
      'taskId',
      'expectedGeneration',
      'stepId',
      'diffSha256',
      'subsetPaths'
    ),
  },
  TrialProgressed: { ...id, progress: TrialProgress },
  PermissionAsked: { ...id, requestId: str, title: str },
  AnswerPermission: { allow: bool },
  TrialDone: {
    task: S.optionalKey(TaskIndex),
    delta: S.optionalKey(S.Array(ChangedFile)),
    ...id,
    frame: Frame,
    receipt: S.NullOr(Receipt),
    files: S.Array(ChangedFile),
    error: maybe,
  },
  Prepared: { action: Action, prompt: str, time: num },
  AcpChunk: { ...id, frame: Frame },
  SelectChange: id,
  StepReviewChange: { delta: num },
  ToggleDiff: {},
  AcceptTrial: {},
  AcceptFile: file,
  UndoTrial: {},
  DiscardTrial: {},
  RecheckTrial: {},
  TaskDeletionResult: { ...id, outcome: DeleteTaskOutcome },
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
    backgroundRead: S.optionalKey(
      S.Struct({ id: str, root: str, generation: num })
    ),
  },
});
export type AppMessage = typeof AppMessage.Type;
export type H = Html.H<AppMessage>;
export const M = AppMessage;
