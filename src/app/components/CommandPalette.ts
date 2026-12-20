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
  GitFork,
  Plus,
  Clipboard,
  ArrowUp,
  CornerDownLeft,
  Search,
  type IconNode,
  Play,
  FileCode,
  FolderOpen,
  Orbit,
  Layers,
  ListFilter,
  GalleryVerticalEnd,
  MoonStar,
  Palette,
  BookOpen,
  AudioLines,
  Settings2,
  Cpu,
  Terminal,
  SearchCode,
  FileCheck,
  Network,
  RefreshCw,
} from 'lucide';
import { M, themes, type AppMessage, type AppModel, type H } from '../types';
import {
  allAgents,
  checkBusy,
  closedLoop,
  getProbe,
  relative,
  taskAction,
  isIdle,
  canRunTask,
  runReadiness,
} from '../state/domain';
import { activeThread } from '../state/threads';
import { threadActions, threadFilters } from './ThreadSidebar';
import { fileIcon } from './FileIcon';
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
const aliases = new Map([
  ['Prompt rules', 'meta prompts context extras file tree git diff'],
  ['Run check', 'verify test terminal'],
  ['Task', 'workspace compose'],
  ['Dependency map', 'repo constellation gravity ghosts'],
  ['Repository signals', 'repo tarot reading arcana'],
  ['Auto-select files', 'find relevant files auto-cast context auto-summon'],
  ['Dependencies', 'summon deps'],
  ['EvoKit records', 'evokit grimoire'],
  ['Set up agents', 'acp providers'],
  ['Review', 'risk-first review'],
  ['Toggle sounds', 'toggle sfx'],
  ['Fix a bug', 'bug exorcism'],
  ['Refactor', 'refactor scalpel'],
  ['Add tests', 'test forge'],
  ['Optimize performance', 'sota alchemy'],
  ['Review architecture', 'architecture roast'],
  ['Explain code flow', 'codebase lore'],
]);
type Ranked = { item: Item; rank: number };
let cache:
  | {
      query: string;
      files: AppModel['files'];
      selected: AppModel['selectedFilePaths'];
      root: string;
      ranked: Ranked[];
    }
  | undefined;
