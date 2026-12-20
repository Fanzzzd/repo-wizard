import { invoke, isTauri, Channel } from '@tauri-apps/api/core';

export const hasTauriIpc = () =>
  isTauri() ||
  (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window);
import type {
  FileNode,
  ChangeOperation,
  GitStatus,
  WorktreeInfo,
  Commit,
  GitDiffConfig,
  CheckEvent,
  CheckOutcome,
  PtyEvent,
  CliStatusResult,
  CliInstallResult,
  ArenaAnalysis,
  SummonedFile,
  SkeletonResult,
  EvoProjectSummary,
  IncantationResult,
  RepoConstellation,
  AcpAgentConfig,
  AcpDiscoveredAgent,
  AcpProbeResult,
  AcpStreamEvent,
  HarnessRunRequest,
  HarnessRunResult,
  HarnessStreamEvent,
  RepoArchaeology,
} from '../types';
import { AppError } from '../lib/error';

interface IgnoreSettings {
  respectGitignore: boolean;
  customIgnorePatterns: string;
}

export const searchFiles = (
  rootPath: string,
  query: string,
  settings: IgnoreSettings,
  limit: number
) =>
  invoke<{ path: string; isDirectory: boolean }[]>('search_files', {
    rootPath,
    query,
    settings,
    limit,
  });

export const listDirectoryRecursive = async (
  path: string,
  settings: IgnoreSettings
): Promise<FileNode> => {
  try {
    return await invoke('list_directory_recursive', { path, settings });
  } catch (err) {
    throw new AppError(`Failed to list directory: ${path}`, err);
  }
};

export const readFileAsBase64 = async (path: string): Promise<string> => {
  try {
    return await invoke('read_file_as_base64', { path });
  } catch (err) {
    throw new AppError(`Failed to read file as base64 for: ${path}`, err);
  }
};

export const readFileContent = async (path: string): Promise<string> => {
  try {
    return await invoke('read_file_content', { path });
  } catch (err) {
    throw new AppError(`Failed to read file content for: ${path}`, err);
  }
};

export const isBinaryFile = async (path: string): Promise<boolean> => {
  try {
    return await invoke('is_binary_file', { path });
  } catch (err) {
    throw new AppError(`Failed to check if file is binary: ${path}`, err);
  }
};

export const writeFileContent = async (
  path: string,
  content: string
): Promise<void> => {
  try {
    return await invoke('write_file_content', { path, content });
  } catch (err) {
    throw new AppError(`Failed to write file content for: ${path}`, err);
  }
};

export const createFileExclusive = (
  path: string,
  content: string
): Promise<void> => invoke('create_file_exclusive', { path, content });

export const deleteFileIfMatches = (
  path: string,
  expectedContent?: string
): Promise<void> =>
  invoke('delete_file_if_matches', {
    path,
    expectedContent: expectedContent ?? null,
  });

export const deleteFile = async (filePath: string): Promise<void> => {
  try {
    return await invoke('delete_file', { filePath });
  } catch (err) {
    throw new AppError(`Failed to delete file: ${filePath}`, err);
  }
};

export const moveFile = async (from: string, to: string): Promise<void> => {
  try {
    return await invoke('move_file', { from, to });
  } catch (err) {
    throw new AppError(`Failed to move file from ${from} to ${to}`, err);
  }
};

export const backupFiles = async (
  rootPath: string,
  filePaths: string[]
): Promise<string> => {
  try {
    return await invoke('backup_files', { rootPath, filePaths });
  } catch (err) {
    throw new AppError(`Failed to backup files for project: ${rootPath}`, err);
  }
};

export const revertFileFromBackup = async (
  rootPath: string,
  backupId: string,
  relativePath: string
): Promise<void> => {
  try {
    return await invoke('revert_file_from_backup', {
      rootPath,
      backupId,
      relativePath,
    });
  } catch (err) {
    throw new AppError(
      `Failed to revert file from backup: ${relativePath}`,
      err
    );
  }
};

export const readFileFromBackup = async (
  backupId: string,
  relativePath: string
): Promise<string> => {
  try {
    return await invoke('read_file_from_backup', { backupId, relativePath });
  } catch (err) {
    throw new AppError(`Failed to read file from backup: ${relativePath}`, err);
  }
};

export const deleteBackup = async (backupId: string): Promise<void> => {
  try {
    return await invoke('delete_backup', { backupId });
  } catch (err) {
    throw new AppError(`Failed to delete backup: ${backupId}`, err);
  }
};

export const getRelativePath = async (
  fullPath: string,
  rootPath: string
): Promise<string> => {
  try {
    return await invoke('get_relative_path', { fullPath, rootPath });
  } catch (err) {
    throw new AppError(`Failed to get relative path for: ${fullPath}`, err);
  }
};

