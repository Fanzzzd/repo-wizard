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
        : m.view === 'workspace' && m.activeFilePath
          ? M.CloseFile()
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
    ],
    { capture: true }
  );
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
    const step = $.set(model).run(...jobs);
    const toast = toasts.at(-1);
    return toast
      ? step.send(ToastProvider, {
          _tag: 'RequestedAdd',
          toast: { ...toast, id: 'rw-' + model.serial },
        })
      : step;
  },
  subscriptions: ({ model: m }) => [
    shortcuts(m),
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
