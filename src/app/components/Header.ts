import { Popover } from 'effect/ui/kit';
import { isTauri } from '@tauri-apps/api/core';
import { PopoverPopup, PopoverPositioner } from '#ui/popover';
import { isDemoPath } from '#lib/demo_sentinel';
import {
  X,
  AudioLines,
  BookOpen,
  ChevronDown,
  Cpu,
  Ellipsis,
  FolderOpen,
  History,
  Keyboard,
  MoonStar,
  Plus,
  RefreshCw,
  Search,
  Settings,
  PanelLeft,
  PanelRight,
  SquareTerminal,
  Sun,
} from 'lucide';
import { SAMPLE_NAME } from '#lib/demo_sentinel';
import { M, themes, type H, type AppModel } from '../types';
import {
  activeThread,
  leftDrawer,
  rightDrawer,
  projectPath,
} from '../state/threads';
import { basename, closedLoop } from '../state/domain';
import {
  icon,
  iconButton,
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
    desktop = isTauri() && !sample,
    edit = closedLoop(m),
    thread = activeThread(m);
  const mark = h.img.attrs({
    src: '/wand.svg',
    alt: '',
    width: '30',
    height: '30',
  });
  const tool = m.view === 'constellation' || m.view === 'tarot';
  const repo = sample ? SAMPLE_NAME : basename(projectPath(m));
  const shellAlive = m.shells.some(s => s.state !== 'exited');
  return h.header.class('rw-top').children(
    h.div.class('rw-identity').children(
      m.rootPath &&
        !tool &&
        iconButton(h, 'Tasks', M.ToggleLeftRail(), PanelLeft).attr(
          'aria-pressed',
          (leftDrawer(m) ? m.drawer === 'threads' : m.leftRailOpen)
            ? 'true'
            : 'false'
        ),
      mark,
      h.strong.class('rw-product').children('Repo Wizard'),
      m.rootPath &&
        Popover(h, {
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
                    title: sample ? 'Sample · recorded' : m.rootPath,
                    'aria-label': 'Project · ' + repo,
                  }),
                })
                .children(
                  icon(h, FolderOpen, 15),
                  h.strong.class('truncate').children(repo),
                  icon(h, ChevronDown)
                ),
              p.portal(h.div)?.children(
                PopoverPositioner(h, p).children(
                  PopoverPopup(h, p, { class: 'p-2 rw-popup' }).children(
                    p
                      .title(h.h2)
                      .children(
                        sample ? repo + ' · Sample · recorded' : m.rootPath
                      ),
                    desktop &&
                      row(h, 'Open repository', M.OpenFolder(), FolderOpen),
                    desktop &&
                      m.recentProjects
                        .filter(p => p !== projectPath(m))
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
                    desktop && row(h, 'Close window', M.CloseWindow(), X),
                    sample &&
                      button(
                        h,
                        'Reset sample',
                        M.LoadDemoWorkspace(),
                        RefreshCw,
                        'ghost',
                        m.reviewBusy
                      )
                  )
                )
              )
            ),
        }),
      sample &&
        h.span
          .class('rw-sample')
          .attr(
            'title',
            'A recording made by the real rw binary. Nothing runs in the browser.'
          )
          .children('Sample', h.span(' · recorded'))
    ),
    h.div
      .class('rw-top-mid')
      .children(
        m.rootPath && tool
          ? button(h, 'Back to task', M.SetView({ view: 'workspace' }))
          : m.rootPath &&
              h.strong
                .class('rw-top-title truncate')
                .children(thread?.title ?? 'New task')
      ),
    m.rootPath &&
      !tool &&
      h.button
        .class('rw-files-toggle')
        .attrs({
          'aria-pressed': (
            rightDrawer(m) ? m.drawer === 'inspector' : m.rightRailOpen
          )
            ? 'true'
            : 'false',
          title: edit ? 'Files' : 'Files & context',
          'aria-label': edit
            ? 'Files'
            : 'Files (' + m.selectedFilePaths.length + ')',
        })
        .on('click', M.ToggleRightRail())
        .children(
          icon(h, PanelRight),
          h.span('Files'),
          !edit &&
            h.span
              .class('rw-count')
              .children(String(m.selectedFilePaths.length))
        ),
    m.rootPath &&
      !tool &&
      h.button
        .class('rw-files-toggle rw-term-toggle')
        .attrs({
          'aria-pressed': m.terminalOpen ? 'true' : 'false',
          title: 'Terminal (' + modKey('J') + ')',
          'aria-label': shellAlive ? 'Terminal, shell running' : 'Terminal',
        })
        .on('click', M.ToggleTerminal())
        .children(
          icon(h, SquareTerminal),
          h.span('Terminal'),
          shellAlive &&
            h.span.class('rw-alive').attr('aria-hidden', 'true').children()
        ),
    h.button
      .class('rw-commands')
      .attr('aria-label', 'Commands')
      .on('click', M.TogglePalette())
      .children(icon(h, Search), h.span('Commands'), key(h, modKey('K'))),
    popover(h, m, 'studio', 'More', Ellipsis, () =>
      h.div(
        row(h, 'Settings', M.OpenModal({ modal: 'settings' }), Settings),
        desktop && row(h, 'Set up agents', M.OpenModal({ modal: 'acp' }), Cpu),
        m.rootPath &&
          row(h, 'Task history', M.Panel({ panel: 'history' }), History),
        m.rootPath &&
          row(h, 'EvoKit records', M.OpenModal({ modal: 'evo' }), BookOpen),
        desktop &&
          m.rootPath &&
          row(h, 'Refresh files', M.RefreshFiles(), RefreshCw),
        row(
          h,
          m.dark ? 'Light mode' : 'Dark mode',
          M.ToggleDark(),
          m.dark ? Sun : MoonStar
        )
      )
    )
  );
}
