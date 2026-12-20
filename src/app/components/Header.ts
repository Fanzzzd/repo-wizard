import { Popover } from 'effect/ui/kit';
import { isTauri } from '@tauri-apps/api/core';
import { PopoverPopup, PopoverPositioner } from '#ui/popover';
import { isDemoPath } from '#lib/demo_sentinel';
import {
  AudioLines,
  BookOpen,
  ChevronDown,
  Cpu,
  Ellipsis,
  FolderOpen,
  Keyboard,
  MoonStar,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  Sun,
  Terminal,
} from 'lucide';
import { M, themes, type H, type AppModel, type ViewMode } from '../types';
import { basename, reviewCounts } from '../state/domain';
import {
  icon,
  key,
  modKey,
  row,
  toggleButton,
  popover,
  picker,
  button,
} from './controls';
import { titleCase } from './CommandPalette';

export function PreferencesPanel(h: H, m: AppModel) {
  return h.div.class('rw-preferences').children(
    picker(
      h,
      'Theme',
      m.theme,
      themes.map(id => ({ id, name: titleCase(id) })),
      theme => M.SetTheme({ theme: theme as AppModel['theme'] })
    ),
    toggleButton(
      h,
      'Dark mode',
      M.ToggleDark(),
      m.dark,
      m.dark ? MoonStar : Sun
    ),
    toggleButton(
      h,
      'Review letter shortcuts',
      M.ToggleLetterShortcuts(),
      m.letterShortcutsEnabled,
      Keyboard
    ),
    toggleButton(h, 'Sounds', M.ToggleSfx(), m.sfxEnabled, AudioLines)
  );
}

export function Header(h: H, m: AppModel) {
  const sample = isDemoPath(m.rootPath),
    desktop = isTauri() && !sample;
  const mark = h.img.attrs({
    src: '/observatory.svg',
    alt: '',
    width: '24',
    height: '24',
  });
  const phases: { id: ViewMode; name: string }[] = [
    { id: 'workspace', name: 'Task' },
  ];
  if (m.submittedComparison || m.preparingComparison)
    phases.push({ id: 'arena', name: 'Compare' });
  if (m.review) {
    const counts = reviewCounts(m.review);
    phases.push({
      id: 'review',
      name: 'Review (' + (counts.pending + counts.error) + ')',
    });
  }
  const tool = m.view === 'constellation' || m.view === 'tarot';
  const repo = sample ? 'outbox' : basename(m.rootPath);
  return h.header.class('rw-top').children(
    h.div.class('rw-identity').children(
      !m.rootPath
        ? [mark, h.strong('Repo Wizard')]
        : Popover(h, {
            key: 'recent',
            props: {
              open: m.menu === 'recent',
              side: 'bottom',
              align: 'start',
              sideOffset: 8,
            },
            onEmit: {
              RequestedOpen: () => M.Menu({ menu: 'recent' }),
              RequestedClose: () =>
                m.menu === 'recent' ? M.Menu({ menu: null }) : undefined,
              Settled: () => undefined,
            },
            view: p =>
              h.div.class('contents').children(
                p
                  .trigger({
                    element: h.button.class('rw-repository').attrs({
                      title: sample ? 'Sample · In memory' : m.rootPath,
                      'aria-label': 'Repository · ' + repo,
                    }),
                  })
                  .children(
                    mark,
                    h.strong.class('truncate').children(repo),
                    icon(h, ChevronDown)
                  ),
                p.portal(h.div)?.children(
                  PopoverPositioner(h, p).children(
                    PopoverPopup(h, p, { class: 'p-2 rw-popup' }).children(
                      p
                        .title(h.h2)
                        .children(
                          sample ? 'outbox · Sample · In memory' : m.rootPath
                        ),
                      desktop &&
                        row(h, 'Open repository', M.OpenFolder(), FolderOpen),
                      desktop &&
                        m.recentProjects
                          .filter(p => p !== m.rootPath)
                          .slice(0, 8)
                          .map(rootPath =>
                            row(
                              h,
                              basename(rootPath),
                              M.OpenProject({ rootPath }),
                              FolderOpen
                            ).attr('title', rootPath)
                          ),
                      desktop && row(h, 'New window', M.NewWindow(), Plus),
                      sample &&
                        button(
                          h,
                          'Reset sample',
                          M.LoadDemoWorkspace(),
                          RefreshCw,
                          'ghost',
                          !!m.review || m.reviewBusy
                        )
                    )
                  )
                )
              ),
          }),
      sample &&
        h.span
          .class('rw-sample')
          .attr('title', 'Sample · In memory')
          .children('Sample', h.span(' · In memory'))
    ),
    h.nav.attr('aria-label', 'Task phases').children(
      m.rootPath &&
        (tool
          ? button(h, 'Back to task', M.SetView({ view: 'workspace' }))
          : m.paneWidth && m.paneWidth < 600
            ? picker(h, 'Current phase', m.view, phases, view =>
                M.SetView({ view: view as ViewMode })
              )
            : phases.map(({ id, name }) =>
                h.button
                  .attr('aria-current', m.view === id ? 'page' : undefined)
                  .on('click', M.SetView({ view: id }))
                  .children(name)
              ))
    ),
    h.button
      .class('rw-commands')
      .attr('aria-label', 'Commands')
      .on('click', M.TogglePalette())
      .children(icon(h, Search), h.span('Commands'), key(h, modKey('K'))),
    popover(h, m, 'studio', 'More', Ellipsis, () =>
      h.div(
        desktop && row(h, 'Set up agents', M.OpenModal({ modal: 'acp' }), Cpu),
        m.rootPath &&
          row(h, 'EvoKit records', M.OpenModal({ modal: 'evo' }), BookOpen),
        desktop &&
          m.rootPath &&
          row(h, 'Terminal', M.OpenModal({ modal: 'terminal' }), Terminal),
        desktop &&
          m.rootPath &&
          row(h, 'Refresh files', M.RefreshFiles(), RefreshCw),
        desktop &&
          m.submittedComparison &&
          !m.review &&
          row(h, 'New comparison…', M.ResetArena(), Plus),
        m.view === 'arena' &&
          row(h, 'Run details', M.SetDrawer({ drawer: 'run' }), BookOpen),
        row(h, 'Settings', M.OpenModal({ modal: 'settings' }), Settings2)
      )
    )
  );
}
