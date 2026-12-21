import { Channel, invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { readText, writeText } from '@tauri-apps/plugin-clipboard-manager';
import type { Terminal } from '@xterm/xterm';
import type { FitAddon } from '@xterm/addon-fit';
import { errorText } from '#lib/errorHandler';
import * as api from '../../services/tauriApi';
import type { PtyEvent } from '../../types';
import type { ShellState } from '../types';
import * as check from './check';
import { terminalFont, terminalTheme } from './theme';

/**
 * Terminals live here, outside the Effect model. The model holds only the
 * small `shells` list of states. Shell bytes go PTY -> xterm and back with no
 * model round trip, no decoding and no ANSI stripping.
 */
export const MAX_SHELLS = 4;
/**
 * A shell belongs to one window: `shell:<owner>:<cwd>`. Two windows on the
 * same folder get two shells and cannot end each other's. The backend ends a
 * destroyed window's shells by the `shell:<label>:` prefix.
 */
export const shellIdFor = (owner: string, cwd: string) =>
  'shell:' + owner + ':' + cwd;
let owner: string | undefined;
function windowOwner() {
  if (owner) return owner;
  try {
    owner = getCurrentWindow().label;
  } catch {
    // Outside Tauri there is no window label, so this page gets its own token.
    owner = 'page-' + Math.random().toString(36).slice(2, 10);
  }
  return owner;
}
export const shellId = (cwd: string) => shellIdFor(windowOwner(), cwd);

type Runtime = typeof import('./xterm_runtime');
let runtime: Promise<Runtime> | undefined;
/** One dynamic import for xterm and both addons, on first open. */
export const loadRuntime = () => (runtime ??= import('./xterm_runtime'));

export interface ShellSink {
  changed(shell: ShellState): void;
  closed(id: string): void;
}
const silent: ShellSink = { changed() {}, closed() {} };
let sink = silent;
/** The app subscribes once. Sessions report through it, mounted or not. */
export function setSink(next: ShellSink | null) {
  sink = next ?? silent;
  if (next) for (const s of sessions.values()) next.changed(describe(s));
}

interface Session {
  readonly id: string;
  readonly cwd: string;
  readonly term: Terminal;
  readonly fit: FitAddon;
  readonly el: HTMLDivElement;
  state: ShellState['state'];
  exitCode: number | null;
  /** Bumped on every start, so events of an older shell are ignored. */
  generation: number;
  resizeTimer?: ReturnType<typeof setTimeout>;
}
const sessions = new Map<string, Session>();
const describe = (s: Session): ShellState => ({
  id: s.id,
  cwd: s.cwd,
  state: s.state,
  exitCode: s.exitCode,
});
function set(s: Session, state: Session['state'], exitCode: number | null) {
  s.state = state;
  s.exitCode = exitCode;
  sink.changed(describe(s));
}

const isMac = () =>
  typeof navigator !== 'undefined' &&
  /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);
const encoder = new TextEncoder();
const dim = (text: string) => '\x1b[2m' + text + '\x1b[0m\r\n';
const send = (s: Session, bytes: number[]) =>
  void api.writeToPty(s.id, bytes).catch(() => {});

/**
 * Keys the app keeps while the terminal has focus. Returning false stops
 * xterm from handling the key; the event still reaches the app's shortcuts.
 * Ctrl+C always goes to the shell. Tab belongs to the shell too, so
 * Shift+Escape is the way out for the keyboard: it moves focus to the
 * terminal's tab bar.
 */
export function terminalKeys(
  e: Pick<
    KeyboardEvent,
    'type' | 'key' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'
  >,
  mac: boolean
): 'app' | 'copy' | 'paste' | 'leave' | 'shell' {
  if (e.type !== 'keydown') return 'shell';
  const key = e.key.toLowerCase();
  if (key === 'escape' && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey)
    return 'leave';
  if (e.ctrlKey && !e.metaKey && key === '`') return 'app';
  const appMod = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (appMod && !e.shiftKey && !e.altKey && ['k', 'j', ','].includes(key))
    return 'app';
  const clip = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && e.shiftKey;
  if (clip && key === 'c') return 'copy';
  if (clip && key === 'v') return 'paste';
  return 'shell';
}
/** Moves keyboard focus out of the terminal, to the tab that owns it. */
export function leaveTerminal(tab: 'shell' | 'check') {
  document.getElementById('terminal-tab-' + tab)?.focus();
}
/** Only web links open, and only through the system browser. */
export const safeLink = (uri: string) => /^https?:\/\//i.test(uri);

