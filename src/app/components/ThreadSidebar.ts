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
  GitFork,
  Plus,
  Search,
  FolderGit2,
  X,
} from 'lucide';
import { isDemoPath } from '#lib/demo_sentinel';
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
  threadBadge,
} from '../state/threads';
import { button, icon, iconButton, input } from './controls';
import { splitter } from './Splitter';

export const branchBadge = (h: H, branch: string) =>
  h.span
    .class('rw-branch')
    .attr('title', branch)
    .children(
      icon(h, GitBranch, 12),
      h.span.class('truncate').children(branch)
    );

export function threadActions(s: ThreadSession) {
  const { id, pinned, settled, archived } = s;
  return [
    {
      title: pinned ? 'Unpin thread' : 'Pin thread',
      node: pinned ? PinOff : Pin,
      action: M.PinThread({ id, pinned: !pinned }),
    },
    {
      title: settled ? 'Unsettle thread' : 'Settle thread',
      node: settled ? Undo2 : Check,
      action: M.SettleThread({ id, settled: !settled }),
    },
    {
      title: 'Mark thread unread',
      node: Mail,
      action: M.MarkThreadUnread({ id }),
    },
    {
      title: archived ? 'Unarchive thread' : 'Archive thread',
      node: archived ? ArchiveRestore : Archive,
      action: M.ArchiveThread({ id, archived: !archived }),
    },
  ];
}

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
  const time = status === 'working' ? badge : activity(s.updatedAt);
  return h.div
    .key(id)
    .class('rw-thread-row')
    .attrs({
      'data-state': status,
      'data-unread': s.unread ? 'true' : undefined,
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
              branchBadge(h, s.branch),
              status !== 'working' &&
                h.span.class('rw-thread-status').children(badge)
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
              settled ? Undo2 : Check
            ),
          iconButton(h, 'Manage ' + title, M.EditThread({ id }), Ellipsis)
        )
    );
}

export function ThreadSidebar(h: H, m: AppModel) {
  const sample = isDemoPath(m.rootPath),
    query = m.threadFilter.trim(),
    mode = m.threadFilterMode;
  const { lists, groups } = threadGroups(m);
  const expanded = m.settledExpanded;
  const disclosure = mode === 'active' && lists.settled.length > 0;
  const filters: ThreadFilterMode[] = ['active', 'working', 'done', 'settled'];
  if (m.threads.some(s => s.archived) || mode === 'archived')
    filters.push('archived');
  if (mode === 'all') filters.push('all');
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
    .attr('aria-label', 'Threads')
    .style({ '--threads-size': m.leftRailWidth + 'px' })
    .children(
      h.div
        .class('rw-side-head')
        .children(
          !leftDrawer(m) && h.strong('Threads'),
          h.span.class('grow'),
          button(h, 'New thread', M.NewThread(), Plus).attr(
            'title',
            'New thread on the current worktree' +
              (current?.branch ? ' (' + current.branch + ')' : '')
          )
        ),
      h.div
        .class('rw-thread-filters')
        .attrs({ role: 'group', 'aria-label': 'Thread status' })
        .children(
          filters.map(filter => {
            const label = filter[0].toUpperCase() + filter.slice(1);
            const count = lists[filter].length;
            return h.button
              .key(filter)
              .attrs({
                'aria-pressed': filter === mode ? 'true' : 'false',
                'aria-label': label,
                title: label + ' (' + count + ')',
              })
              .on('click', M.SetThreadFilterMode({ mode: filter }))
              .children(
                filter === 'archived' ? icon(h, Archive, 13) : label,
                count > 0 && h.span(String(count))
              );
          })
        ),
      (m.threads.length >= 4 || !!query) &&
        h.div
          .class('rw-filter')
          .children(
            icon(h, Search, 13),
            input(h, m, 'threadFilter', 'Filter threads…'),
            query &&
              iconButton(
                h,
                'Clear thread filter',
                M.SetField({ field: 'threadFilter', value: '' }),
                X
              )
          ),
      h.div.class('rw-thread-group').children(
        icon(h, FolderGit2, 15),
        h.strong
          .class('truncate grow')
          .children(sample ? 'outbox' : basename(projectPath(m))),
        button(
          h,
          'Worktree',
          M.OpenModal({ modal: 'worktree' }),
          GitFork
        ).attrs({
          'aria-label': 'New worktree thread',
          title:
            'New thread on its own branch and folder. ' +
            m.worktrees.length +
            (m.worktrees.length === 1 ? ' worktree' : ' worktrees') +
            ' in this repository.',
        })
      ),
      h.div.class('rw-thread-list thin-scrollbar').children(
        !groups.length &&
          !disclosure &&
          h.p(
            query
              ? 'No matching threads'
              : mode === 'active'
                ? 'No active threads. New thread starts one on this worktree.'
                : 'No ' + mode + ' threads.'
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
            .attr('title', 'Git worktrees that have no thread yet')
            .children('Worktrees without a thread'),
        idleTrees.map(w =>
          h.button
            .key(w.path)
            .class('rw-worktree-start')
            .attrs({
              title: 'Start a thread in ' + w.path,
              'aria-label':
                'Start a thread on ' + (w.branch || w.head.slice(0, 8)),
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
