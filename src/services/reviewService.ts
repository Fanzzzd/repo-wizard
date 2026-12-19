import * as tauriApi from './tauriApi';
import { AppError, isFileNotFoundError } from '../lib/error';
import type { ChangeOperation, ReviewChange } from '../types';
import { createReviewChange } from '../types';

function normalizeLineEndings(s: string): string {
  return s.replace(/\r\n/g, '\n');
}

function isMissingBackupFile(error: unknown) {
  // The wrapper message contains the path. Only inspect the native cause.
  const cause = error instanceof AppError ? error.originalError : error;
  if (cause && typeof cause === 'object' && 'code' in cause)
    return cause.code === 'ENOENT' || cause.code === 'NotFound';
  return (
    isFileNotFoundError(cause) ||
    /\b(?:NotFound|not found|No such file|ENOENT)\b/i.test(String(cause))
  );
}

function assertAbsent(filePath: string, exists: boolean) {
  if (exists)
    throw new Error(`Cannot create '${filePath}': target file already exists`);
}

function assertExpectedContent(
  filePath: string,
  expected: string,
  actual: string | null
) {
  if (
    actual === null ||
    normalizeLineEndings(actual) !== normalizeLineEndings(expected)
  )
    throw new Error(
      `Cannot delete '${filePath}': file changed since patch analysis`
    );
}

export async function startReviewFromOperations(
  items: { operation: ChangeOperation; sourceModel?: string }[],
  rootPath: string
) {
  if (items.length === 0) {
    return { changes: [], backupId: null };
  }

  const initialChanges = items.map(({ operation, sourceModel }) =>
    createReviewChange(operation, sourceModel)
  );

  const filesToSnapshot = new Set<string>();
  initialChanges.forEach(({ operation }) => {
    switch (operation.type) {
      case 'modify':
      case 'rewrite':
      case 'delete':
        filesToSnapshot.add(operation.filePath);
        break;
      case 'move':
        filesToSnapshot.add(operation.fromPath);
        break;
    }
  });

  const fileList = Array.from(filesToSnapshot).filter(p => p);
  const backupId = await tauriApi.backupFiles(rootPath, fileList);

  const getBaseFileContent = (filePath: string) =>
    tauriApi.readFileFromBackup(backupId, filePath).catch((error: unknown) => {
      if (isMissingBackupFile(error)) return null;
      throw error;
    });

  try {
    const changes = await Promise.all(
      initialChanges.map(async (change): Promise<ReviewChange> => {
        const { operation } = change;
        if (operation.type === 'move') return change;
        const { filePath } = operation;
        const originalContent = await getBaseFileContent(filePath);
        if (operation.type === 'delete') {
          if (originalContent === null)
            throw new Error(
              `Cannot delete '${filePath}': target file does not exist`
            );
          if (operation.expectedContent !== undefined)
            assertExpectedContent(
              filePath,
              operation.expectedContent,
              originalContent
            );
          return change;
        }
        if (operation.type === 'rewrite' && operation.requireAbsent)
          assertAbsent(filePath, originalContent !== null);

        return {
          ...change,
          operation: { ...operation, isNewFile: originalContent === null },
          status:
            originalContent === operation.content ? 'identical' : change.status,
        };
      })
    );
    return { changes, backupId };
  } catch (error) {
    await cleanupBackup(backupId).catch(cleanupError =>
      console.warn(cleanupError)
    );
    throw error;
  }
}

export async function processAndStartReview(
  markdown: string,
  rootPath: string
) {
  const parsedOperations = await tauriApi.parseChangesFromMarkdown(
    markdown,
    rootPath
  );
  return startReviewFromOperations(
    parsedOperations.map(operation => ({ operation })),
    rootPath
  );
}

export async function applyChange(change: ReviewChange, rootPath: string) {
  const getAbsPath = (p: string) => `${rootPath}/${p}`;
  const { operation } = change;
  switch (operation.type) {
    case 'modify':
    case 'rewrite':
      if (operation.type === 'rewrite' && operation.requireAbsent) {
        await tauriApi.createFileExclusive(
          getAbsPath(operation.filePath),
          operation.content
        );
        break;
      }
      await tauriApi.writeFileContent(
        getAbsPath(operation.filePath),
        operation.content
      );
      break;
    case 'delete':
      await tauriApi.deleteFileIfMatches(
        getAbsPath(operation.filePath),
        operation.expectedContent
      );
      break;
    case 'move':
      await tauriApi.moveFile(
        getAbsPath(operation.fromPath),
        getAbsPath(operation.toPath)
      );
      break;
  }
}

export async function revertChange(
  change: ReviewChange,
  backupId: string,
  rootPath: string
) {
  const getAbsPath = (p: string) => `${rootPath}/${p}`;
  const { operation } = change;
  switch (operation.type) {
    case 'modify':
    case 'rewrite':
      if (operation.isNewFile)
        await tauriApi.deleteFile(getAbsPath(operation.filePath));
      else
        await tauriApi.revertFileFromBackup(
          rootPath,
          backupId,
          operation.filePath
        );
      break;
    case 'delete':
      await tauriApi.revertFileFromBackup(
        rootPath,
        backupId,
        operation.filePath
      );
      break;
    case 'move':
      await tauriApi.moveFile(
        getAbsPath(operation.toPath),
        getAbsPath(operation.fromPath)
      );
      break;
  }
}

export async function cleanupBackup(backupId: string) {
  return tauriApi.deleteBackup(backupId);
}
