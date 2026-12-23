import { invoke, isTauri, Channel } from '@tauri-apps/api/core';

export const hasTauriIpc = () =>
  isTauri() ||
  (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window);
import type {
  FileNode,
  GitStatus,
  WorktreeInfo,
  GitDiffConfig,
  CheckEvent,
  CheckOutcome,
  PtyEvent,
  CliStatusResult,
  CliInstallResult,
  SummonedFile,
  SkeletonResult,
  IncantationResult,
  AcpAgentConfig,
  AcpDiscoveredAgent,
  AcpProbeResult,
  DetectedCheck,
  TaskEvent,
  TrialTask,
  TaskTarget,
  WriteTarget,
  TaskOutcome,
  TaskResult,
  StepFile,
  TrialRequest,
} from '../types';
import type { DeleteTaskOutcome } from '../app/types';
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

export const getGitStatus = async (repoPath: string): Promise<GitStatus> => {
  try {
    return await invoke('get_git_status', { repoPath });
  } catch (err) {
    throw new AppError(`Failed to get git status for: ${repoPath}`, err);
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

export const worktreeIsClean = (worktreePath: string): Promise<boolean> =>
  invoke('worktree_is_clean', { worktreePath });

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

export const checkForUpdates = () =>
  invoke<{
    current_version: string;
    available: boolean;
    version: string | null;
    body: string | null;
  }>('check_for_updates');

export const installUpdate = () => invoke<void>('install_update');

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

/** The pinned check the engine would run for this folder, with its evidence class. */
export const detectTrialCheck = (rootPath: string): Promise<DetectedCheck> =>
  invoke('detect_trial_check', { rootPath });

export const getFolderTrust = (rootPath: string): Promise<boolean> =>
  invoke('get_folder_trust', { rootPath });

export const acknowledgeFolderTrust = (rootPath: string): Promise<void> =>
  invoke('acknowledge_folder_trust', { rootPath });

export const trialTrustNotice = (): Promise<string> =>
  invoke('trial_trust_notice');

// The engine takes one lock per folder and refuses a second caller, even from
// this process. Calls that take the lock therefore run one after another per
// folder. Engine errors are sentences written for the user and pass through
// unwrapped.
const folderQueues = new Map<string, Promise<unknown>>();
function inFolder<T>(rootPath: string, call: () => Promise<T>): Promise<T> {
  const result = (folderQueues.get(rootPath) ?? Promise.resolve()).then(call);
  const tail = result.catch(() => undefined);
  folderQueues.set(rootPath, tail);
  void tail.then(() => {
    if (folderQueues.get(rootPath) === tail) folderQueues.delete(rootPath);
  });
  return result;
}

export const openOrCreateTask = (
  rootPath: string,
  taskId: string
): Promise<TrialTask> =>
  inFolder(rootPath, () =>
    invoke('open_or_create_task', { rootPath, taskId, forceNew: false })
  );
export const viewStep = (rootPath: string, taskId: string, stepId: string) =>
  invoke<TaskResult & { usable: boolean; stale_paths: string[] }>('view_step', {
    rootPath,
    taskId,
    stepId,
  });
export const stepFiles = (
  rootPath: string,
  taskId: string,
  fromStep: string | null,
  toStep: string
) => invoke<StepFile[]>('step_files', { rootPath, taskId, fromStep, toStep });
export const taskResult = (target: TaskTarget) =>
  invoke<TaskResult | null>('task_result', { ...target });
export const useStep = (target: TaskTarget, targetStepId: string | null) =>
  inFolder(target.rootPath, () =>
    invoke<TrialTask>('use_step', { ...target, targetStepId })
  );
export const taskAccept = (target: WriteTarget) =>
  writing(
    inFolder(target.rootPath, () =>
      invoke<TaskOutcome>('task_accept', { ...target })
    )
  );
export const taskUndoWrite = (target: TaskTarget) =>
  writing(
    inFolder(target.rootPath, () =>
      invoke<TrialTask>('task_undo_write', { ...target })
    )
  );
export const taskClearPending = (target: TaskTarget) =>
  inFolder(target.rootPath, () =>
    invoke<TrialTask>('task_clear_pending', { ...target })
  );
export const taskDelete = (
  target: Omit<TaskTarget, 'expectedGeneration'> & {
    expectedGeneration: number | null;
    repoPath: string;
    removeWorktree: boolean;
    force: boolean;
  }
) =>
  inFolder(target.rootPath, () =>
    invoke<DeleteTaskOutcome>('task_delete', { ...target })
  );
export const taskAmendStep = (
  target: TaskTarget,
  stepId: string,
  amendment: string
) => invoke<void>('task_amend_step', { ...target, stepId, amendment });
export const taskRunStep = (
  target: TaskTarget,
  req: TrialRequest,
  onEvent: Channel<TaskEvent>,
  mode = 'run',
  source: string | null = null
) => {
  const cmd =
    mode === 'retry'
      ? 'task_retry_step'
      : mode === 'replay'
        ? 'task_replay_step'
        : mode === 'check'
          ? 'task_recheck_step'
          : 'task_run_step';
  return inFolder(target.rootPath, () =>
    invoke<TaskOutcome>(cmd, {
      ...target,
      req,
      onEvent,
      ...(mode === 'check' ? { stepId: source } : { sourceStepId: source }),
    })
  );
};

export const answerTrialPermission = (
  requestId: string,
  allow: boolean
): Promise<boolean> => invoke('answer_trial_permission', { requestId, allow });

export const cancelTrial = (runId: string): Promise<boolean> =>
  invoke('cancel_trial', { runId });

// Accept and Undo write the user's folder. A closing window waits for them.
const writes = new Set<Promise<unknown>>();
function writing<T>(write: Promise<T>): Promise<T> {
  const done = write.catch(() => undefined);
  writes.add(done);
  void done.then(() => writes.delete(done));
  return write;
}
/** Resolves once no Accept or Undo is in flight. */
export const settleWrites = async () => {
  await Promise.all([...writes]);
  return true;
};
