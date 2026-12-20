import { isTauri } from '@tauri-apps/api/core';
import { FolderOpen } from 'lucide';
import { M, type AppModel, type H } from '../types';
import { basename } from '../state/domain';
import { button } from './controls';
import { SourceMark } from './SourceMark';

export function Launchpad(h: H, m: AppModel) {
  const desktop = isTauri(),
    recent = desktop ? m.recentProjects.slice(0, 5) : [];
  const open = desktop ? M.OpenFolder() : M.LoadDemoWorkspace();
  return h.div.class('rw-start').children(
    h.div.class('rw-start-inner').children(
      h.section().children(
        h.img
          .class('rw-launch-icon')
          .attrs({ src: '/wand.svg', alt: '', width: '84', height: '84' }),
        h.h1('Repo Wizard'),
        h.p(
          'Connect a local coding agent to your repository. Run a task, compare patches and review each change.'
        ),
        h.div
          .class('rw-actions')
          .children(
            !desktop &&
              h.a
                .class('rw-sample-link')
                .attr('href', '?demo=1')
                .children('Open sample workspace'),
            button(
              h,
              desktop ? 'Open repository' : 'Try sample comparison',
              open,
              desktop ? FolderOpen : undefined,
              desktop ? 'brand' : 'outline',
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
        h.small(
          desktop
            ? 'Open a folder, then choose a trusted ACP provider.'
            : 'Runs in memory. No provider needed.'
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
      h.table
        .class('rw-example')
        .children(
          h.thead(
            h.tr(h.th.attr('colspan', '2').children('Example selection'))
          ),
          h.tbody(
            ['deliver.js', 'deliver.test.js', 'retry.js'].map((file, i) =>
              h.tr(
                h.td(file),
                h.td(
                  h.span
                    .class('rw-marks')
                    .children(
                      i === 2
                        ? '= Identical'
                        : [SourceMark(h, 'A', !i), SourceMark(h, 'B', i === 1)]
                    )
                )
              )
            )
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