export const parseChangesFromMarkdown = async (
  markdown: string,
  rootPath: string
): Promise<ChangeOperation[]> => {
  try {
    return await invoke('parse_changes_from_markdown', { markdown, rootPath });
  } catch (err) {
    throw new AppError('Failed to parse changes from markdown', err);
  }
};

export const isGitRepository = async (path: string): Promise<boolean> => {
  try {
    return await invoke('is_git_repository', { path });
  } catch (err) {
    throw new AppError(`Failed to check if path is git repo: ${path}`, err);
  }
};

export const getGitStatus = async (repoPath: string): Promise<GitStatus> => {
  try {
    return await invoke('get_git_status', { repoPath });
  } catch (err) {
    throw new AppError(`Failed to get git status for: ${repoPath}`, err);
  }
};

export const getRecentCommits = async (
  repoPath: string,
  count: number
): Promise<Commit[]> => {
  try {
    return await invoke('get_recent_commits', { repoPath, count });
  } catch (err) {
    throw new AppError(`Failed to get recent commits for: ${repoPath}`, err);
  }
};

export const getGitDiff = async (
  repoPath: string,
  config: GitDiffConfig
): Promise<string> => {
  let option: { type: string; hash?: string };
  if (config.type === 'commit') {
    if (!config.hash) {
      throw new AppError('Commit hash is required for commit diff.', null);
    }
    option = { type: 'commit', hash: config.hash };
  } else {
    option = { type: config.type };
  }

  try {
    return await invoke('get_git_diff', { repoPath, option });
  } catch (err) {
    throw new AppError(`Failed to get git diff for: ${repoPath}`, err);
  }
};

export const listWorktrees = (repoPath: string): Promise<WorktreeInfo[]> =>
  invoke('list_worktrees', { repoPath });

export const createWorktree = (
  repoPath: string,
  branchName: string,
  baseRef?: string | null
): Promise<WorktreeInfo> =>
  invoke('create_worktree', { repoPath, branchName, baseRef: baseRef ?? null });

export const removeWorktree = (
  repoPath: string,
  worktreePath: string,
  force: boolean
): Promise<void> =>
  invoke('remove_worktree', { repoPath, worktreePath, force });

/** Starts the login shell for one folder. Bytes arrive on `onEvent` untouched. */
export const startPtySession = (
  start: { sessionId: string; cwd: string; rows: number; cols: number },
  onEvent: Channel<PtyEvent>
): Promise<void> => invoke('start_pty_session', { start, onEvent });

export const resizePty = (
  sessionId: string,
  rows: number,
  cols: number
): Promise<void> => invoke('resize_pty', { sessionId, rows, cols });

export const writeToPty = (sessionId: string, data: number[]): Promise<void> =>
  invoke('write_to_pty', { sessionId, data });

/** Flow control: tells the reader how many bytes the terminal has rendered. */
export const ackPty = (sessionId: string, bytes: number): Promise<void> =>
  invoke('ack_pty', { sessionId, bytes });

export const killPty = (sessionId: string): Promise<void> =>
  invoke('kill_pty', { sessionId });

export const killAllPty = (): Promise<void> => invoke('kill_all_pty');

/** Runs one check with no TTY and stdin closed, the same contract as the harness. */
export const runCheck = (
  req: {
    runId: string;
    rootPath: string;
    command: string;
    timeoutSecs: number | null;
  },
  onEvent: Channel<CheckEvent>
): Promise<CheckOutcome> => invoke('run_check', { req, onEvent });

export const cancelCheck = (runId: string): Promise<void> =>
  invoke('cancel_check', { runId });

export const getCliStatus = async (): Promise<CliStatusResult> => {
  try {
    return await invoke('get_cli_status');
  } catch (err) {
    throw new AppError('Failed to check desktop launcher status', err);
  }
};

export const installCliShim = async (): Promise<CliInstallResult> => {
  try {
    return await invoke('install_cli_shim');
  } catch (err) {
    throw new AppError('Failed to install desktop launcher', err);
  }
};

export const startWatching = async (
  rootPath: string,
  settings: IgnoreSettings
): Promise<void> => {
  try {
    await invoke('start_watching', { rootPath, settings });
  } catch (err) {
    throw new AppError(`Failed to start watching: ${rootPath}`, err);
  }
};

export const stopWatching = async (rootPath: string): Promise<void> => {
  try {
    await invoke('stop_watching', { rootPath });
  } catch (err) {
    console.warn(new AppError(`Failed to stop watching: ${rootPath}`, err));
  }
};

