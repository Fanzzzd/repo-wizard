import { inertSgr } from '../state/trial';

/**
 * Output of the check of the run in progress, kept outside the model and
 * shown in a read-only terminal. The engine strips everything except numeric
 * colour codes before the text leaves it, and `inertSgr` repeats that here.
 * The verdict never comes from this text: it is the engine's receipt. Once
 * the run ends the Check tab shows the output the receipt recorded instead.
 */
const MAX_BUFFER = 512 * 1024;
type Listener = (bytes: Uint8Array | null) => void;

let chunks: Uint8Array[] = [];
let size = 0;
let current = '';
const listeners = new Set<Listener>();
const encoder = new TextEncoder();

function push(bytes: Uint8Array) {
  chunks.push(bytes);
  size += bytes.length;
  // Keep the tail: a runaway check must not grow the buffer without bound.
  while (size > MAX_BUFFER && chunks.length > 1) size -= chunks.shift()!.length;
  for (const listener of listeners) listener(bytes);
}
const terminal = (text: string) => inertSgr(text).replaceAll('\n', '\r\n');
const line = (text: string) =>
  push(encoder.encode('\x1b[2m' + terminal(text) + '\x1b[0m\r\n'));

/** Drops the kept output. Listeners get `null` and clear their screen. */
export function clear() {
  chunks = [];
  size = 0;
  for (const listener of listeners) listener(null);
}
/** The run whose check is on screen. Output of any other run is dropped. */
export const owner = () => current;

/** Replays the kept output, then follows the live stream. */
export function subscribe(listener: Listener) {
  for (const bytes of chunks) listener(bytes);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Starts a fresh transcript for `run`, under the command that produces it. */
export function begin(run: string, command: string) {
  current = run;
  clear();
  line('$ ' + command);
}

/** Appends check output as the engine streams it. */
export function write(run: string, text: string) {
  if (run === current) push(encoder.encode(terminal(text)));
}

/** Closes the transcript with the exit code, when the check produced one. */
export function end(run: string, exitCode: number | null) {
  if (run !== current) return;
  push(encoder.encode('\r\n'));
  line(exitCode === null ? 'no exit code' : 'exit ' + exitCode);
}
