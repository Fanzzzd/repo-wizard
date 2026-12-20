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
          'Describe the change. It reads your code, makes the edit and runs your check. You accept or undo.'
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
            h.strong('Read'),
            h.span('The harness picks the files your goal needs.')
          ),
          h.li(h.strong('Edit'), h.span('Your agent writes the change.')),
          h.li(
            h.strong('Check'),
            h.span('Your own test or build command runs on this machine.')
          ),
          h.li(
            h.strong('Result'),
            h.span('You accept or undo. The diff is one key away.')
          )
        )
    )
  );
}
export const EmptyWorkspace = (h: H, m: AppModel, label: string) =>
  h.div
    .class('rw-empty')
    .children(
      h.h2(label),
      h.p(
        m.loading || m.graphLoading
          ? 'Loading files…'
          : m.graphError || 'No files to show.'
      ),
      button(
        h,
        'Retry',
        M.LoadConstellation(),
        undefined,
        'outline',
        m.loading || m.graphLoading
      )
    );
