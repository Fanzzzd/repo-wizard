import { isDemoPath } from '#lib/demo_sentinel';
import { isTauri } from '@tauri-apps/api/core';
import { Effect } from 'effect';
import { Mount } from 'effect/ui';
import { Dialog } from 'effect/ui/kit';
import {
  DialogBackdrop,
  DialogPopup,
  DialogViewport,
  DialogTitle,
} from '#ui/dialog';
import { ARCANE_SPELLBOOK } from '#lib/spellbook';
import {
  ArrowDown,
  ArrowUp,
  CornerDownLeft,
  Search,
  type IconNode,
  WandSparkles,
  FileCode,
  FolderOpen,
  Orbit,
  Layers,
  Swords,
  GalleryVerticalEnd,
  MoonStar,
  Palette,
  BookOpen,
  AudioLines,
  Settings2,
  Cpu,
  Sparkles,
  FileCheck,
  Network,
  RefreshCw,
} from 'lucide';
import { M, themes, type AppMessage, type AppModel, type H } from '../types';
import {
  allAgents,
  getProbe,
  relative,
  taskAction,
  canRunTask,
} from '../state/domain';
import { icon, input, key, modKey } from './controls';

interface Item {
  title: string;
  section: string;
  action: AppMessage;
  node: IconNode;
  hint?: string;
  shortcut?: boolean;
}
export const titleCase = (s: string) =>
  s.slice(0, 1).toUpperCase() + s.slice(1);
