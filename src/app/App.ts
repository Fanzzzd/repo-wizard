import { PromptDock } from './components/TaskSheet';
import { isDemoPath } from '#lib/demo_sentinel';
import { Schema, Stream } from 'effect';
import { Subscription } from 'effect/ui';
import { Html, HtmlSubscription } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { isTauri } from '@tauri-apps/api/core';
import { Toaster } from '#ui/toast';
import { M, AppModel, type H } from './types';
import { transition, projectChanged, projectData } from './state/AppStore';
import {
  InitWorkspace,
  SaveProject,
  watchProject,
  instanceEvents,
  shellEvents,
} from './state/commands';
import { closeRequests } from './state/close_guard';
import { liveTurn } from './state/acp';
import { initialModel } from './state/domain';
import { Header } from './components/Header';
import { leftDrawer, rightDrawer, projectPath } from './state/threads';
import { ThreadSidebar } from './components/ThreadSidebar';
import { Sidebar } from './components/Sidebar';
import { Launchpad } from './components/Launchpad';
import { WorkbenchCenter } from './components/WorkspaceInspector';
import { DiffReviewView } from './components/DiffReviewView';
import { CommandPalette, paletteChoice } from './components/CommandPalette';
import { Modals } from './components/Modals';
import { TerminalPanel } from './terminal/TerminalPanel';

function canvas(h: H, m: AppModel) {
  if (!m.rootPath) return Launchpad(h, m);
  switch (m.view) {
    case 'workspace':
      return WorkbenchCenter(h, m);
    case 'review':
      return DiffReviewView(h, m);
  }
}
const shortcut = (key: string, message: typeof M.Type) => ({
  key,
  message,
  mod: true,
  whileTyping: true,
});
function shortcuts(m: AppModel) {
  const inside = { whileTyping: true, whileModal: true };
  const escape = m.confirmation
    ? M.CancelConfirmation()
    : m.drawer && !m.menu
      ? M.SetDrawer({ drawer: null })
      : m.modal
        ? M.CloseModal()
        : m.menu
          ? M.Menu({ menu: null })
          : null;
  const free = !m.modal && !m.menu && !m.drawer && !m.confirmation;
  return HtmlSubscription.keySequences(
    [
      ...(free || m.modal === 'palette'
        ? [{ ...shortcut('k', M.TogglePalette()), whileModal: true }]
        : []),
      ...(free && isTauri() && !isDemoPath(m.rootPath)
        ? [shortcut('o', M.OpenFolder())]
        : []),
      ...(free && m.rootPath ? [shortcut('p', M.FindFile())] : []),
      // The terminal toggles from anywhere, including from inside the shell.
      ...(free && m.rootPath
        ? [
            shortcut('j', M.ToggleTerminal()),
            ...(m.view === 'workspace' && !m.viewing && !m.instructions
              ? [shortcut('[', M.BackOne())]
              : []),
            ...(m.view === 'workspace' && m.runs[0]
              ? [
                  {
                    key: 'Escape',
                    message: M.CancelAcpRun({ id: m.runs[0].id }),
                    whileTyping: true,
                  },
                ]
              : []),
            {
              key: '`',
              ctrl: true,
              message: M.ToggleTerminal(),
              whileTyping: true,
            },
          ]
        : []),
      ...(escape ? [{ key: 'Escape', message: escape, ...inside }] : []),
      ...(m.modal === 'palette'
        ? [
            {
              key: 'ArrowUp',
              message: M.MovePalette({ delta: -1 }),
              repeat: true,
              ...inside,
            },
            {
              key: 'ArrowDown',
              message: M.MovePalette({ delta: 1 }),
              repeat: true,
              ...inside,
            },
            {
              key: 'Enter',
              message: paletteChoice(m, m.paletteIndex),
              ...inside,
            },
          ]
        : []),
    ],
    { capture: true }
  );
}
type ReviewKey = Pick<
  HtmlSubscription.GlobalPayload<Html.KeyPayload>,
  | 'key'
  | 'composing'
  | 'repeat'
  | 'editable'
  | 'defaultPrevented'
  | 'modal'
  | 'ctrl'
  | 'alt'
  | 'meta'
  | 'shift'