function rankFiles(m: AppModel, query: string) {
  if (
    cache &&
    cache.query === query &&
    cache.root === m.rootPath &&
    cache.files === m.files &&
    cache.selected === m.selectedFilePaths
  )
    return cache.ranked;
  const ranked: Ranked[] = [];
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

  const matches = ranked.sort((a, b) => b.rank - a.rank).slice(0, 120);
  cache = {
    query,
    root: m.rootPath,
    files: m.files,
    selected: m.selectedFilePaths,
    ranked: matches,
  };
  return matches;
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
    add('Try the sample project', Layers, M.LoadDemoWorkspace());
  if (m.rootPath) {
    if (
      isDemoPath(m.rootPath)
        ? m.view === 'workspace' &&
          m.taskMode === 'single' &&
          !m.review &&
          isIdle(m) &&
          !!m.instructions.trim()
        : canRunTask(m)
    ) {
      const run = taskAction(m);
      add(run.label, Play, run.message, 'Current task', modKey('↵'), true);
    }
    const ready = runReadiness(m);
    if (
      desktop &&
      m.view === 'workspace' &&
      (ready.kind === 'connect' || ready.kind === 'failed')
    )
      add(ready.label, Cpu, M.ConnectAgents(), 'Current task');
    if (desktop && m.review && !m.checkRun && !checkBusy(m) && !m.reviewBusy)
      add(
        'Run check',
        Play,
        m.view === 'review' ? M.RunReviewCheck() : M.CheckAgain(),
        'Current task'
      );
    if (!closedLoop(m))
      add('Auto-select files', SearchCode, M.AutoCastContext());
    add('Dependencies', Network, M.SummonDeps());
    add('Task', Layers, M.SetView({ view: 'workspace' }), 'View');
    add('Task history', BookOpen, M.Panel({ panel: 'history' }), 'View');
    if (m.activeThreadId) {
      add('New task', Plus, M.NewThread());
      add(
        'New task in a worktree',
        GitFork,
        M.OpenModal({ modal: 'worktree' })
      );
      const current = activeThread(m);
      if (current)
        for (const { title, node, action } of threadActions(current))
          add(title, node, action);
      for (const mode of threadFilters)
        if (mode !== m.threadFilterMode)
          add(
            'Show ' + mode + ' tasks',
            ListFilter,
            M.SetThreadFilterMode({ mode })
          );
      for (const s of m.threads)
        if (s.id !== m.activeThreadId)
          add(
            s.title + ' · ' + s.branch,
            GitFork,
            M.SelectThread({ id: s.id }),
            'View'
          );
    }
    add('Dependency map', Orbit, M.SetView({ view: 'constellation' }), 'View');
    add(
      'Repository signals',
      GalleryVerticalEnd,
      M.SetView({ view: 'tarot' }),
      'View'
    );
    if (m.review) add('Diff', FileCheck, M.SetView({ view: 'review' }), 'View');
    add(
      m.terminalOpen ? 'Hide terminal' : 'Terminal',
      Terminal,
      M.ToggleTerminal(),
      'Tools',
      modKey('J'),
      true
    );
    add('Files', FileCode, M.ToggleRightRail(), 'View');
    add('Prompt rules', BookOpen, M.OpenModal({ modal: 'meta' }));
    if (m.view === 'review')
      add(
        'File details',
        FileCode,
        M.SetDrawer({ drawer: 'file' }),
        'Current task'
      );
    if (m.view === 'workspace') {
      if (closedLoop(m) && !isDemoPath(m.rootPath) && isIdle(m) && !m.review)
        add(
          'Ask a question (no edits)',
          BookOpen,
          M.AskQuestion(),
          'Current task'
        );
      if (!closedLoop(m))
        add(
          m.taskMode === 'clipboard' ? 'Preview prompt' : 'Preview agent input',
          BookOpen,
          M.PreviewPrompt(),
          'Current task'
        );
      if (
        m.legacyClipboardEnabled &&
        m.taskMode === 'clipboard' &&
        m.panel === 'compose' &&
        isIdle(m) &&
        !m.loading &&
        !m.contextBusy &&
        !m.contextPending
      ) {
        add(
          'Generate & Copy Prompt',
          Clipboard,
          M.CopyPrompt(),
          'Current task',
          modKey('↵'),
          true
        );
      }
    }
    for (const entry of m.promptHistory.slice(0, 5))
      add(
        entry.instructions,
        BookOpen,
        M.RestoreHistory({ id: entry.id }),
        'Recent'
      );
    add('EvoKit records', BookOpen, M.OpenModal({ modal: 'evo' }));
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

  add('Toggle sounds', AudioLines, M.ToggleSfx(), 'Tools');
  if (desktop) add('Set up agents', Cpu, M.OpenModal({ modal: 'acp' }));
  add('Settings', Settings2, M.OpenModal({ modal: 'settings' }), 'Tools');
  if (desktop && m.rootPath) add('Refresh files', RefreshCw, M.RefreshFiles());
  if (m.rootPath)
    for (const spell of ARCANE_SPELLBOOK)
      add(spell.title, BookOpen, M.ApplySpell({ id: spell.id }), 'Templates');
  if (desktop)
    for (const agent of allAgents(m).filter(a => a.available)) {
      if (!getProbe(m, agent.id)?.ok)
        add('Connect ' + agent.name, Cpu, M.ProbeAcp({ id: agent.id }), 'ACP');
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
  if (!q) {
    const groups = ['Current task', 'Recent', 'Tools'];
    return items
      .map(x => ({
        ...x,
        section:
          x.section === 'Recent'
            ? 'Recent'
            : ['View', 'Current task', 'Action'].includes(x.section)
              ? 'Current task'
              : 'Tools',
      }))
      .sort((a, b) => groups.indexOf(a.section) - groups.indexOf(b.section))
      .slice(0, 120);
  }
  const ranked = filesOnly
    ? []
    : items
        .map(item => ({
          item,
          rank: Math.max(
            score(item.title, query),
            score(
              (item.section === 'Templates' ? 'spellbook ' : '') +
                (aliases.get(item.title) ?? ''),
              query
            ) - 10
          ),
        }))
        .filter(x => Number.isFinite(x.rank));
  if (query || filesOnly) ranked.push(...rankFiles(m, query));
  if (filesOnly && ranked.length < 120 && m.diskMatches.length) {
    const shown = new Set(ranked.map(({ item }) => item.title));
    for (const path of m.diskMatches) {
      const title = relative(m, path);
      if (shown.has(title)) continue;
      shown.add(title);
      ranked.push({
        item: {
          title,
          section: 'File',
          action: M.ReadFile({ path }),
          node: FileCode,
        },
        rank: -Infinity,
      });
    }
  }
  const result = ranked
    .sort((a, b) => b.rank - a.rank)
    .slice(0, 120)
    .map(x => x.item);
  return result;
}
// Keep a queued click or Enter bound to the exact label and action that were shown.
export function paletteChoice(
  m: AppModel,
  index: number,
  item = paletteItems(m)[index]
) {
  const run = item?.action._tag === 'RunAcpSingle';
  const expected = JSON.stringify([
    item?.title,
    item?.action,
    run
      ? [
          m.taskMode,
          m.verifyCmd,
          m.autoVerify,
          m.maxTurns,
          m.selectedAgentId,
          m.selectedModelId,
        ]
      : null,
  ]);
  return M.ChoosePalette({ index, expected });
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
                'p-0 gap-0 overflow-hidden max-w-[608px] duration-0 rw-palette',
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
                      'Search commands, files and agents…'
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
                      .on('click', paletteChoice(m, index, item));
                    const heading =
                      !m.paletteQuery.trim() &&
                      item.section !== items[index - 1]?.section;
                    return h.div
                      .class('rw-command-row')
                      .children(
                        heading &&
                          h.div
                            .class('rw-group-label')
                            .attr('role', 'presentation')
                            .children(item.section),
                        (active ? option.onMount(Reveal({})) : option).children(
                          item.action._tag === 'ReadFile' ||
                            item.action._tag === 'ToggleFile'
                            ? fileIcon(h, item.action.path)
                            : icon(h, item.node),
                          h.span.class('grow truncate').children(item.title),
                          item.hint &&
                            (item.shortcut
                              ? key(h, item.hint)
                              : h.small
                                  .class('font-mono max-w-[140px] truncate')
                                  .children(item.hint)),
                          !!m.paletteQuery.trim() && h.small(item.section),
                          active && icon(h, CornerDownLeft, 13)
                        )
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