function score(text: string, q: string) {
  const s = text.toLowerCase();
  if (!q) return 0;
  if (s === q) return 1000;
  if (s.startsWith(q)) return 900;
  const pos = s.indexOf(q);
  if (pos >= 0) return 700 - pos;
  let prev = -1,
    cost = 0;
  for (const ch of q) {
    const at = s.indexOf(ch, prev + 1);
    if (at < 0) return -Infinity;
    cost += at - prev - 1;
    prev = at;
  }
  return 300 - cost;
}
export function paletteItems(m: AppModel) {
  const desktop = isTauri() && !isDemoPath(m.rootPath);
  const items: Item[] = [];
  function add(
    title: string,
    node: IconNode,
    action: AppMessage,
    section = 'Action',
    hint = '',
    shortcut = false
  ) {
    items.push({ title, node, action, section, hint, shortcut });
  }
  if (desktop)
    add(
      'Open repository',
      FolderOpen,
      M.OpenFolder(),
      'Tools',
      modKey('O'),
      true
    );
  if (!m.rootPath && !desktop)
    add('Try sample comparison', Layers, M.LoadDemoWorkspace());
  if (m.rootPath) {
    if (!isDemoPath(m.rootPath) && canRunTask(m)) {
      const run = taskAction(m);
      add(
        run.label,
        WandSparkles,
        run.message,
        'Current task',
        modKey('↵'),
        true
      );
    }
    add('Find relevant files', Sparkles, M.AutoCastContext());
    add('Dependencies', Network, M.SummonDeps());
    add('Workspace', Layers, M.SetView({ view: 'workspace' }), 'View');
    add(
      'Repo Constellation',
      Orbit,
      M.SetView({ view: 'constellation' }),
      'View'
    );
    add(
      'Repo Tarot Reading',
      GalleryVerticalEnd,
      M.SetView({ view: 'tarot' }),
      'View'
    );
    if (m.submittedComparison || m.preparingComparison)
      add('Compare', Swords, M.SetView({ view: 'arena' }), 'View');
    if (m.review)
      add(
        'Risk-first review',
        FileCheck,
        M.SetView({ view: 'review' }),
        'View'
      );
    if (desktop) add('Set up agents', Cpu, M.OpenModal({ modal: 'acp' }));
    add('Open EvoKit Grimoire', BookOpen, M.OpenModal({ modal: 'evo' }));
  }
  add(
    'Toggle ' + (m.dark ? 'light' : 'dark') + ' mode',
    MoonStar,
    M.ToggleDark(),
    'Theme'
  );
  for (const theme of themes)
    add(
      'Switch theme to ' + titleCase(theme),
      Palette,
      M.SetTheme({ theme }),
      'Theme'
    );

  add('Toggle SFX', AudioLines, M.ToggleSfx());
  add('Settings', Settings2, M.OpenModal({ modal: 'settings' }));
  if (desktop && m.rootPath) add('Refresh files', RefreshCw, M.RefreshFiles());
  if (m.rootPath)
    for (const spell of ARCANE_SPELLBOOK)
      add(spell.title, BookOpen, M.ApplySpell({ id: spell.id }), 'Spellbook');
  if (desktop)
    for (const agent of allAgents(m).filter(a => a.available)) {
      add('Probe ' + agent.name, Cpu, M.ProbeAcp({ id: agent.id }), 'ACP');
      add('Use ' + agent.name, Cpu, M.SelectAgent({ id: agent.id }), 'ACP');
    }
  if (desktop)
    for (const option of getProbe(m)?.models ?? [])
      add(
        option.name,
        Cpu,
        M.SelectModel({ id: option.id }),
        'Model',
        option.id
      );
  if (desktop)
    for (const rootPath of m.recentProjects)
      add(rootPath, FolderOpen, M.OpenProject({ rootPath }), 'Recent');
  const q = m.paletteQuery.toLowerCase().trim();
  const filesOnly = q.startsWith('/');
  const query = filesOnly ? q.slice(1).trim() : q;
  const ranked = filesOnly
    ? []
    : items
        .map(item => ({ item, rank: score(item.title, query) }))
        .filter(x => Number.isFinite(x.rank));
  const chosen = new Set(m.selectedFilePaths);
  for (const path of m.files) {
    const title = relative(m, path);
    const rank = score(title, query);
    if (!Number.isFinite(rank)) continue;
    ranked.push(
      {
        rank,
        item: {
          title,
          node: FileCode,
          action: M.ReadFile({ path }),
          section: 'File',
        },
      },
      {
        rank: rank - 0.1,
        item: {
          title,
          node: FileCheck,
          action: M.ToggleFile({ path }),
          section: chosen.has(path) ? 'Unselect' : 'Select',
        },
      }
    );
    if (!query && ranked.length >= 120) break;
  }
  const result = ranked
    .sort((a, b) => b.rank - a.rank)
    .slice(0, 120)
    .map(x => x.item);
  return result;
}
const Reveal = Mount.make('RevealCommand', {}, (node: HTMLElement) =>
  Effect.sync(() => {
    node.scrollIntoView({ block: 'nearest' });
  }).pipe(Effect.andThen(Effect.never))
);
export function CommandPalette(h: H, m: AppModel) {
  const items = m.modal === 'palette' ? paletteItems(m) : [];
  return Dialog(h, {
    key: 'palette',
    props: { open: m.modal === 'palette' },
    onEmit: {
      RequestedOpen: () => M.TogglePalette(),
      RequestedClose: () =>
        m.modal === 'palette' ? M.CloseModal() : undefined,
      Settled: () => undefined,
    },
    view: d =>
      h.div.class('contents').children(
        d.portal(h.div)?.children(
          DialogBackdrop(h, d, { class: 'duration-0' }),
          DialogViewport(h, d, { class: 'items-start pt-[11vh]' }).children(
            DialogPopup(h, d, {
              size: 'lg',
              class:
                'p-0 gap-0 overflow-hidden max-w-[610px] duration-0 rw-palette',
            }).children(
              DialogTitle(h, d, { class: 'sr-only' }).children(
                'Command palette'
              ),
              h.div.class('rw-palette-search').children(
                icon(h, Search, 19),
                d
                  .initialFocus(
                    input(
                      h,
                      m,
                      'paletteQuery',
                      'Search actions, models, spells and files…'
                    )
                  )
                  .attrs({
                    role: 'combobox',
                    'aria-autocomplete': 'list',
                    'aria-expanded': 'true',
                    'aria-controls': 'command-results',
                    'aria-activedescendant': items.length
                      ? 'cmd-' + m.paletteIndex
                      : undefined,
                  }),
                key(h, 'Esc')
              ),
              h.div
                .class('rw-results thin-scrollbar')
                .attrs({
                  id: 'command-results',
                  role: 'listbox',
                  'aria-label': 'Results',
                })
                .children(
                  !items.length &&
                    h.p
                      .class('p-6 text-muted-foreground')
                      .children(
                        'No matches. Try a filename or a shorter search.'
                      ),
                  items.map((item, index) => {
                    const active = index === m.paletteIndex;
                    const option = h.button
                      .key('cmd-' + index)
                      .class('rw-result')
                      .attrs({
                        id: 'cmd-' + index,
                        role: 'option',
                        'aria-selected': active ? 'true' : 'false',
                        tabindex: '-1',
                        title: item.hint || item.title,
                      })
                      .on('pointerenter', M.SelectPalette({ index }))
                      .on('click', M.ChoosePalette({ index }));
                    return (
                      active ? option.onMount(Reveal({})) : option
                    ).children(
                      icon(h, item.node),
                      h.span.class('grow truncate').children(item.title),
                      item.hint &&
                        (item.shortcut
                          ? key(h, item.hint)
                          : h.small
                              .class('font-mono max-w-[140px] truncate')
                              .children(item.hint)),
                      h.small(item.section),
                      active && icon(h, CornerDownLeft, 13)
                    );
                  })
                ),
              h.div
                .class('rw-palette-footer')
                .children(
                  icon(h, ArrowUp, 12),
                  icon(h, ArrowDown, 12),
                  'Navigate',
                  key(h, '↵'),
                  'Run',
                  key(h, '/'),
                  'Files only'
                )
            )
          )
        )
      ),
  });
}
