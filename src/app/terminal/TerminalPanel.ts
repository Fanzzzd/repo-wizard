import { Effect, Queue, Schema, Stream } from 'effect';
import { Mount } from 'effect/ui';
import { isTauri } from '@tauri-apps/api/core';
import { CircleStop, Eraser, RotateCcw, X } from 'lucide';
import { isDemoPath, SAMPLE_NAME } from '#lib/demo_sentinel';
import { errorText } from '#lib/errorHandler';
import { M, type AppMessage, type AppModel, type H } from '../types';
import { basename } from '../state/domain';
import { inert, inertLine } from '../state/trial';
import { activeThread, projectPath } from '../state/threads';
import { button, iconButton } from '../components/controls';
import * as check from './check';
import * as sessions from './sessions';

export const TERMINAL_MIN = 140;
export const TERMINAL_DEFAULT = 260;
/** The panel never takes more than this share of the center column. */
export const TERMINAL_MAX_SHARE = 0.6;

/**
 * Mounts the shell of one folder. xterm loads on the first mount and the
 * shell outlives it: closing the panel or switching task only detaches.
 */
const AttachShell = Mount.makeStream(
  'AttachShell',
  { args: { cwd: Schema.String, dark: Schema.Boolean } },
  (node: HTMLElement, initial, changes) =>
    Stream.callback<never>(
      Effect.fnUntraced(function* () {
        const previous = document.activeElement;
        let detach: (() => void) | null = null,
          gone = false;
        void sessions
          .attachShell(node, initial.cwd, initial.dark)
          .then(release => {
            if (gone) release?.();
            else if (release) detach = release;
            else node.textContent = 'No shell slot is free.';
          })
          .catch(error => {
            if (!gone)
              node.textContent =
                'The terminal could not start. ' + errorText(error);
          });
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            gone = true;
            const inside = node.contains(document.activeElement);
            detach?.();
            // Focus goes back to where it was before the terminal took it.
            if (
              inside &&
              previous instanceof HTMLElement &&
              previous.isConnected
            )
              previous.focus();
          })
        );
        yield* Stream.runForEach(changes, next =>
          Effect.sync(() => sessions.applyTheme(next.dark))
        ).pipe(Effect.forkScoped);
      })
    )
);
/** Mounts the read-only terminal that shows check output. */
const AttachCheck = Mount.makeStream(
  'AttachCheck',
  { args: { dark: Schema.Boolean } },
  (node: HTMLElement, initial, changes) =>
    Stream.callback<never>(
      Effect.fnUntraced(function* () {
        let detach: (() => void) | null = null,
          gone = false;
        void sessions
          .attachCheck(node, initial.dark)
          .then(release => {
            if (gone) release();
            else detach = release;
          })
          .catch(error => {
            if (!gone)
              node.textContent =
                'The check output could not open. ' + errorText(error);
          });
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            gone = true;
            detach?.();
          })
        );
        yield* Stream.runForEach(changes, next =>
          Effect.sync(() => sessions.applyTheme(next.dark))
        ).pipe(Effect.forkScoped);
      })
    )
);

/** Height the splitter may set, given the center column it sits in. */
export const clampTerminalHeight = (height: number, center: number) =>
  Math.round(
    Math.max(
      TERMINAL_MIN,
      Math.min(
        height,
        Math.max(TERMINAL_MIN, Math.floor(center * TERMINAL_MAX_SHARE))
      )
    )
  );

