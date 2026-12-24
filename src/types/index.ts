export interface FileNode {
  path: string;
  name: string;
  children?: FileNode[];
  isDirectory: boolean;
}

export type ComposerMode = 'edit' | 'qa';
type PromptMode = 'universal' | 'edit' | 'qa';
export type EditFormat = 'diff' | 'whole' | 'unified';
export interface SummonedFile {
  path: string;
  relativePath: string;
  score: number;
  hopDistance: number;
  reason: string;
  estimatedTokens: number;
  skeletonTokens: number;
  language: string;
}

export interface SkeletonResult {
  filePath: string;
  skeleton: string;
  originalTokens: number;
  skeletonTokens: number;
  savingsPercent: number;
}

export interface IncantationResult {
  fullFiles: SummonedFile[];
  skeletonFiles: SummonedFile[];
  matchedTerms: string[];
}

export interface AcpAgentConfig {
  id: string;
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface AcpDiscoveredAgent {
  id: string;
  name: string;
  command: string;
  args: string[];
  available: boolean;
  source: 'builtin' | 'custom' | string;
  note: string;
}

interface AcpModelOption {
  id: string;
  name: string;
  description?: string;
}

export interface AcpProbeResult {
  ok: boolean;
  agentName: string;
  agentVersion?: string;
  protocolVersion: number;
  models: AcpModelOption[];
  currentModel?: string;
  error?: string;
}

export type AcpStreamEvent =
  | { type: 'status'; data: string }
  | { type: 'textDelta'; data: string }
  | { type: 'thoughtDelta'; data: string }
  | { type: 'done'; data: { stopReason: string; fullText: string } }
  | { type: 'error'; data: string };

/** `VerdictId` in `trial_check.rs`. Only `passed` is green. */
export type VerdictId =
  | 'passed'
  | 'passed_protected'
  | 'no_tests_ran'
  | 'non_test_check'
  | 'not_checked'
  | 'check_failed'
  | 'check_not_run'
  | 'stale'
  | 'no_change'
  | 'run_stopped'
  | 'refused'
  | 'applied';

/** `CheckClass` in `trial_check.rs`. */
export type CheckClass =
  | 'tests'
  | 'type_check'
  | 'build'
  | 'lint'
  | 'syntax'
  | 'exit_code_only'
  | 'none';

/** `DetectedCheck` in `trial_check.rs`. */
export interface DetectedCheck {
  command: string | null;
  class: CheckClass;
}

/** `Operation` in `trial_diff.rs`. */
export interface TrialOperation {
  path: string;
  kind: string;
  before_sha256: string | null;
  after_sha256: string | null;
  mode_before: number | null;
  mode_after: number | null;
  symlink_before: boolean;
  symlink_after: boolean;
}

/** `TrialReceipt` in `trial_engine.rs`. Field names are the wire names. */
export interface TrialReceipt {
  schema: string;
  run_id: string;
  verdict_id: VerdictId;
  verdict_sentence: string;
  base_commit: string | null;
  base_fingerprint: string;
  diff_sha256: string;
  operations: TrialOperation[];
  check_command: string | null;
  check_source: string;
  evidence_class: CheckClass;
  exit_code: number | null;
  tests_run: number | null;
  setup_command: string | null;
  protected_edits: string[];
  tries: number;
  max_tries: number;
  agent_timeout_secs: number;
  check_timeout_secs: number;
  agent_id: string;
  env: string;
  stale_paths: string[];
  ignored_omitted: number;
  refused_reason: string | null;
  partial: boolean;
  started_at: number;
  finished_at: number;
  rw_version: string;
  prior_verdict: VerdictId | null;
  reason: string | null;
  check_ran?: boolean;
  check_output: string;
  green: boolean;
  applied: boolean;
  apply_status: 'not_applied' | 'applied' | 'refused';
  apply_error: string | null;
  recovery_backups?: string[];
}

/** `TrialFile` in `trial_engine.rs`. Text arrives sanitized by the engine. */
export interface TrialFile {
  operation?: TrialOperation;
  path: string;
  before: string | null;
  after: string | null;
}

/** `TrialRequest` in `trial_engine.rs`. Absent keys take the engine defaults. */
export interface TrialRequest {
  runId: string;
  rootPath: string;
  config: AcpAgentConfig;
  prompt: string;
  modelId: string | null;
  verifyCmd: string | null;
  setupCommand: string | null;
  autoVerify: boolean;
  promptPermissions: boolean;
  maxTries: number;
  agentTimeoutSecs: number;
  checkTimeoutSecs: number;
}

/** `TrialEvent` in `trial_engine.rs`. */
export type TrialEvent =
  | { type: 'pinned'; data: DetectedCheck }
  | { type: 'agent'; data: AcpStreamEvent }
  | { type: 'permission'; data: { request_id: string; title: string } }
  | { type: 'check'; data: string }
  | { type: 'step'; data: string };

/** `UndoResult` in `trial_engine.rs`. */
export interface UndoResult {
  run_id: string;
  restored_files: number;
}

type PromptType = 'meta' | 'magic';
type MagicPromptType = 'file-tree' | 'git-diff' | 'terminal-command';

export interface FileTreeConfig {
  scope: 'all' | 'selected';
  maxFilesPerDirectory: number | null;
  ignorePatterns: string;
}

export interface GitDiffConfig {
  type: 'staged' | 'unstaged' | 'commit';
  hash: string | null;
}

interface TerminalCommandConfig {
  command: string;
}

export interface MetaPromptDefinition {
  id: string;
  name: string;
  content: string;
  mode: PromptMode;
  promptType: PromptType;
  magicType?: MagicPromptType;
  fileTreeConfig?: FileTreeConfig;
  gitDiffConfig?: GitDiffConfig;
  terminalCommandConfig?: TerminalCommandConfig;
}

// This is a transient type for UI, combining definition with project-specific 'enabled' status.
export interface MetaPrompt extends MetaPromptDefinition {
  enabled: boolean;
}

export interface GitStatus {
  hasStagedChanges: boolean;
  hasUnstagedChanges: boolean;
}

export interface WorktreeInfo {
  path: string;
  head: string;
  branch: string | null;
  isMain: boolean;
  isBare: boolean;
  isDetached: boolean;
  isLocked: boolean;
  prunable: boolean;
  isManaged: boolean;
}

/** `PtyEvent` in `pty_service.rs`. Shell bytes pass through without decoding. */
export type PtyEvent =
  | { type: 'data'; data: number[] }
  | { type: 'exit'; data: { code: number | null } }
  | { type: 'error'; data: string };

/** `CheckEvent` in `check_service.rs`. */
export type CheckEvent = { type: 'output'; data: number[] };

/** `CheckOutcome` in `check_service.rs`. The verdict is typed, never parsed from text. */
export interface CheckOutcome {
  passed: boolean;
  exitCode: number | null;
  elapsedMs: number;
  timedOut: boolean;
  cancelled: boolean;
  tail: string;
}

export interface CliStatusResult {
  status: 'installed' | 'not_installed' | 'error' | 'checking';
  error?: string;
}

export interface CliInstallResult {
  message: string;
}

export interface TaskStep {
  checks?: string[];
  id: string;
  run_id?: string;
  retry_of?: string | null;
  replay_of?: string | null;
  ordinal: number;
  parent: string | null;
  epoch: number;
  ask: string;
  amendments: string[];
  bundle_id: string;
  diff_sha256: string;
  verdict_at_publish: VerdictId;
  touched: { path: string; kind: string; added: number; removed: number }[];
  state: 'published' | 'running' | 'failed';
  omitted: number;
  replayed: string[];
}
export interface TrialTask {
  id: string;
  root: string;
  /** Returned once when opening a folder after an interrupted write. */
  recovery_notice?: string | null;
  generation: number;
  pointer: string | null;
  /** The waiting step an Undo outside this window set aside. */
  displaced?: string | null;
  next_ordinal: number;
  folder_line: {
    epoch: number;
    context_head: string | null;
    write_id: string | null;
    at: number | null;
    file_count: number;
  };
  steps: TaskStep[];
  redo: string[];
  last_attempt: {
    ask: string;
    reason: string | null;
    verdict_id: VerdictId;
    run_id: string;
    parent?: string | null;
    check_of?: string | null;
    retry_of?: string | null;
    replay_of?: string | null;
    replayed?: string[];
    omitted?: number;
  } | null;
  writes: { id: string; step_id: string; partial: boolean }[];
}
export interface ActiveStep {
  step_id: string;
  run_id: string;
  generation: number;
  checking: boolean;
  amendments?: string[];
}
export type TaskEvent =
  | { type: 'started'; data: ActiveStep }
  | { type: 'progress'; data: { run_id: string; event: TrialEvent } };
export interface StepFile extends TrialFile {
  added: number;
  removed: number;
  kind: string;
  operation: TrialOperation;
}
export interface TaskOutcome {
  task: TrialTask;
  receipt: TrialReceipt;
}
export interface TaskResult {
  receipt: TrialReceipt;
  files: StepFile[];
}
export interface TaskTarget {
  rootPath: string;
  taskId: string;
  expectedGeneration: number;
}
export interface WriteTarget extends TaskTarget {
  stepId: string;
  diffSha256: string;
  allowNonGreen: boolean;
  subsetPaths: readonly string[] | null;
}
