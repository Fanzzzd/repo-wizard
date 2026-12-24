import {
  Archive,
  ArchiveRestore,
  Check,
  ChevronDown,
  ChevronRight,
  Ellipsis,
  Mail,
  Pin,
  PinOff,
  Undo2,
  GitBranch,
  GitBranchPlus,
  ListFilter,
  Plus,
  Search,
  FolderGit2,
  X,
} from 'lucide';
import { Popover } from 'effect/ui/kit';
import { PopoverPopup, PopoverPositioner } from '#ui/popover';
import { isDemoPath, SAMPLE_NAME } from '#lib/demo_sentinel';
import {
  M,
  type H,
  type AppModel,
  type ThreadSession,
  type ThreadFilterMode,
} from '../types';
import { basename } from '../state/domain';
import {
  threadGroups,
  threadStatus,
  leftDrawer,
  projectPath,
  resumeBlock,
  threadBadge,
} from '../state/threads';
import { icon, iconButton, input } from './controls';
import { splitter } from './Splitter';

export function threadActions(m: AppModel, s: ThreadSession) {
  const { id, pinned, settled, archived } = s;
  const blocked = resumeBlock(m, s);
  return [
    {
      title: pinned ? 'Unpin task' : 'Pin task',
      node: pinned ? PinOff : Pin,
      action: M.PinThread({ id, pinned: !pinned }),
    },
    {
      title: settled ? 'Unsettle task' : 'Settle task',
      node: settled ? Undo2 : Check,
      action: M.SettleThread({ id, settled: !settled }),
      reason: settled ? blocked : undefined,
    },
    {
      title: 'Mark task unread',
      node: Mail,
      action: M.MarkThreadUnread({ id }),
    },
    {
      title: archived ? 'Unarchive task' : 'Archive task',
      node: archived ? ArchiveRestore : Archive,
      action: M.ArchiveThread({ id, archived: !archived }),
      reason: archived ? blocked : undefined,
    },
  ];
}

/** Every status the list can show. `active` is the default view. */
export const threadFilters: readonly ThreadFilterMode[] = [
  'active',
  'working',
  'done',
  'settled',
  'archived',
  'all',
];
export const filterLabel = (mode: ThreadFilterMode) =>
  mode[0].toUpperCase() + mode.slice(1);
const headId = 'rw-threads-head';

