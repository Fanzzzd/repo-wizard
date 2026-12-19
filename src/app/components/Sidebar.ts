import { Mount } from 'effect/ui';
import {
  ChevronDown,
  ChevronRight,
  FileBraces,
  FileCode,
  FileText,
  Folder,
  FolderOpen,
  Network,
  Search,
  X,
} from 'lucide';
import { formatTokenCount as fmt } from '#lib/token_estimator';
import { getLanguageForFilePath } from '#lib/language_service';
import { AttachMonacoEditor } from '#lib/monaco_mount';
import type { FileNode } from '../../types';
import { M, type AppModel, type H } from '../types';
import { basename, relative, savings, sumTokens } from '../state/domain';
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
  const saved = savings(m);
  const folderCounts = new Map<string, number>();
  for (const path of selected) {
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
      chosen = selected.has(path),
      lang = getLanguageForFilePath(path);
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
            h.span
              .attr('data-lang', lang ?? '')
              .children(
                icon(
                  h,
                  lang === 'json'
                    ? FileBraces
                    : lang && lang !== 'markdown'
                      ? FileCode
                      : FileText,
                  14
                )
              ),
            h.span
              .class('truncate')
              .children(showPath ? relative(m, path) : name)
          ),
        chosen &&
          h.button
            .class('rw-skel')
            .attrs({
              title: lite.has(path)
                ? 'Switch to full content'
                : 'Use a structural skeleton',
              'aria-pressed': lite.has(path) ? 'true' : 'false',
            })
            .on('click', M.ToggleSkeleton({ path }))
            .children(lite.has(path) ? 'Skel' : 'Full')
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
      const count = folderCounts.get(path) ?? 0;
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
                icon(h, open ? FolderOpen : Folder, 14),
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
  return h.aside.class('rw-sidebar').children(
    h.div.class('rw-side-head').children(
      h.strong('Explorer'),
      h.span.class('grow'),
      h.button
        .attrs({
          'aria-pressed': m.selectedOnly ? 'true' : 'false',
          title: 'Show selected files only',
        })
        .disabled(!selected.size)
        .on('click', M.ToggleSelectedOnly())
        .children(selected.size + ' selected')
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
                  : m.rootPath
                    ? 'No matching files'
                    : button(
                        h,
                        'Choose repository',
                        M.OpenFolder(),
                        FolderOpen,
                        'outline'
                      ),
                !m.rootPath &&
                  m.recentProjects
                    .slice(0, 6)
                    .map(rootPath =>
                      h.button
                        .attr('title', rootPath)
                        .on('click', M.OpenProject({ rootPath }))
                        .children(basename(rootPath))
                    )
              )
      ),
    h.div
      .class('rw-side-foot')
      .children(
        h.div
          .class('rw-line')
          .children(
            h.strong(
              m.contextPending ? 'Reading…' : fmt(sumTokens(m)) + ' tokens'
            ),
            saved > 0 &&
              h.span.class('rw-saving').children('−' + fmt(saved) + ' skel')
          ),
        h.div
          .class('rw-line')
          .children(
            button(
              h,
              'Summon Deps',
              M.SummonDeps(),
              Network,
              'secondary',
              m.contextBusy
            ),
            button(
              h,
              'Clear',
              M.ClearSelection(),
              undefined,
              'ghost',
              !selected.size
            )
          )
      )
  );
}
export function FileViewer(h: H, m: AppModel) {
  const path = m.activeFilePath!;
  return h.div.class('rw-viewer').children(
    h.div
      .class('rw-viewer-bar')
      .children(
        h.span
          .class('truncate grow')
          .attr('title', path)
          .children(relative(m, path)),
        button(
          h,
          m.selectedFilePaths.includes(path)
            ? 'Remove from context'
            : 'Add to context',
          M.ToggleFile({ path }),
          undefined,
          'secondary'
        ),
        iconButton(h, 'Close file', M.CloseFile())
      ),
    m.fileLoading
      ? h.div
          .class('rw-viewer-loading')
          .attrs({ role: 'status', 'aria-live': 'polite' })
          .children('Loading ' + basename(path) + '…')
      : m.media?.startsWith('image/')
        ? h.img.class('rw-media').attrs({ src: m.content, alt: basename(path) })
        : m.media?.startsWith('video/')
          ? h.video.class('rw-media').attrs({ src: m.content, controls: '' })
          : m.media
            ? h.p.class('p-6').children(m.content)
            : h.div.class('rw-editor').onMount(
                AttachMonacoEditor({
                  content: m.content,
                  language: getLanguageForFilePath(path) ?? 'plaintext',
                  dark: m.dark,
                  readOnly: true,
                }).pipe(Mount.map(content => M.EditorChanged({ content })))
              )
  );
}
