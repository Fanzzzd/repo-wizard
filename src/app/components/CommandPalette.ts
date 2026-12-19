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
  MessageSquare,
  Network,
  RefreshCw,
} from 'lucide';
import { M, themes, type AppMessage, type AppModel, type H } from '../types';
import { allAgents, getProbe, relative } from '../state/domain';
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
interface PaletteCache {
  query: string;
  rootPath: string;
  files: AppModel['files'];
  selected: AppModel['selectedFilePaths'];
  agents: AppModel['agents'];
  customAgents: AppModel['customAcpAgents'];
  probes: AppModel['probes'];
  selectedAgentId: string;
  recent: AppModel['recentProjects'];
  dark: boolean;
  hasReview: boolean;
  result: Item[];
}
let paletteCache: PaletteCache | null = null;

export function paletteItems(m: AppModel) {
  const hasReview = m.review !== null;
  if (
    paletteCache &&
    paletteCache.query === m.paletteQuery &&
    paletteCache.rootPath === m.rootPath &&
    paletteCache.files === m.files &&
    paletteCache.selected === m.selectedFilePaths &&
    paletteCache.agents === m.agents &&
    paletteCache.customAgents === m.customAcpAgents &&
    paletteCache.probes === m.probes &&
    paletteCache.selectedAgentId === m.selectedAgentId &&
    paletteCache.recent === m.recentProjects &&
    paletteCache.dark === m.dark &&
    paletteCache.hasReview === hasReview
  )
    return paletteCache.result;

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
  add(
    'Open folder',
    FolderOpen,
    M.OpenFolder(),
    'Workspace',
    modKey('O'),
    true
  );
  add('Auto-Cast Context', Sparkles, M.AutoCastContext());
  add('Summon Deps', Network, M.SummonDeps());
  add(
    'Cast Patch via ACP',
    WandSparkles,
    M.RunAcpSingle(),
    'Action',
    modKey('↵'),
    true
  );
  add('Launch Wizard Duel', Swords, M.RunAcpDuel());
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
  add('Patch Arena', Swords, M.SetView({ view: 'arena' }), 'View');
  if (m.review)
    add('Risk-first review', FileCheck, M.SetView({ view: 'review' }), 'View');
  add('Open ACP Providers', Cpu, M.OpenModal({ modal: 'acp' }));
  add('Open EvoKit Grimoire', BookOpen, M.OpenModal({ modal: 'evo' }));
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
  add('Toggle Quips', MessageSquare, M.ToggleQuips());
  add('Toggle SFX', AudioLines, M.ToggleSfx());
  add('Settings', Settings2, M.OpenModal({ modal: 'settings' }));
  add('Refresh files', RefreshCw, M.RefreshFiles());
  for (const spell of ARCANE_SPELLBOOK)
    add(spell.title, BookOpen, M.ApplySpell({ id: spell.id }), 'Spellbook');
  for (const agent of allAgents(m).filter(a => a.available)) {
    add('Probe ' + agent.name, Cpu, M.ProbeAcp({ id: agent.id }), 'ACP');
    add('Use ' + agent.name, Cpu, M.SelectAgent({ id: agent.id }), 'ACP');
  }
  for (const option of getProbe(m)?.models ?? [])
    add(option.name, Cpu, M.SelectModel({ id: option.id }), 'Model', option.id);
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
  paletteCache = {
    query: m.paletteQuery,
    rootPath: m.rootPath,
    files: m.files,
    selected: m.selectedFilePaths,
    agents: m.agents,
    customAgents: m.customAcpAgents,
    probes: m.probes,
    selectedAgentId: m.selectedAgentId,
    recent: m.recentProjects,
    dark: m.dark,
    hasReview,
    result,
  };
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