function activity(updatedAt: number) {
  const minutes = Math.floor((Date.now() - updatedAt) / 60000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return minutes + 'm';
  if (minutes < 1440) return Math.floor(minutes / 60) + 'h';
  return Math.floor(minutes / 1440) + 'd';
}

function threadRow(h: H, m: AppModel, s: ThreadSession) {
  const { id, title, settled } = s;
  const status = threadStatus(s);
  const badge = threadBadge(s);
  // A run takes the time slot. Its agent count, if any, takes the status slot.
  const [time, detail] =
    status === 'working' ? badge.split(' · ') : [activity(s.updatedAt), badge];
  return h.div
    .key(id)
    .class('rw-thread-row')
    .attrs({
      'data-state': status,
      'data-unread': s.unread ? 'true' : undefined,
      'data-settled': settled || s.archived ? 'true' : undefined,
    })
    .children(
      h.button
        .class('rw-thread')
        .attrs({
          title: title + ' · ' + s.worktreePath,
          'aria-current': id === m.activeThreadId ? 'true' : undefined,
          'aria-label': title,
          'aria-description': [
            s.unread && 'Unread',
            s.branch,
            badge,
            s.pinned && 'Pinned',
            settled && 'Settled',
            s.archived && 'Archived',
          ]
            .filter(Boolean)
            .join(', '),
        })
        .on('click', M.SelectThread({ id }))
        .children(
          h.span
            .class('rw-thread-heading')
            .children(
              h.span.class('rw-thread-dot'),
              h.strong.class('truncate').children(title),
              h.small(time)
            ),
          h.span
            .class('rw-thread-meta')
            .children(
              h.span.class('rw-thread-branch truncate').children(s.branch),
              detail && h.span.class('rw-thread-status').children(detail)
            )
        ),
      h.div
        .class('rw-thread-actions')
        .children(
          status !== 'working' &&
            iconButton(
              h,
              (settled ? 'Unsettle ' : 'Settle ') + title,
              M.SettleThread({ id, settled: !settled }),
              settled ? Undo2 : Check,
              settled ? resumeBlock(m, s) : undefined
            ),
          iconButton(h, 'Manage ' + title, M.EditThread({ id }), Ellipsis)
        )
    );
}

/** Search and status live behind one header icon, so an unfiltered list
 *  carries no filter chrome at all. */
function filterMenu(
  h: H,
  m: AppModel,
  lists: ReturnType<typeof threadGroups>['lists']
) {
  const query = m.threadFilter.trim(),
    mode = m.threadFilterMode;
  return Popover(h, {
    key: 'threads',
    props: {
      open: m.menu === 'threads',
      side: 'bottom',
      align: 'start',
      anchor: headId,
      sideOffset: 2,
      alignOffset: 8,
    },
    onEmit: {
      RequestedOpen: () => M.Menu({ menu: 'threads' }),
      RequestedClose: () =>
        m.menu === 'threads' ? M.Menu({ menu: null }) : undefined,
      Settled: () => undefined,
    },
    view: p =>
      h.div.class('flex').children(
        p
          .trigger({
            element: h.button.class('rw-menu-trigger').attrs({
              title: 'Search and filter tasks',
              'aria-label': 'Filter tasks',
              'data-active': mode !== 'active' || query ? 'true' : undefined,
            }),
          })
          .children(icon(h, ListFilter, 15)),
        p.portal(h.div)?.children(
          PopoverPositioner(h, p).children(
            PopoverPopup(h, p, {
              class: 'p-1.5 gap-0.5 rw-popup rw-thread-filter-menu',
            }).children(
              p.title(h.h2.class('sr-only')).children('Filter tasks'),
              h.div
                .class('rw-filter')
                .children(
                  icon(h, Search, 13),
                  input(h, m, 'threadFilter', 'Search tasks…'),
                  query &&
                    iconButton(
                      h,
                      'Clear search',
                      M.SetField({ field: 'threadFilter', value: '' }),
                      X
                    )
                ),
              threadFilters.map(filter => {
                const label = filterLabel(filter),
                  count = lists[filter].length;
                return h.button
                  .key(filter)
                  .class('rw-option')
                  .attrs({
                    'aria-pressed': filter === mode ? 'true' : 'false',
                    'aria-label': label,
                    title: label + ' (' + count + ')',
                  })
                  .on('click', M.SetThreadFilterMode({ mode: filter }))
                  .children(
                    h.span.class('grow').children(label),
                    count > 0 && h.small(String(count)),
                    h.span
                      .class('rw-option-check')
                      .children(filter === mode && icon(h, Check, 14))
                  );
              })
            )
          )
        )
      ),
  });
}

export function ThreadSidebar(h: H, m: AppModel) {
  const sample = isDemoPath(m.rootPath),
    query = m.threadFilter.trim(),
    mode = m.threadFilterMode;
  const { lists, groups } = threadGroups(m);
  const expanded = m.settledExpanded;
  const disclosure = mode === 'active' && lists.settled.length > 0;
  const current = m.worktrees.find(w => w.path === m.rootPath);
  const unused = m.worktrees.filter(
    w =>
      !w.isBare &&
      !w.prunable &&
      !m.threads.some(s => s.worktreePath === w.path)
  );
  const idleTrees = !query && mode === 'active' ? unused : [];
  return h.aside
    .class('rw-threads')
    .attr('aria-label', 'Tasks')
    .style({ '--threads-size': m.leftRailWidth + 'px' })
    .children(
      h.div
        .class('rw-side-head')
        .attr('id', headId)
        .children(
          icon(h, FolderGit2, 15),
          h.strong
            .class('truncate grow')
            .attr(
              'title',
              sample
                ? SAMPLE_NAME + ' · Sample · nothing runs here'
                : projectPath(m)
            )
            .children(sample ? SAMPLE_NAME : basename(projectPath(m))),
          filterMenu(h, m, lists),
          iconButton(
            h,
            'New task in a worktree',
            M.OpenModal({ modal: 'worktree' }),
            GitBranchPlus
          ).attr(
            'title',
            'New task in a worktree: its own branch and folder. ' +
              m.worktrees.length +
              (m.worktrees.length === 1 ? ' worktree' : ' worktrees') +
              ' in this repository.'
          ),
          iconButton(h, 'New task', M.NewThread(), Plus).attr(
            'title',
            'New task in this folder' +
              (current?.branch ? ' (' + current.branch + ')' : '')
          )
        ),
      (mode !== 'active' || !!query) &&
        h.div
          .class('rw-thread-filtered')
          .children(
            h.span
              .class('truncate')
              .children(
                h.small('Filter'),
                ' ' +
                  [
                    mode !== 'active' && filterLabel(mode),
                    query && `“${query}”`,
                  ]
                    .filter(Boolean)
                    .join(' · ')
              ),
            iconButton(h, 'Clear task filter', M.ResetThreadFilter(), X)
          ),
      h.div.class('rw-thread-list thin-scrollbar').children(
        !groups.length &&
          !disclosure &&
          h.p(
            query
              ? 'No matching tasks'
              : mode === 'active'
                ? 'No active tasks. Press + to start one in this folder.'
                : mode === 'all'
                  ? 'No tasks.'
                  : 'No ' + mode + ' tasks.'
          ),
        groups.map(({ title, items }) =>
          h.div.key(title || mode).children(
            title && h.h3.class('rw-thread-label').children(title),
            items.map(s => threadRow(h, m, s))
          )
        ),
        disclosure &&
          h.button
            .class('rw-thread-label')
            .attr('aria-expanded', expanded ? 'true' : 'false')
            .on('click', M.ToggleSettled())
            .children(
              icon(h, expanded ? ChevronDown : ChevronRight, 12),
              'Settled (' + lists.settled.length + ')'
            ),
        disclosure && expanded && lists.settled.map(s => threadRow(h, m, s)),
        idleTrees.length > 0 &&
          h.h3
            .class('rw-thread-label')
            .attr('title', 'Git worktrees that have no task yet')
            .children('Worktrees without a task'),
        idleTrees.map(w =>
          h.button
            .key(w.path)
            .class('rw-worktree-start')
            .attrs({
              title: 'Start a task in ' + w.path,
              'aria-label':
                'Start a task on ' + (w.branch || w.head.slice(0, 8)),
            })
            .on('click', M.NewThreadInWorktree({ worktreePath: w.path }))
            .children(
              icon(h, GitBranch, 12),
              h.span
                .class('truncate grow')
                .children(w.branch || w.head.slice(0, 8)),
              icon(h, Plus, 13)
            )
        )
      ),
      !sample &&
        h.div
          .class('rw-thread-foot')
          .children(
            m.gitStatus
              ? m.gitStatus.hasStagedChanges || m.gitStatus.hasUnstagedChanges
                ? 'Uncommitted changes'
                : 'No tracked changes'
              : 'Local folder'
          ),
      !leftDrawer(m) && splitter(h, 'threads')
    );
}
