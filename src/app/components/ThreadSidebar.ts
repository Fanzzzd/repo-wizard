import {
  Ellipsis,
  GitBranch,
  GitFork,
  Plus,
  Search,
  FolderGit2,
  X,
} from 'lucide';
import { isDemoPath } from '#lib/demo_sentinel';
import { M, type H, type AppModel } from '../types';
import { basename } from '../state/domain';
import {
  activeRound,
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

export function ThreadSidebar(h: H, m: AppModel) {
  const sample = isDemoPath(m.rootPath),
    query = m.threadFilter.trim().toLowerCase();
  const visible = m.threads.filter(s =>
    (s.title + ' ' + s.branch).toLowerCase().includes(query)
  );
  const unused = m.worktrees.filter(
    w =>
      !w.isBare &&
      !w.prunable &&
      !m.threads.some(s => s.worktreePath === w.path)
  );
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
          button(h, 'New', M.NewThread(), Plus).attr(
            'title',
            'New thread on this worktree'
          ),
          iconButton(
            h,
            'New worktree thread',
            M.OpenModal({ modal: 'worktree' }),
            GitFork
          )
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
      h.div
        .class('rw-thread-group')
        .children(
          icon(h, FolderGit2, 15),
          h.strong
            .class('truncate grow')
            .children(sample ? 'outbox' : basename(projectPath(m))),
          h.small(
            m.worktrees.length +
              ' worktree' +
              (m.worktrees.length === 1 ? '' : 's')
          )
        ),
      h.div.class('rw-thread-list thin-scrollbar').children(
        !visible.length && query && h.p('No matching threads'),
        visible.map(s => {
          const current = s.id === m.activeThreadId;
          return h.div
            .key(s.id)
            .class('rw-thread-row')
            .children(
              h.button
                .class('rw-thread')
                .attrs({
                  title: s.title + ' · ' + s.worktreePath,
                  'aria-current': current ? 'true' : undefined,
                  'aria-label': s.title,
                })
                .on('click', M.SelectThread({ id: s.id }))
                .children(
                  h.strong.class('truncate').children(s.title),
                  h.span
                    .class('rw-thread-meta')
                    .children(
                      branchBadge(h, s.branch),
                      h.span
                        .class('rw-thread-status')
                        .attr('data-state', activeRound(s).status)
                        .children(threadBadge(s))
                    )
                ),
              iconButton(
                h,
                'Manage ' + s.title,
                M.EditThread({ id: s.id }),
                Ellipsis
              )
            );
        }),
        !query &&
          unused.map(w =>
            button(
              h,
              w.branch || w.head.slice(0, 8),
              M.NewThreadInWorktree({ worktreePath: w.path }),
              Plus
            ).attr('title', 'Start a thread in ' + w.path)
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
