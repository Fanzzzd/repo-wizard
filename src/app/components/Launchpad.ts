import { isTauri } from '@tauri-apps/api/core';
import { ArrowRight, FolderOpen } from 'lucide';
import { M, type AppModel, type H } from '../types';
import { allAgents, basename } from '../state/domain';
import { button } from './controls';
import { SourceMark } from './SourceMark';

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
        h.p(
          'Give a local coding agent a task in your repository. Compare its patches file by file, then review and apply each change.'
        ),
        h.div
          .class('rw-actions')
          .children(
            button(
              h,
              desktop ? 'Open repository' : 'Try sample comparison',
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
              ? 'Runs in memory. No agent or account needed.'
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
            h.strong('Write the task'),
            h.span('Pick files as Full or Outline to fit the token budget.')
          ),
          h.li(
            h.strong('Run one agent, or compare 2 to 4'),
            h.span('Pick the better version of each file.'),
            h.div
              .class('rw-flow-picks')
              .children(
                ['deliver.js', 'deliver.test.js', 'retry.js'].map((file, i) =>
                  h.div(
                    h.code(file),
                    h.span
                      .class('rw-marks')
                      .children(
                        i === 2
                          ? '= Identical'
                          : [
                              SourceMark(h, 'A', !i),
                              SourceMark(h, 'B', i === 1),
                            ]
                      )
                  )
                )
              )
          ),
          h.li(
            h.strong('Review, check, apply'),
            h.span('Diff against a snapshot. Apply or revert file by file.')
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
