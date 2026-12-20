import { Mount } from 'effect/ui';
import {
  ChevronDown,
  ChevronRight,
  ArrowDownAZ,
  ArrowDownWideNarrow,
  Check,
  Plus,
  Files,
  ListFilter,
  BookOpen,
  Network,
  Activity,
  Search,
  X,
} from 'lucide';
import { fileIcon } from './FileIcon';
import { splitter } from './Splitter';
import { formatTokenCount as fmt } from '#lib/token_estimator';
import { rightDrawer } from '../state/threads';
import { getLanguageForFilePath } from '#lib/language_service';
import { AttachMonacoEditor } from '#lib/monaco_mount';
import type { FileNode } from '../../types';
import { M, type AppModel, type H } from '../types';
import { basename, relative, sumTokens } from '../state/domain';
import { button, icon, iconButton, input } from './controls';

const counts = new WeakMap<FileNode, number>();
function fileCount(node: FileNode): number {
  if (!node.isDirectory) return 1;
  const known = counts.get(node);
  if (known !== undefined) return known;
  const n = node.children?.reduce((sum, n) => sum + fileCount(n), 0) ?? 0;
  counts.set(node, n);
  return n;
}

export function Sidebar(h: H, m: AppModel) {
  const selected = new Set(m.selectedFilePaths),
    lite = new Set(m.skeletonFilePaths),
    expanded = new Set(m.expanded);
  const query = m.filter.trim().toLowerCase();

  const folderCounts = new Map<string, number>();
  for (const item of selected) {
    const path = item.replaceAll('\\', '/');
    for (
      let i = path.lastIndexOf('/');
      i > 0;
      i = path.lastIndexOf('/', i - 1)
    ) {
      const key = path.slice(0, i);
      folderCounts.set(key, (folderCounts.get(key) ?? 0) + 1);
    }
  }
  const fileRow = (path: string, depth: number, showPath = false) => {
    const name = basename(path),
      chosen = selected.has(path);
    return h.div
      .key(path)
      .class('rw-tree-row' + (m.activeFilePath === path ? ' active' : ''))
      .style({ '--depth': String(depth) })
      .children(
        h.input
          .attrs({ type: 'checkbox', 'aria-label': 'Select ' + name })
          .checked(chosen)
          .on('change', M.ToggleFile({ path })),
        h.button
          .class('rw-file')
          .attr('title', relative(m, path))
          .on('click', M.ReadFile({ path }))
          .children(
            fileIcon(h, path),
            h.span
              .class('truncate')
              .children(showPath ? relative(m, path) : name)
          ),
        chosen &&
          h.button
            .class('rw-file-mode')
            .attrs({
              'aria-label':
                name +
                ' · Use ' +
                (lite.has(path) ? 'full content' : 'outline'),
              title: lite.has(path)
                ? 'Switch to full content'
                : 'Use source outline',
              'aria-pressed': lite.has(path) ? 'true' : 'false',
            })
            .on('click', M.ToggleSkeleton({ path }))
            .children(lite.has(path) ? 'Outline' : 'Full')
      );
  };
  function tree(
    nodes: FileNode[],
    depth: number
  ): ReturnType<typeof fileRow>[] {
    return nodes.flatMap(node => {
      const { path, name } = node;
      if (!node.isDirectory) return [fileRow(path, depth)];
      const open = expanded.has(path);
      const total = fileCount(node);
      const count = folderCounts.get(path.replaceAll('\\', '/')) ?? 0;
      return [
        h.div
          .key(path)
          .class('rw-tree-row')
          .style({ '--depth': String(depth) })
          .children(
            h.input
              .attrs({
                type: 'checkbox',
                'aria-label': 'Select folder ' + name,
                'aria-checked':
                  count && count < total
                    ? 'mixed'
                    : count && count === total
                      ? 'true'
                      : 'false',
              })
              .disabled(!total)
              .checked(!!count && count === total)
              .class(count && count < total ? 'partial' : '')
              .on('change', M.ToggleFolderFiles({ path })),
            h.button
              .class('rw-file rw-dir')
              .attrs({ title: name, 'aria-expanded': open ? 'true' : 'false' })
              .on('click', M.ToggleFolder({ path }))
              .children(
                icon(h, open ? ChevronDown : ChevronRight, 11),
                fileIcon(h, path, open),
                h.span.class('truncate').children(name)
              )
          ),
        ...(open ? tree(node.children ?? [], depth + 1) : []),
      ];
    });
  }
  const rows =
    query || m.selectedOnly
      ? m.files
          .filter(
            path =>
              (!m.selectedOnly || selected.has(path)) &&
              relative(m, path).toLowerCase().includes(query)
          )
          .map(path => fileRow(path, 0, true))
      : tree(m.fileTree?.children ?? [], 0);
  return h.aside
    .class('rw-explorer')
    .attr('aria-label', 'Files & context')
    .style({ '--explorer-size': m.rightRailWidth + 'px' })
    .children(
      h.div.class('rw-side-head').children(
        icon(h, Files),
        !rightDrawer(m) && h.strong('Files'),
        h.span.class('grow'),
        h.button
          .attrs({
            'aria-pressed': m.selectedOnly ? 'true' : 'false',
            title: 'Show selected files only',
          })
          .disabled(!selected.size)
          .on('click', M.ToggleSelectedOnly())
          .children(icon(h, ListFilter, 14), 'Selected ' + selected.size)
      ),
      h.div
        .class('rw-filter')
        .children(
          icon(h, Search, 13),
          input(h, m, 'filter', 'Filter files…'),
          query &&
            iconButton(
              h,
              'Clear filter',
              M.SetField({ field: 'filter', value: '' }),
              X
            )
        ),
      h.div
        .class('rw-tree thin-scrollbar')
        .children(
          rows.length
            ? rows
            : h.div
                .class('rw-empty-tree')
                .children(
                  m.loading
                    ? 'Opening…'
                    : m.files.length
                      ? 'No matching files'
                      : 'No files in this repository'
                )
        ),
      SelectedFiles(h, m),
      !rightDrawer(m) && splitter(h, 'explorer'),
      h.div
        .class('rw-related')
        .children(
          button(
            h,
            'Related files',
            M.SetDrawer({ drawer: 'related' }),
            Network
          ),
          button(h, 'Signals', M.SetView({ view: 'tarot' }), Activity)
        )
    );
}