// Drag frames stay local to the panel. The model hears the final height.
const ResizeTerminal = Mount.makeStream(
  'ResizeTerminal',
  {},
  (handle: HTMLElement) =>
    Stream.callback<AppMessage>(
      Effect.fnUntraced(function* (queue) {
        const panel = handle.parentElement!;
        const center = () => panel.parentElement?.offsetHeight ?? 0;
        const apply = (value: number) => {
          const height = clampTerminalHeight(value, center());
          panel.style.setProperty('--terminal-size', height + 'px');
          handle.setAttribute('aria-valuenow', String(height));
          return height;
        };
        const store = () =>
          Queue.offerUnsafe(
            queue,
            M.SetTerminalHeight({ height: apply(panel.offsetHeight) })
          );
        let origin = 0;
        const down = (e: PointerEvent) => {
          if (e.button !== 0) return;
          origin = panel.offsetHeight + e.clientY;
          handle.setPointerCapture(e.pointerId);
        };
        const move = (e: PointerEvent) => {
          if (handle.hasPointerCapture(e.pointerId)) apply(origin - e.clientY);
        };
        const reset = () => {
          apply(TERMINAL_DEFAULT);
          store();
        };
        const press = (e: KeyboardEvent) => {
          if (e.key === 'Enter') reset();
          else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            apply(panel.offsetHeight + (e.key === 'ArrowUp' ? 16 : -16));
            store();
          } else return;
          e.preventDefault();
        };
        handle.setAttribute(
          'aria-valuemax',
          String(clampTerminalHeight(Infinity, center()))
        );
        handle.addEventListener('pointerdown', down);
        handle.addEventListener('pointermove', move);
        handle.addEventListener('lostpointercapture', store);
        handle.addEventListener('dblclick', reset);
        handle.addEventListener('keydown', press);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            handle.removeEventListener('pointerdown', down);
            handle.removeEventListener('pointermove', move);
            handle.removeEventListener('lostpointercapture', store);
            handle.removeEventListener('dblclick', reset);
            handle.removeEventListener('keydown', press);
          })
        );
      })
    )
);

/** A trial started from this folder, in this task or another one. */
const taskRunning = (m: AppModel, cwd: string) =>
  m.runs.some(r => r.rootPath === cwd) ||
  m.threads.some(
    s =>
      s.id !== m.activeThreadId && s.worktreePath === cwd && s.runs.length > 0
  );

/** The check output a result recorded, as plain text. It is never parsed. */
function recordedCheck(h: H, m: AppModel) {
  const receipt = m.review?.receipt;
  if (
    !receipt?.check_command ||
    (!receipt.check_ran && receipt.exit_code === null && !receipt.check_output)
  )
    return h.p
      .class('rw-term-note')
      .children('Check output appears here when a check runs.');
  return h.pre
    .class('rw-term-plain thin-scrollbar')
    .attrs({ tabindex: '0', 'aria-label': 'Check output' })
    .children(
      '$ ' +
        inertLine(receipt.check_command) +
        '\n' +
        (inert(receipt.check_output).trimEnd() || 'No output produced.') +
        '\n' +
        (receipt.exit_code === null
          ? 'no exit code'
          : 'exit ' + receipt.exit_code)
    );
}

