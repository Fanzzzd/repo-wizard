const makeId = () =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : 'rw-' + Math.random().toString(36).slice(2, 11) + '-' + Date.now();

export interface FileNode {
  path: string;
  name: string;
  children?: FileNode[];
  isDirectory: boolean;
}

export type ComposerMode = 'edit' | 'qa';
type PromptMode = 'universal' | 'edit' | 'qa';
export type EditFormat = 'diff' | 'whole' | 'unified';
type ReviewStatus = 'pending' | 'applied' | 'error' | 'identical';

export type MatchStrategy =
  | 'exact'
  | 'indent_normalized'
  | 'fuzzy'
  | 'unified_diff'
  | 'rewrite'
  | 'new_file';

type CurseLevel = 'calm' | 'mild' | 'arcane' | 'cursed';

interface SuspiciousLine {
  lineNumber: number;
  preview: string;
  bits: number;
}

interface EntropyTelemetry {
  meanBits: number;
  baselineBits: number;
  zScore: number;
  curseLevel: CurseLevel;
  suspiciousLines: SuspiciousLine[];
}

export interface PatchTelemetry {
  strategy: MatchStrategy;
  confidence: number;
  hunksApplied: number;
  addedLines: number;
  removedLines: number;
  warnings: string[];
  canonicalHash?: string;
  entropy?: EntropyTelemetry;
}

export type ChangeOperation =
  | {
      type: 'modify';
      filePath: string;
      content: string;
      isNewFile: boolean;
      matchInfo?: PatchTelemetry;
    }
  | {
      type: 'rewrite';
      filePath: string;
      content: string;
      isNewFile: boolean;
      requireAbsent?: boolean;
      matchInfo?: PatchTelemetry;
    }
  | { type: 'delete'; filePath: string; expectedContent?: string }
  | { type: 'move'; fromPath: string; toPath: string };

export interface ReviewChange {
  id: string;
  operation: ChangeOperation;
  status: ReviewStatus;
  sourceModel?: string;
}

export const createReviewChange = (
  operation: ChangeOperation,
  sourceModel?: string
): ReviewChange => ({
  id: makeId(),
  operation,
  status: 'pending',
  ...(sourceModel === undefined ? {} : { sourceModel }),
});

export interface ArenaAnalysis {
  operations: ChangeOperation[];
  fileCount: number;
  totalAddedLines: number;
  totalRemovedLines: number;
  avgConfidence: number;
  fuzzyHunkFiles: number;
  warnings: string[];
  errors: string[];
}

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

export interface ConstellationNode {
  id: string;
  path: string;
  relativePath: string;
  name: string;
  group: string;
  language: string;
  tokens: number;
  fanIn: number;
  fanOut: number;
  x: number;
  y: number;
  archetype: string;
}

interface ConstellationEdge {
  source: string;
  target: string;
  weight: number;
}

export interface RepoConstellation {
  nodes: ConstellationNode[];
  edges: ConstellationEdge[];
  totalFiles: number;
  totalEdges: number;
  totalTokens: number;
  mostHauntedHub?: string;
  mostHauntedFanIn: number;
  biggestWhale?: string;
  biggestWhaleTokens: number;
  hermitCount: number;
}

interface EvoRecordSummary {
  id: string;
  kind: string;
  title: string;
  status: string;
  source?: string;
  summary?: string;
  relativePath: string;
}

export interface EvoProjectSummary {
  enabled: boolean;
  profile: string;
  counts: Record<string, number>;
  records: EvoRecordSummary[];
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

type HarnessPackMode = 'autoCast' | 'naiveFull';

interface HarnessFileInfo {
  path: string;
  mode: 'full' | 'skeleton';
  tokens: number;
  score: number;
}

export interface HarnessRunRequest {
  runId: string;
  rootPath: string;
  prompt: string;
  config: AcpAgentConfig;
  modelId: string | null;
  settings: { respectGitignore: boolean; customIgnorePatterns: string };
  packMode: HarnessPackMode;
  tokenBudget: number | null;
  maxFull: number | null;
  maxSkeleton: number | null;
  maxTurns: number | null;
  verifyCmd: string | null;
  verifyTimeoutSecs: number | null;
  autoVerify: boolean;
  keepChanges: boolean;
  keepFailed: boolean;
}

export type HarnessStreamEvent =
  | { type: 'packing'; data?: null }
  | {
      type: 'packed';
      data: {
        files: HarnessFileInfo[];
        promptTokens: number;
        skeletonTokensSaved: number;
        packMs: number;
      };
    }
  | { type: 'prompting'; data: { turn: number; maxTurns: number } }
  | { type: 'chunk'; data: string }
  | { type: 'thought'; data: string }
  | { type: 'applying'; data: { turn: number } }
  | { type: 'verifying'; data: { turn: number; command: string } }
  | {
      type: 'repairing';
      data: { turn: number; stage: string; diagnostic: string };
    }
  | { type: 'done'; data: { verified: boolean; turns: number } }
  | { type: 'failed'; data: string };

export interface HarnessRunResult {
  success: boolean;
  verified: boolean;
  applyOk: boolean;
  firstTryApplyOk: boolean;
  turns: number;
  promptTokens: number;
  totalTokens: number;
  naiveFullTokens: number;
  skeletonTokensSaved: number;
  packMs: number;
  verifyMs: number;
  wallMs: number;
  verifyCmd: string | null;
  verifyOutput: string | null;
  finalMarkdown: string;
  operations: ChangeOperation[];
  error: string | null;
}

export interface FileHotspot {
  relativePath: string;
  path: string;
  commitCount: number;
  linesAdded: number;
  linesRemoved: number;
  totalChurn: number;
  lastTouchedDaysAgo: number;
  bossName: string;
  dangerScore: number;
}

interface CoChangePair {
  fileA: string;
  fileB: string;
  coCommits: number;
  confidence: number;
}

export interface RepoArchaeology {
  isGitRepo: boolean;
  commitsScanned: number;
  hotspots: FileHotspot[];
  coChangePairs: CoChangePair[];
  forgottenTombs: FileHotspot[];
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

export interface Commit {
  hash: string;
  message: string;
  author: string;
  date: string;
}

export type CommandStreamEvent =
  | { type: 'stdout'; data: number[] }
  | { type: 'stderr'; data: number[] }
  | { type: 'error'; data: string }
  | { type: 'finish'; data: string };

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
