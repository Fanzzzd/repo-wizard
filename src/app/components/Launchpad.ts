import { isTauri } from '@tauri-apps/api/core';
import { ArrowRight, FolderOpen } from 'lucide';
import { M, type AppModel, type H } from '../types';
import { allAgents, basename } from '../state/domain';
import { button } from './controls';

export function Launchpad(h: H, m: AppModel) {
  const desktop = isTauri(),
    recent = desktop ? m.recentProjects.slice(0, 5) : [];
  const open = desktop ? M.OpenFolder() : M.LoadDemoWorkspace();
  const found = allAgents(m).filter(a => a.available);
  return h.div.class('rw-start').children(
    h.div.class('rw-start-inner').children(
      h.section().children(
        h.img
          .class('rw-launch-icon')
          .attrs({ src: '/wand.svg', alt: '', width: '84', height: '84' }),
        h.h1('Repo Wizard'),
        h.p.class('rw-start-kind').children('A new kind of coding harness.'),
        h.p(
          'Your agent works in a private copy of your folder. Your check runs in a second, fresh copy. Your folder changes only when you accept, and the verdict comes only from what the check did.'
        ),
        h.div
          .class('rw-actions')
          .children(
            button(
              h,
              desktop ? 'Open repository' : 'Try the sample project',
              open,
              desktop ? FolderOpen : ArrowRight,
              'brand',
              m.loading
            ),
            desktop &&
              button(
                h,
                'Set up agents',
                M.OpenModal({ modal: 'acp' }),
                undefined,
                'outline',
                m.loading
              )
          ),
        h.small
          .class('rw-start-note')
          .attr('role', desktop ? 'status' : undefined)
          .children(
            !desktop
              ? 'A recorded run. Nothing executes in the browser.'
              : m.discovering
                ? 'Looking for local ACP agents…'
                : found.length
                  ? 'Found ' +
                    found.length +
                    (found.length === 1
                      ? ' local agent: '
                      : ' local agents: ') +
                    found
                      .slice(0, 3)
                      .map(a => a.name)
                      .join(', ') +
                    (found.length > 3 ? ' and more' : '') +
                    '. Connect one after you open a repository.'
                  : 'No local ACP agent found yet. Set up agents to add one.'
          ),
        m.loading &&
          h.p
            .attr('role', 'status')
            .children(
              'Opening ' + basename(m.openingPath || 'repository') + '…'
            ),
        m.openError &&
          h.div
            .attr('role', 'alert')
            .children(
              m.openError,
              button(
                h,
                'Retry',
                desktop && m.openingPath
                  ? M.OpenProject({ rootPath: m.openingPath })
                  : open,
                undefined,
                'outline'
              )
            ),
        !!recent.length &&
          h.div.class('rw-recents').children(
            h.h2('Recent repositories'),
            recent.map(rootPath =>
              h.button
                .disabled(m.loading)
                .attr('title', rootPath)
                .on('click', M.OpenProject({ rootPath }))
                .children(
                  h.strong(basename(rootPath)),
                  h.small
                    .class('truncate')
                    .children(rootPath.slice(0, -basename(rootPath).length))
                )
            )
          )
      ),
      h.ol
        .class('rw-flow')
        .attr('aria-label', 'How a task runs')
        .children(
          h.li(
            h.strong('Copy'),
            h.span('The harness makes a private copy of your folder.')
          ),
          h.li(
            h.strong('Agent'),
            h.span('Your agent edits that copy with its own tools.')
          ),
          h.li(
            h.strong('Check'),
            h.span('Your test or build command runs in a second, fresh copy.')
          ),
          h.li(
            h.strong('Result'),
            h.span('You accept or discard. Accept can be undone.')
          )
        )
    )
  );
}