>;
export function reviewShortcut(
  m: AppModel,
  e: ReviewKey,
  target: { closest: (selector: string) => unknown } | null
) {
  if (
    m.view !== 'review' ||
    m.reviewBusy ||
    !m.review ||
    m.modal ||
    m.menu ||
    m.drawer ||
    m.confirmation ||
    !m.letterShortcutsEnabled ||
    e.composing ||
    e.defaultPrevented ||
    e.editable ||
    e.modal ||
    e.ctrl ||
    e.alt ||
    e.meta ||
    e.shift
  )
    return;
  if (
    !target?.closest('.rw-review') ||
    target.closest(
      '.monaco-editor,.find-widget,input,textarea,select,[contenteditable=true],[role=dialog]'
    )
  )
    return;
  if (e.key === 'j' || e.key === 'k')
    return M.StepReviewChange({ delta: e.key === 'j' ? 1 : -1 });
  if (e.repeat) return;
  // Letters only move and switch the view. Writing the folder takes a button.
  if (e.key === 'd') return M.ToggleDiff();
}
/** Esc leaves the diff, unless a field or Monaco's find box has the key. */
export function leaveDiff(
  m: AppModel,
  e: Pick<ReviewKey, 'key' | 'composing' | 'defaultPrevented' | 'modal'>,
  target: { closest: (selector: string) => unknown } | null
) {
  if (
    e.key !== 'Escape' ||
    m.view !== 'review' ||
    m.modal ||
    m.menu ||
    m.drawer ||
    m.confirmation ||
    e.composing ||
    e.defaultPrevented ||
    e.modal
  )
    return;
  if (
    target?.closest(
      '.find-widget,.rw-term,input,select,[contenteditable=true],[role=dialog]'
    ) ||
    (target?.closest('textarea') &&
      !target.closest('.monaco-editor,.rw-prompt-dock'))
  )
    return;
  return M.SetView({ view: 'workspace' });
}
function reviewKeys(m: AppModel) {
  return HtmlSubscription.onDocument('keydown', e => {
    const target =
      typeof document === 'undefined' ? null : document.activeElement;
    return leaveDiff(m, e, target) ?? reviewShortcut(m, e, target);
  });
}
function closeFileEscape(m: AppModel) {
  return HtmlSubscription.onDocument('keydown', e => {
    if (
      e.key !== 'Escape' ||
      e.defaultPrevented ||
      e.modal ||
      e.editable ||
      m.modal ||
      m.menu ||
      e.composing ||
      m.drawer ||
      m.confirmation ||
      m.view !== 'workspace' ||
      !m.activeFilePath
    )
      return undefined;
    if (
      typeof document !== 'undefined' &&
      document.activeElement?.closest?.(
        '.monaco-editor, input, textarea, select, [contenteditable="true"]'
      )
    )
      return undefined;
    return M.CloseFile();
  });
}
const threadClock = Subscription.make(
  'thread-clock',
  Stream.tick('1 minute').pipe(Stream.drop(1), Stream.as(M.ThreadClockTick()))
);
export const Observatory = Html.component({
  name: 'Observatory',
  model: AppModel,
  message: M,
  restore: false,
}).make({
  init: $ => $.set(initialModel()).run(InitWorkspace.make()),
  update: ($, message) => {
    const { model, jobs, toasts } = transition($.model, message);
    if (
      model.rootPath &&
      !isDemoPath(model.rootPath) &&
      message._tag !== 'AcpChunk' &&
      message._tag !== 'TrialProgressed' &&
      projectChanged($.model, model)
    )
      jobs.push(
        SaveProject.make({
          rootPath: projectPath(model),
          data: projectData(model),
        })
      );
    const base = $.set(model).run(...jobs);
    if (!toasts.length) return base;
    let step = base.send(ToastProvider, {
      _tag: 'RequestedAdd',
      toast: { ...toasts[0], id: 'rw-' + model.serial + '-0' },
    });
    for (let i = 1; i < toasts.length; i++) {
      step = step.send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: { ...toasts[i], id: 'rw-' + model.serial + '-' + i },
      });
    }
    return step;
  },
  subscriptions: ({ model: m }) => [
    HtmlSubscription.onWindow('resize', ({ width }) =>
      M.SetPaneWidth({ width })
    ),
    shortcuts(m),
    !!m.threads.length &&
      (m.drawer === 'threads' || (m.leftRailOpen && !leftDrawer(m))) &&
      threadClock,
    m.view === 'review' && reviewKeys(m),
    m.view === 'workspace' && !!m.activeFilePath && closeFileEscape(m),
    isTauri() && instanceEvents,
    isTauri() && closeRequests,
    isTauri() && shellEvents,
    isTauri() && !!m.rootPath && !isDemoPath(m.rootPath) && watchProject(m),
    // The sample's frozen frame has no engine behind it.
    ...m.runs.filter(r => !isDemoPath(r.rootPath)).map(liveTurn),
    ...m.threads
      .filter(s => s.id !== m.activeThreadId)
      .flatMap(s => s.runs.map(liveTurn)),
  ],
  view: (h, m) =>
    h.div
      .class('rw-shell')
      .children(
        Header(h, m),
        h.main
          .class('rw-stage')
          .children(
            !m.rootPath
              ? canvas(h, m)
              : h.div
                  .class('rw-zones')
                  .children(
                    m.leftRailOpen && !leftDrawer(m) && ThreadSidebar(h, m),
                    h.div
                      .class('rw-center')
                      .children(
                        h.div.class('rw-canvas').children(canvas(h, m)),
                        PromptDock(h, m),
                        TerminalPanel(h, m)
                      ),
                    m.rightRailOpen && !rightDrawer(m) && Sidebar(h, m)
                  )
          ),
        CommandPalette(h, m),
        Modals(h, m)
      ),
});
export const App = Html.component({
  name: 'RepoWizard',
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: $ => $.model,
  view: h =>
    ToastProvider(h, {
      props: { limit: 3, swipeDirections: ['right'] },
      view: toasts =>
        h.div
          .class('rw-app')
          .children(
            Observatory(h, {}),
            Toaster(h, toasts, { position: 'bottom-center' })
          ),
    }),
});
