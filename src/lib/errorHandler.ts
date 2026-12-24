import { AppError } from './error';

export function errorText(error: unknown): string {
  if (error instanceof AppError && error.originalError) {
    return error.message + ' · ' + String(error.originalError);
  }
  return error instanceof Error ? error.message : String(error);
}
