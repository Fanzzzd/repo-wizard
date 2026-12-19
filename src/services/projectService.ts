import { invoke, isTauri } from '@tauri-apps/api/core';
import { getMatches } from '@tauri-apps/plugin-cli';
import { listDirectoryRecursive, deleteBackup } from './tauriApi';

export const loadFileTree = listDirectoryRecursive;
export const cleanupBackup = deleteBackup;

export async function getInitialWorkspacePath(): Promise<string | null> {
  if (!isTauri()) return null;
  const injected = (window as Window & { __RPO_WIZ_PROJECT_ROOT__?: string })
    .__RPO_WIZ_PROJECT_ROOT__;
  if (injected) return injected;
  const path = (await getMatches().catch(() => null))?.args.path?.value;
  return typeof path === 'string' && path
    ? invoke<string>('resolve_path', { path })
    : null;
}