export const analyzeMarkdownResponse = async (
  markdown: string,
  rootPath: string
): Promise<ArenaAnalysis> => {
  try {
    return await invoke('analyze_markdown_response', { markdown, rootPath });
  } catch (err) {
    throw new AppError('Failed to analyze markdown response', err);
  }
};

export const summonRelatedContext = async (
  rootPath: string,
  selectedPaths: string[],
  settings: IgnoreSettings,
  limit?: number
): Promise<SummonedFile[]> => {
  try {
    return await invoke('summon_related_context', {
      rootPath,
      selectedPaths,
      settings,
      limit,
    });
  } catch (err) {
    throw new AppError('Failed to find related files', err);
  }
};

export const skeletonizeFile = async (
  path: string
): Promise<SkeletonResult> => {
  try {
    return await invoke('skeletonize_file', { path });
  } catch (err) {
    throw new AppError(`Failed to outline file ${path}`, err);
  }
};

export const getEvoKitSummary = async (
  rootPath: string
): Promise<EvoProjectSummary> => {
  try {
    return await invoke('get_evokit_summary', { rootPath });
  } catch (err) {
    throw new AppError(`Failed to read EvoKit summary for: ${rootPath}`, err);
  }
};

export const castIncantationContext = async (
  rootPath: string,
  prompt: string,
  settings: IgnoreSettings,
  maxFull?: number,
  maxSkeleton?: number
): Promise<IncantationResult> => {
  try {
    return await invoke('cast_incantation_context', {
      rootPath,
      prompt,
      settings,
      maxFull,
      maxSkeleton,
    });
  } catch (err) {
    throw new AppError('Failed to find relevant files', err);
  }
};

export const getRepoConstellation = async (
  rootPath: string,
  settings: IgnoreSettings,
  maxNodes?: number
): Promise<RepoConstellation> => {
  try {
    return await invoke('get_repo_constellation', {
      rootPath,
      settings,
      maxNodes,
    });
  } catch (err) {
    throw new AppError('Failed to build dependency map', err);
  }
};

export const discoverAcpAgents = async (): Promise<AcpDiscoveredAgent[]> => {
  try {
    return await invoke('discover_acp_agents');
  } catch (err) {
    throw new AppError('Failed to discover ACP agents', err);
  }
};

export const probeAcpAgent = async (
  config: AcpAgentConfig,
  rootPath: string
): Promise<AcpProbeResult> => {
  try {
    return await invoke('probe_acp_agent', { config, rootPath });
  } catch (err) {
    throw new AppError(`Failed to probe ACP agent: ${config.name}`, err);
  }
};

export const runAcpPrompt = async (params: {
  runId: string;
  config: AcpAgentConfig;
  rootPath: string;
  prompt: string;
  modelId?: string | null;
  stagingGuard?: boolean;
  onEvent: Channel<AcpStreamEvent>;
}): Promise<string> => {
  try {
    return await invoke('run_acp_prompt', {
      runId: params.runId,
      config: params.config,
      rootPath: params.rootPath,
      prompt: params.prompt,
      modelId: params.modelId ?? null,
      stagingGuard: params.stagingGuard ?? true,
      onEvent: params.onEvent,
    });
  } catch (err) {
    throw new AppError(`ACP run failed for ${params.config.name}`, err);
  }
};

export const detectVerifyCommand = async (
  rootPath: string
): Promise<string | null> => {
  try {
    return (
      (await invoke<string | null>('detect_verify_command', { rootPath })) ??
      null
    );
  } catch (err) {
    console.warn('Failed to detect a verify command:', err);
    return null;
  }
};

// The Rust loop packs context, prompts, applies in a guarded transaction,
// verifies, and repairs. With keepChanges false the workspace is restored.
export const runHarnessLoop = async (
  req: HarnessRunRequest,
  onEvent: Channel<HarnessStreamEvent>
): Promise<HarnessRunResult> => {
  try {
    return await invoke('run_harness_loop', { req, onEvent });
  } catch (err) {
    throw new AppError(`Run & Verify failed for ${req.config.name}`, err);
  }
};

export const cancelAcpRun = async (runId: string): Promise<boolean> => {
  try {
    return await invoke('cancel_acp_run', { runId });
  } catch (err) {
    console.warn('Failed to cancel ACP run:', err);
    return false;
  }
};

export const analyzeRepoArchaeology = async (
  rootPath: string,
  maxCommits?: number
): Promise<RepoArchaeology> => {
  try {
    return await invoke('analyze_repo_archaeology', { rootPath, maxCommits });
  } catch (err) {
    throw new AppError('Failed to analyze repo git archaeology', err);
  }
};