async function start(s: Session) {
  const generation = ++s.generation;
  set(s, 'starting', null);
  const channel = new Channel<PtyEvent>();
  channel.onmessage = event => {
    if (s.generation !== generation || sessions.get(s.id) !== s) return;
    if (event.type === 'data') {
      const bytes = Uint8Array.from(event.data);
      // Flow control: the reader pauses until the terminal has drawn the bytes.
      s.term.write(
        bytes,
        () => void api.ackPty(s.id, bytes.length).catch(() => {})
      );
    } else if (event.type === 'exit') {
      set(s, 'exited', event.data.code);
      s.term.write(
        '\r\n' +
          dim(
            'Shell exited (code ' +
              (event.data.code ?? 'unknown') +
              '). Press Enter to restart.'
          )
      );
    } else {
      set(s, 'exited', null);
      s.term.write('\r\n' + dim(event.data + ' Press Enter to restart.'));
    }
  };
  try {
    // The PTY opens at the size of the first fit, never a default 24x80.
    await api.startPtySession(
      { sessionId: s.id, cwd: s.cwd, rows: s.term.rows, cols: s.term.cols },
      channel
    );
    if (s.generation === generation && s.state === 'starting')
      set(s, 'running', null);
  } catch (error) {
    if (s.generation !== generation) return;
    set(s, 'exited', null);
    s.term.write(dim(errorText(error) + ' Press Enter to restart.'));
  }
}

