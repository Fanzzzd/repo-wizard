import { Channel } from '@tauri-apps/api/core';
import * as api from '../../services/tauriApi';
import type { CheckEvent, CheckOutcome } from '../../types';

/**
 * Output of the non-TTY check runner. Bytes are kept outside the model and
 * pass through untouched to a read-only terminal. The verdict never comes
 * from this text: it is the typed `CheckOutcome`.
 */
const MAX_BUFFER = 512 * 1024;
type Listener = (bytes: Uint8Array | null) => void;

let chunks: Uint8Array[] = [];
let size = 0;
const listeners = new Set<Listener>();
const encoder = new TextEncoder();

function push(bytes: Uint8Array) {
  chunks.push(bytes);
  size += bytes.length;
  // Keep the tail: a runaway check must not grow the buffer without bound.
  while (size > MAX_BUFFER && chunks.length > 1) size -= chunks.shift()!.length;
  for (const listener of listeners) listener(bytes);
}
const line = (text: string) =>
  push(encoder.encode('\x1b[2m' + text + '\x1b[0m\r\n'));

/** Drops the kept output. Listeners get `null` and clear their screen. */
export function clear() {
  chunks = [];
  size = 0;
  for (const listener of listeners) listener(null);
}
export const hasOutput = () => size > 0;

/** Replays the kept output, then follows the live stream. */
export function subscribe(listener: Listener) {
  for (const bytes of chunks) listener(bytes);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export const seconds = (ms: number) =>
  (ms / 1000).toFixed(ms < 10_000 ? 1 : 0) + ' s';

/**
 * Runs one check with no TTY and stdin closed, the contract the harness uses,
 * so "passed" means the same thing in both places.
 */
export async function runCheck(
  runId: string,
  rootPath: string,
  command: string,
  timeoutSecs: number | null = null
): Promise<CheckOutcome> {
  clear();
  line('$ ' + command);
  const channel = new Channel<CheckEvent>();
  channel.onmessage = event => {
    if (event.type === 'output') push(Uint8Array.from(event.data));
  };
  try {
    const outcome = await api.runCheck(
      { runId, rootPath, command, timeoutSecs },
      channel
    );
    push(encoder.encode('\r\n'));
    line(
      outcome.cancelled
        ? 'stopped · no result'
        : outcome.timedOut
          ? 'timed out · no result'
          : 'exit ' +
            (outcome.exitCode ?? 'unknown') +
            ' · ' +
            seconds(outcome.elapsedMs)
    );
    return outcome;
  } catch (error) {
    line('the check could not run');
    throw error;
  } finally {
    channel.onmessage = () => {};
  }
}

export const cancelCheck = (runId: string) => api.cancelCheck(runId);