/** The docked terminal: a real shell per folder, and the check output. */
export function TerminalPanel(h: H, m: AppModel) {
  if (!m.terminalOpen || !m.rootPath) return null;
  const sample = isDemoPath(m.rootPath),
    live = isTauri() && !sample,
    cwd = m.rootPath,
    id = sessions.shellId(cwd),
    shell = m.shells.find(s => s.id === id),
    thread = activeThread(m),
    repo = sample ? SAMPLE_NAME : basename(projectPath(m)),
    tab = m.terminalTab,
    run = m.runs.find(r => r.rootPath === cwd),
    running = !!run,
    checking =
      running &&
      (!!m.harness?.checking ||
        /^(Setup|Check) in/.test(m.harness?.steps.at(-1) ?? '')),
    // The live transcript belongs to one run. Any other time the tab shows
    // what the open result recorded.
    transcript = live && !!run && check.owner() === run.id,
    // A fifth folder needs a slot. The user decides which shell gives way.
    full = !shell && m.shells.length >= sessions.MAX_SHELLS;
  const state =
    tab === 'check'
      ? checking
        ? { name: 'running', text: 'running' }
        : { name: 'idle', text: 'idle' }
      : !shell
        ? { name: 'idle', text: live && !full ? 'starting' : 'not started' }
        : shell.state === 'exited'
          ? {
              name: 'exited',
              text:
                'exited' +
                (shell.exitCode === null ? '' : ' ' + shell.exitCode),
            }
          : { name: shell.state, text: shell.state };
  const tabButton = (name: AppModel['terminalTab'], label: string) =>
    h.button
      .key(name)
      .attrs({
        role: 'tab',
        type: 'button',
        id: 'terminal-tab-' + name,
        'aria-selected': tab === name ? 'true' : 'false',
        'aria-controls': 'terminal-body',
      })
      .on('click', M.SetTerminalTab({ tab: name }))
      .children(label);
  const body =
    tab === 'check'
      ? transcript
        ? h.div
            .key('check')
            .class('rw-term-host')
            .attrs({
              role: 'group',
              'aria-label':
                'Live check output. Press Shift and Escape to leave it.',
            })
            .onMount(AttachCheck({ dark: m.dark }))
        : recordedCheck(h, m)
      : !live
        ? h.p
            .class('rw-term-note')
            .children('The shell runs in the desktop app.')
        : full
          ? h.div
              .class('rw-term-note')
              .children(
                h.p(
                  sessions.MAX_SHELLS +
                    ' shells are open. Close the oldest idle one to open a shell here?'
                ),
                button(
                  h,
                  'Close it and open here',
                  M.TerminalAction({ action: 'evict' }),
                  undefined,
                  'outline'
                )
              )
          : [
              taskRunning(m, cwd) &&
                h.p
                  .class('rw-term-line')
                  .attr('role', 'status')
                  .children(
                    'A run is working in a private copy. Edits made here will make its result out of date.'
                  ),
              h.div
                .key(id)
                .class('rw-term-host')
                .attrs({
                  role: 'group',
                  'aria-label': 'Shell. Press Shift and Escape to leave it.',
                })
                .onMount(AttachShell({ cwd, dark: m.dark })),
            ];
  return h.section
    .class('rw-term')
    .attrs({ 'aria-label': 'Terminal', 'data-tab': tab })
    .style({ '--terminal-size': m.terminalHeight + 'px' })
    .children(
      h.div
        .class('rw-term-split')
        .attrs({
          role: 'separator',
          tabindex: '0',
          'aria-label': 'Resize terminal',
          'aria-orientation': 'horizontal',
          'aria-valuemin': String(TERMINAL_MIN),
          'aria-valuenow': String(m.terminalHeight),
          title: 'Drag to resize · Double-click to reset',
        })
        .onMount(ResizeTerminal({})),
      h.div
        .class('rw-term-bar')
        .attrs({ role: 'toolbar', 'aria-label': 'Terminal' })
        .children(
          h.div
            .class('rw-term-tabs')
            .attrs({ role: 'tablist', 'aria-label': 'Terminal views' })
            .children(tabButton('shell', 'Shell'), tabButton('check', 'Check')),
          h.span
            .class('rw-term-where truncate')
            .attr('title', 'Opened in ' + (sample ? repo : cwd))
            .children(repo + (thread?.branch ? ' · ' + thread.branch : '')),
          live &&
            h.span
              .class('rw-term-state')
              .attrs({ 'data-state': state.name, role: 'status' })
              .children(
                h.span.attr('aria-hidden', 'true').children(),
                state.text
              ),
          h.span.class('grow'),
          live &&
            tab === 'shell' &&
            h.span
              .class('rw-term-hint')
              .children(h.kbd('Shift'), '+', h.kbd('Esc'), ' leaves the shell'),
          live &&
            tab === 'shell' &&
            button(h, 'Clear', M.TerminalAction({ action: 'clear' }), Eraser),
          live &&
            tab === 'shell' &&
            button(
              h,
              'Restart',
              M.TerminalAction({ action: 'restart' }),
              RotateCcw,
              'ghost',
              !shell
            ),
          live &&
            (tab === 'shell' || running) &&
            button(
              h,
              tab === 'check' ? 'Stop run' : 'Stop',
              M.TerminalAction({ action: 'stop' }),
              CircleStop,
              'ghost',
              tab === 'check' ? !running : !shell || shell.state === 'exited'
            ).attr(
              'title',
              tab === 'check'
                ? 'Stop the run that owns this check'
                : 'Stop the shell'
            ),
          iconButton(h, 'Close terminal', M.ToggleTerminal(), X)
        ),
      h.div
        .id('terminal-body')
        .class('rw-term-body')
        .attrs({ role: 'tabpanel', 'aria-labelledby': 'terminal-tab-' + tab })
        .children(body)
    );
}
