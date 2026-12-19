import { Schema } from 'effect';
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
} from './state/commands';
import { liveTurn } from './state/acp';
import { initialModel } from './state/domain';
import { Header } from './components/Header';
import { Sidebar, FileViewer } from './components/Sidebar';
import { Launchpad } from './components/Launchpad';
import { WorkspaceInspector } from './components/WorkspaceInspector';
import { ConstellationView } from './components/ConstellationView';
import { TarotView } from './components/TarotView';
import { PatchArenaView } from './components/PatchArenaView';
import { DiffReviewView } from './components/DiffReviewView';
import { CommandPalette } from './components/CommandPalette';
import { Modals } from './components/Modals';

function canvas(h: H, m: AppModel) {
  switch (m.view) {
    case 'workspace':
      return h.div
        .class('rw-workspace')
        .children(
          Sidebar(h, m),
          m.activeFilePath ? FileViewer(h, m) : Launchpad(h, m),
          WorkspaceInspector(h, m)
        );
    case 'review':
      return DiffReviewView(h, m);
    case 'constellation':
      return ConstellationView(h, m);
    case 'tarot':
      return TarotView(h, m);
    case 'arena':
      return PatchArenaView(h, m);
  }
}
const shortcut = (key: string, message: typeof M.Type) => ({
  key,
  message,
  mod: true,
  whileTyping: true,
});
export function shortcuts(m: AppModel) {
  const inside = { whileTyping: true, whileModal: true };
  const escape = m.modal
    ? M.CloseModal()
    : m.menu
      ? M.Menu({ menu: null })
      : m.arenaComparePath && m.view === 'arena'
        ? M.CloseArenaCompare()
        : null;
  const reviewChange =
    m.view === 'review' && m.review && !m.modal && !m.menu
      ? (m.review.changes.find(c => c.id === m.review!.activeId) ??
        m.review.changes[0])
      : null;
  return HtmlSubscription.keySequences(
    [
      { ...shortcut('k', M.TogglePalette()), whileModal: true },
      shortcut('o', M.OpenFolder()),
      shortcut('p', M.FindFile()),
      shortcut('Enter', m.view === 'arena' ? M.RunAcpDuel() : M.RunAcpSingle()),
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
              message: M.ChoosePalette({ index: m.paletteIndex }),
              ...inside,
            },
          ]
        : []),
      ...(reviewChange
        ? [
            { key: 'j', message: M.StepReviewChange({ delta: 1 }) },
            { key: 'k', message: M.StepReviewChange({ delta: -1 }) },
            { key: 'd', message: M.ToggleDiff() },
            ...(reviewChange.status === 'pending' ||
            reviewChange.status === 'error'
              ? [{ key: 'a', message: M.ApplyChange({ id: reviewChange.id }) }]
              : []),
            ...(reviewChange.status === 'applied'
              ? [{ key: 'r', message: M.RevertChange({ id: reviewChange.id }) }]
              : []),
          ]
        : []),
    ],
    { capture: true }
  );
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
export const Observatory = Html.component({
  name: 'Observatory',
  model: AppModel,
  message: M,
  restore: false,
}).make({
  init: $ => $.set(initialModel()).run(InitWorkspace.make()),
  update: ($, message) => {
    const { model, jobs, toasts } = transition($.model, message);
    if (model.rootPath && projectChanged($.model, model))
      jobs.push(
        SaveProject.make({ rootPath: model.rootPath, data: projectData(model) })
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
    shortcuts(m),
    m.view === 'workspace' && !!m.activeFilePath && closeFileEscape(m),
    isTauri() && instanceEvents,
    isTauri() && !!m.rootPath && watchProject(m),
    ...m.runs.map(liveTurn),
  ],
  view: (h, m) =>
    h.div
      .class('rw-shell')
      .children(
        Header(h, m),
        h.main.class('rw-stage').children(canvas(h, m)),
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