function SelectedFiles(h: H, m: AppModel) {
  const files = new Map(m.context.map(f => [f.path, f]));
  const rows = m.selectedFilePaths
    .map(path => {
      const name = relative(m, path);
      return { path, name, tokens: files.get(name)?.tokens };
    })
    .sort(
      (a, b) =>
        (m.tokenSort ? (b.tokens ?? 0) - (a.tokens ?? 0) : 0) ||
        a.name.localeCompare(b.name)
    );
  return h.section
    .class('rw-selection')
    .attr('aria-label', 'Selected files')
    .children(
      splitter(h, 'selection'),
      h.div
        .class('rw-side-head')
        .children(
          h.strong('Selected files'),
          h.span.class('rw-count').children(String(rows.length)),
          h.span.class('grow'),
          iconButton(
            h,
            m.tokenSort ? 'Sort by name' : 'Sort by token count',
            M.SortContext(),
            m.tokenSort ? ArrowDownAZ : ArrowDownWideNarrow
          )
        ),
      h.div.class('rw-picked thin-scrollbar').children(
        !rows.length && h.p('Check files above to include them in the task.'),
        rows.map(({ name, path, tokens }) =>
          h.div
            .key(path)
            .class('rw-picked-row')
            .children(
              h.button
                .class('rw-file')
                .attrs({ title: name, 'aria-label': 'View ' + name })
                .on('click', M.ReadFile({ path }))
                .children(
                  fileIcon(h, path),
                  h.span.class('truncate grow').children(name),
                  h.small(tokens === undefined ? '…' : fmt(tokens))
                ),
              iconButton(h, 'Remove ' + name, M.ToggleFile({ path }))
            )
        )
      ),
      h.div.class('rw-total').children(
        h.button
          .attr('title', 'Context budget and prompt options')
          .on('click', M.OpenModal({ modal: 'context' }))
          .children(
            h.strong(
              m.contextPending
                ? 'Reading…'
                : '~' + fmt(sumTokens(m)) + ' tokens'
            )
          ),
        button(
          h,
          m.contextBusy ? 'Finding…' : 'Auto-select',
          M.AutoCastContext(),
          Search,
          'ghost',
          m.contextBusy || m.contextPending
        )
      )
    );
}
export function FileViewer(h: H, m: AppModel) {
  const path = m.activeFilePath;
  const selected = !!path && m.selectedFilePaths.includes(path);
  const language = path ? getLanguageForFilePath(path) : undefined;
  return h.div.class('rw-file-view').children(
    h.div
      .class('rw-file-toolbar')
      .children(
        path
          ? [
              fileIcon(h, path),
              h.strong
                .class('truncate grow')
                .attr('title', path)
                .children(relative(m, path)),
              button(
                h,
                selected ? 'In context' : 'Add to context',
                M.ToggleFile({ path }),
                selected ? Check : Plus,
                'ghost',
                false,
                { pressed: selected }
              ).attr(
                'title',
                selected ? 'Remove from context' : 'Add to context'
              ),
              selected &&
                button(
                  h,
                  m.skeletonFilePaths.includes(path) ? 'Outline' : 'Full',
                  M.ToggleSkeleton({ path }),
                  undefined,
                  'outline'
                ).attr('title', 'Switch between full content and outline'),
              iconButton(h, 'Close file', M.CloseFile()),
            ]
          : h.strong('File preview')
      ),
    !path
      ? h.div
          .class('rw-empty')
          .children(
            icon(h, BookOpen, 30),
            h.h2('Open a file to preview it'),
            button(h, 'Find file', M.FindFile(), Search, 'outline')
          )
      : m.fileError
        ? h.p
            .attr('role', 'alert')
            .children(m.fileError, button(h, 'Retry', M.ReadFile({ path })))
        : m.fileLoading
          ? h.div
              .class('rw-viewer-loading')
              .attrs({ role: 'status', 'aria-live': 'polite' })
              .children('Loading ' + basename(path) + '…')
          : m.media?.startsWith('image/')
            ? h.img
                .class('rw-media')
                .attrs({ src: m.content, alt: basename(path) })
            : m.media?.startsWith('video/')
              ? h.video
                  .class('rw-media')
                  .attrs({ src: m.content, controls: '' })
              : m.media
                ? h.p.class('p-6').children(m.content)
                : h.div
                    .key('file-editor')
                    .class('rw-editor')
                    .onMount(
                      AttachMonacoEditor({
                        content: m.content,
                        language: language ?? 'plaintext',
                        dark: m.dark,
                        readOnly: true,
                      }).pipe(
                        Mount.map(content => M.EditorChanged({ content }))
                      )
                    ),
    path &&
      !m.fileLoading &&
      !m.fileError &&
      h.div
        .class('rw-status')
        .children(
          h.span(
            m.media ||
              ({ javascript: 'JavaScript', typescript: 'TypeScript' }[
                language ?? ''
              ] ??
                language ??
                'Plain text')
          ),
          !m.media && h.span(m.content.split('\n').length + ' lines'),
          h.span.class('grow'),
          h.span('Read only')
        )
  );
}