function create(
  { Terminal, FitAddon, WebLinksAddon }: Runtime,
  cwd: string,
  dark: boolean
): Session {
  const mac = isMac();
  const el = document.createElement('div');
  el.className = 'rw-term-surface';
  const term = new Terminal({
    ...terminalFont,
    theme: terminalTheme(dark),
    scrollback: 5000,
    cursorStyle: 'bar',
    cursorInactiveStyle: 'outline',
    // xterm blinks the cursor only while the terminal has focus.
    cursorBlink: true,
    allowProposedApi: false,
    macOptionIsMeta: false,
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.loadAddon(
    new WebLinksAddon((event, uri) => {
      if (!safeLink(uri) || !(mac ? event.metaKey : event.ctrlKey)) return;
      void invoke('plugin:shell|open', { path: uri }).catch(() => {});
    })
  );
  const s: Session = {
    id: shellId(cwd),
    cwd,
    term,
    fit,
    el,
    state: 'starting',
    exitCode: null,
    generation: 0,
  };
  term.attachCustomKeyEventHandler(event => {
    const action = terminalKeys(event, mac);
    if (action === 'shell') return true;
    if (action === 'leave') {
      event.preventDefault();
      leaveTerminal('shell');
    } else if (action === 'copy') {
      if (term.hasSelection()) void writeText(term.getSelection());
      event.preventDefault();
    } else if (action === 'paste') {
      // Through xterm, so bracketed paste is honoured.
      event.preventDefault();
      void readText()
        .then(text => text && term.paste(text))
        .catch(() => {});
    }
    return false;
  });
  term.onData(data => {
    if (s.state === 'exited') {
      if (data === '\r') void restart(s.id);
      return;
    }
    send(s, Array.from(encoder.encode(data)));
  });
  term.onBinary(data =>
    send(
      s,
      Array.from(data, c => c.charCodeAt(0) & 255)
    )
  );
  term.onResize(({ rows, cols }) => {
    clearTimeout(s.resizeTimer);
    s.resizeTimer = setTimeout(() => {
      if (s.state !== 'exited')
        void api.resizePty(s.id, rows, cols).catch(() => {});
    }, 50);
  });
  return s;
}

function refit(s: Session) {
  if (!s.el.clientWidth || !s.el.clientHeight) return;
  try {
    s.fit.fit();
  } catch {
    /* The surface is not laid out yet. The observer fits it again. */
  }
}

/**
 * Shows the shell of one folder in `host`, starting it on first use. The
 * shell keeps running when the host goes away. Returns the detach function,
 * or null when the folder has no shell and every slot is taken.
 */
export async function attachShell(
  host: HTMLElement,
  cwd: string,
  dark: boolean
): Promise<(() => void) | null> {
  const modules = await loadRuntime();
  let s = sessions.get(shellId(cwd));
  const fresh = !s;
  if (!s) {
    if (sessions.size >= MAX_SHELLS) return null;
    s = create(modules, cwd, dark);
    sessions.set(s.id, s);
  }
  const session = s;
  host.replaceChildren(session.el);
  if (fresh) session.term.open(session.el);
  session.term.options.theme = terminalTheme(dark);
  refit(session);
  if (fresh) void start(session);
  const observer = new ResizeObserver(() => refit(session));
  observer.observe(host);
  session.term.focus();
  return () => {
    observer.disconnect();
    if (session.el.parentElement === host) session.el.remove();
  };
}

/** Follows the app theme for every terminal that exists. */
export function applyTheme(dark: boolean) {
  const theme = terminalTheme(dark);
  for (const s of sessions.values()) s.term.options.theme = theme;
  if (checkTerm) checkTerm.term.options.theme = theme;
}

export function clear(id: string) {
  sessions.get(id)?.term.clear();
}
export async function restart(id: string) {
  const s = sessions.get(id);
  if (!s) return;
  // Invalidate the old shell's events before it is killed.
  s.generation++;
  await api.killPty(id).catch(() => {});
  s.term.reset();
  await start(s);
}
/** Ends the shell and keeps its last screen. Enter starts a new one. */
export async function stop(id: string) {
  const s = sessions.get(id);
  if (s && s.state !== 'exited') await api.killPty(id).catch(() => {});
}
/** Ends the shell and frees its slot, for example before a folder is removed. */
export async function kill(id: string) {
  const s = sessions.get(id);
  if (!s) return;
  sessions.delete(id);
  s.generation++;
  clearTimeout(s.resizeTimer);
  await api.killPty(id).catch(() => {});
  s.term.dispose();
  s.el.remove();
  sink.closed(id);
}
/** Ends every shell this window opened. */
export const killAll = () =>
  Promise.all([...sessions.keys()].map(kill)).then(() => {});

// A window closed from the title bar never runs app code, so its shells are
// released here. Each call is fire-and-forget by necessity.
if (typeof window !== 'undefined')
  window.addEventListener('pagehide', () => {
    for (const id of sessions.keys()) void api.killPty(id).catch(() => {});
  });

let checkTerm:
  | { term: Terminal; fit: FitAddon; el: HTMLDivElement }
  | undefined;
/** Shows the check output in a read-only terminal. It takes no input. */
export async function attachCheck(
  host: HTMLElement,
  dark: boolean
): Promise<() => void> {
  const { Terminal, FitAddon } = await loadRuntime();
  if (!checkTerm) {
    const el = document.createElement('div');
    el.className = 'rw-term-surface';
    const term = new Terminal({
      ...terminalFont,
      theme: terminalTheme(dark),
      scrollback: 5000,
      disableStdin: true,
      // The runner has no TTY, so its lines end in a bare line feed.
      convertEol: true,
      cursorStyle: 'bar',
      cursorInactiveStyle: 'none',
      cursorBlink: false,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    checkTerm = { term, fit, el };
    host.replaceChildren(el);
    term.open(el);
    // The transcript takes no input, so Tab must keep moving focus.
    term.attachCustomKeyEventHandler(event => {
      if (event.key === 'Tab') return false;
      if (terminalKeys(event, isMac()) !== 'leave') return true;
      event.preventDefault();
      leaveTerminal('check');
      return false;
    });
    check.subscribe(bytes => (bytes ? term.write(bytes) : term.reset()));
  } else host.replaceChildren(checkTerm.el);
  const { term, fit, el } = checkTerm;
  term.options.theme = terminalTheme(dark);
  const refitCheck = () => {
    if (!el.clientWidth || !el.clientHeight) return;
    try {
      fit.fit();
    } catch {
      /* Not laid out yet. */
    }
  };
  refitCheck();
  const observer = new ResizeObserver(refitCheck);
  observer.observe(host);
  return () => {
    observer.disconnect();
    if (el.parentElement === host) el.remove();
  };
}
