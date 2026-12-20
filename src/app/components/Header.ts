import { isDemoPath } from '#lib/demo_sentinel';
import { Popover, Tabs } from 'effect/ui/kit';
import { isTauri } from '@tauri-apps/api/core';
import { TabsList, TabsTab, TabsIndicator } from '#ui/tabs';
import { PopoverPopup, PopoverPositioner } from '#ui/popover';
import {
  AudioLines,
  BookOpen,
  ChevronDown,
  Cpu,
  Ellipsis,
  FolderOpen,
  GalleryVerticalEnd,
  GitPullRequest,
  Layers,
  MessageSquare,
  MoonStar,
  Orbit,
  RefreshCw,
  Search,
  Settings2,
  Sparkles,
  Sun,
  Swords,
} from 'lucide';
import { M, themes, type H, type AppModel, type ViewMode } from '../types';
import { agentConfig, basename, getProbe } from '../state/domain';
import { icon, key, modKey, row, toggleButton, popover } from './controls';
import { titleCase } from './CommandPalette';

export function PreferencesPanel(h: H, m: AppModel) {
  return h.div.class('rw-preferences').children(
    h.div
      .class('rw-options-caption')
      .children('Theme', h.span(titleCase(m.theme))),
    h.div.class('rw-swatches').children(
      themes.map(theme =>
        h.button
          .attrs({
            title: titleCase(theme),
            'aria-label': titleCase(theme),
            'aria-pressed': theme === m.theme ? 'true' : 'false',
            'data-swatch': theme,
          })
          .on('click', M.SetTheme({ theme }))
          .children(h.span())
      )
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
      'Quips',
      M.ToggleQuips(),
      m.arcaneQuipsEnabled,
      MessageSquare
    ),
    toggleButton(
      h,
      'Sound effects · SFX',
      M.ToggleSfx(),
      m.sfxEnabled,
      AudioLines
    )
  );
}
export function Header(h: H, m: AppModel) {
  const probe = getProbe(m),
    agent = agentConfig(m, m.selectedAgentId);
  const probing = m.discovering || m.probing.includes(m.selectedAgentId);
  const status = probing
    ? 'Probing…'
    : probe?.ok
      ? (agent?.name.replace(/\s+ACP$/i, '') || probe.agentName) +
        ' · ' +
        probe.models.length +
        ' models'
      : 'ACP Setup';
  const reviewPending = m.review
    ? m.review.changes.filter(
        x => x.status === 'pending' || x.status === 'error'
      ).length
    : 0;
  const tabs: {
    value: ViewMode;
    label: string;
    badge?: number;
    node: typeof Layers;
  }[] = [
    { value: 'workspace', label: 'Workspace', node: Layers },
    { value: 'constellation', label: 'Constellation', node: Orbit },
    { value: 'tarot', label: 'Tarot', node: GalleryVerticalEnd },
    { value: 'arena', label: 'Arena', node: Swords },
    ...(m.review
      ? [
          {
            value: 'review' as const,
            label: 'Review',
            ...(reviewPending > 0 ? { badge: reviewPending } : {}),
            node: GitPullRequest,
          },
        ]
      : []),
  ];
  const recentList = m.recentProjects.filter(p => p !== m.rootPath).slice(0, 8);
  return h.header.class('rw-header').children(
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
        h.div.class('flex min-w-0').children(
          p
            .trigger({
              element: h.button.class('rw-brand').attrs({
                title: m.rootPath || 'Switch or open repository',
                'aria-label': m.rootPath
                  ? 'Switch repository · ' + basename(m.rootPath)
                  : 'Open folder',
              }),
            })
            .children(
              h.img.attrs({
                src: '/observatory.svg',
                alt: '',
                width: '27',
                height: '27',
              }),
              h.strong
                .class('truncate')
                .children(
                  isDemoPath(m.rootPath)
                    ? 'outbox · Sample · In memory'
                    : m.rootPath
                      ? basename(m.rootPath)
                      : 'Open folder'
                ),
              icon(h, ChevronDown, 13)
            ),
          p.portal(h.div)?.children(
            PopoverPositioner(h, p).children(
              PopoverPopup(h, p, {
                class: 'p-2 gap-1 min-w-[230px] max-w-[320px] rw-popup',
              }).children(
                p.title(h.h2.class('sr-only')).children('Repositories'),
                row(h, 'Open folder…', M.OpenFolder(), FolderOpen),
                !isTauri() &&
                  row(
                    h,
                    'Load Interactive Demo',
                    M.LoadDemoWorkspace(),
                    Sparkles
                  ),
                recentList.length > 0 && h.hr,
                recentList.length > 0 &&
                  h.div
                    .class('rw-options-caption')
                    .children('Recent', h.span(String(recentList.length))),
                recentList.map(rootPath =>
                  row(
                    h,
                    basename(rootPath),
                    M.OpenProject({ rootPath }),
                    FolderOpen
                  ).attr('title', rootPath)
                )
              )
            )
          )
        ),
    }),
    Tabs(h, {
      key: 'modes',
      props: { value: m.view, tabs: tabs.map(({ value }) => ({ value })) },
      onEmit: {
        Selected: ({ value }) => M.SetView({ view: value as ViewMode }),
      },
      view: t =>
        t.root(h.nav.class('rw-modes')).children(
          TabsList(h, t, { variant: 'segmented', class: 'rw-segments' })
            .attr('aria-label', 'View')
            .children(
              tabs.map(tab =>
                TabsTab(h, t, { value: tab.value, class: 'rw-tab' })
                  .attr(
                    'aria-label',
                    tab.badge ? tab.label + ' ' + tab.badge : tab.label
                  )
                  .children(
                    icon(h, tab.node),
                    h.span(tab.label),
                    tab.badge !== undefined &&
                      h.span
                        .class('rw-review-count')
                        .children(String(tab.badge))
                  )
              ),
              TabsIndicator(h, t, { class: 'rw-indicator' })
            )
        ),
    }),
    h.button
      .class('rw-health')
      .attrs({ title: status, 'aria-label': 'ACP Providers · ' + status })
      .on('click', M.OpenModal({ modal: 'acp' }))
      .children(
        h.span.class(
          'rw-led ' + (probing ? 'waiting' : probe?.ok ? 'online' : '')
        ),
        h.span.class('truncate').children(status),
        h.span.class('rw-compact').children(icon(h, Cpu))
      ),
    h.button
      .class('rw-launch')
      .on('click', M.TogglePalette())
      .attr('aria-label', 'Command palette')
      .children(icon(h, Search, 14), h.span('Command…'), key(h, modKey('K'))),
    popover(h, m, 'studio', 'Studio menu', Ellipsis, () =>
      h.div(
        PreferencesPanel(h, m),
        h.hr,
        row(
          h,
          'EvoKit Grimoire' + (m.evo ? ' (' + m.evo.records.length + ')' : ''),
          M.OpenModal({ modal: 'evo' }),
          BookOpen
        ),
        row(h, 'Settings', M.OpenModal({ modal: 'settings' }), Settings2),
        row(h, 'Refresh', M.RefreshFiles(), RefreshCw),
        row(h, 'Open folder', M.OpenFolder(), FolderOpen)
      )
    )
  );
}
