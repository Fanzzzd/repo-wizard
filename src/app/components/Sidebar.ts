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
import {
  basename,
  closedLoop,
  getOperationTargetPath,
  relative,
  reviewDelta,
  savings,
  sumTokens,
} from '../state/domain';
import {
  button,
  icon,
  iconButton,
  input,
  outlineHelp,
  sendMode,
} from './controls';

const counts = new WeakMap<FileNode, number>();
function fileCount(node: FileNode): number {
  if (!node.isDirectory) return 1;
  const known = counts.get(node);
  if (known !== undefined) return known;
  const n = node.children?.reduce((sum, n) => sum + fileCount(n), 0) ?? 0;
  counts.set(node, n);
  return n;
}

const packedModes: Record<string, string> = {
  full: 'Full',
  excerpt: 'Excerpt',
  skeleton: 'Skeleton',
};
/** What the last run read and changed. Edit runs pick their own files. */
function RunFiles(h: H, m: AppModel) {
  const review = m.review,
    packed =
      review?.harnessVerification?.packed ??
      m.pendingVerification?.packed ??
      m.harness?.packed ??
      [],
    absolute = new Map(m.files.map(path => [relative(m, path), path]));
  return h.section
    .class('rw-runfiles')
    .attr('aria-label', 'Files in this run')
    .children(
      h.div
        .class('rw-side-head')
        .children(
          h.strong('Read by the harness'),
          h.span.class('rw-count').children(String(packed.length))
        ),
      packed.length
        ? h.ul.children(
            packed.map(file => {
              const path = absolute.get(file.path);
              return h.li.key(file.path).children(
                h.button
                  .class('rw-file')
                  .attr('title', file.path)
                  .disabled(!path)
                  .on('click', M.ReadFile({ path: path ?? file.path }))
                  .children(
                    fileIcon(h, file.path),
                    h.span.class('truncate').children(file.path)
                  ),
                h.small(packedModes[file.mode] ?? file.mode)
              );
            })
          )
        : h.p('The harness picks the files when the task runs.'),
      !!review && [
        h.div.class('rw-side-head').children(
          h.strong('Changed'),
          h.span.class('rw-count').children(String(review.changes.length)),
          h.span.class('grow'),
          h.button
            .class('rw-link')
            .on('click', M.SetView({ view: 'review' }))
            .children('View diff')
        ),
        h.ul.children(
          review.changes.map(change => {
            const path = getOperationTargetPath(change.operation),
              delta = reviewDelta(review, [change]);
            return h.li
              .key(change.id)
              .children(
                h.span
                  .class('rw-file')
                  .attr('title', path)
                  .children(
                    fileIcon(h, path),
                    h.span.class('truncate').children(path)
                  ),
                h.small('+' + delta.addedLines + ' -' + delta.removedLines)
              );
          })
        ),
      ]
    );
}

export function Sidebar(h: H, m: AppModel) {
  const edit = closedLoop(m);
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
        !edit &&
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
        // The tree marks only the exception. Full is the default and the
        // mode switch itself lives with the token cost in Selected files.
        !edit &&
          chosen &&
          lite.has(path) &&
          h.button
            .class('rw-file-mode')
            .attrs({
              'aria-label': name + ' · Outline · Send full content',
              title: 'Sent as an outline. Click to send the full file.',
            })
            .on('click', M.ToggleSkeleton({ path }))
            .children('Outline')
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
            !edit &&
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
    query || (m.selectedOnly && !edit)
      ? m.files
          .filter(
            path =>
              (edit || !m.selectedOnly || selected.has(path)) &&
              relative(m, path).toLowerCase().includes(query)
          )
          .map(path => fileRow(path, 0, true))
      : tree(m.fileTree?.children ?? [], 0);
  return h.aside
    .class('rw-explorer')
    .attrs({
      'aria-label': edit ? 'Files' : 'Files & context',
      'data-mode': edit ? 'edit' : 'select',
    })
    .style({ '--explorer-size': m.rightRailWidth + 'px' })
    .children(
      h.div.class('rw-side-head').children(
        icon(h, Files),
        !rightDrawer(m) && h.strong('Files'),
        h.span.class('grow'),
        !edit &&
          h.button
            .attrs({
              'aria-pressed': m.selectedOnly ? 'true' : 'false',
              title: 'Show selected files only',
            })
            .disabled(!selected.size)
            .on('click', M.ToggleSelectedOnly())
            .children(icon(h, ListFilter, 14), 'Selected ' + selected.size)
      ),
      edit && RunFiles(h, m),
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
      !edit && SelectedFiles(h, m),
      !rightDrawer(m) && splitter(h, 'explorer'),
      h.div
        .class('rw-related')
        .children(
          button(
            h,
            'Related files',
            M.SetDrawer({ drawer: 'related' }),
            Network
          ).attr(
            'title',
            'Files that import, or are imported by, the open file. Add them to the context in one click.'
          ),
          button(h, 'Signals', M.SetView({ view: 'tarot' }), Activity).attr(
            'title',
            'Hotspots and heavily linked files in this repository, each with a ready goal.'
          )
        )
    );
}

function SelectedFiles(h: H, m: AppModel) {
  const files = new Map(m.context.map(f => [f.path, f]));
  const lite = new Set(m.skeletonFilePaths);
  const rows = m.selectedFilePaths
    .map(path => {
      const name = relative(m, path);
      const file = files.get(name);
      return {
        path,
        name,
        tokens: file?.tokens,
        saved: file ? Math.max(0, file.originalTokens - file.tokens) : 0,
        outline: lite.has(path),
      };
    })
    .sort(
      (a, b) =>
        (m.tokenSort ? (b.tokens ?? 0) - (a.tokens ?? 0) : 0) ||
        a.name.localeCompare(b.name)
    );
  const total = sumTokens(m),
    saved = savings(m),
    over = total > m.contextBudgetLimit;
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
        !rows.length &&
          h.p(
            'Check files in the tree, or let Auto-select pick them from your question.'
          ),
        rows.map(({ name, path, tokens, saved, outline }) => {
          const base = basename(path),
            dir = name.slice(0, -base.length).replace(/[\\/]$/, '');
          const cost = tokens === undefined ? '…' : fmt(tokens);
          return h.div
            .key(path)
            .class('rw-picked-row')
            .children(
              h.button
                .class('rw-file')
                .attrs({ title: name, 'aria-label': 'View ' + name })
                .on('click', M.ReadFile({ path }))
                .children(
                  fileIcon(h, path),
                  h.span.class('rw-picked-name truncate').children(base),
                  dir && h.span.class('rw-picked-dir truncate').children(dir)
                ),
              // Mode and cost are one fact: what this file adds to the prompt.
              h.button
                .class('rw-mode-chip')
                .attrs({
                  'aria-pressed': outline ? 'true' : 'false',
                  'aria-label':
                    name +
                    ' · ' +
                    (outline ? 'Outline' : 'Full') +
                    ' · ' +
                    cost +
                    ' tokens · Switch to ' +
                    (outline ? 'full content' : 'outline'),
                  title: outline
                    ? 'Outline: ~' +
                      cost +
                      ' tokens' +
                      (saved ? ', saves ~' + fmt(saved) : '') +
                      '. Click to send the full file.'
                    : 'Full file: ~' +
                      cost +
                      ' tokens. Click for an outline. ' +
                      outlineHelp,
                })
                .on('click', M.ToggleSkeleton({ path }))
                .children(outline ? 'Outline' : 'Full', h.small(cost)),
              iconButton(h, 'Remove ' + name, M.ToggleFile({ path }))
            );
        })
      ),
      h.div.class('rw-total').children(
        h.button
          .attrs({
            title:
              'Selected files against the ' +
              fmt(m.contextBudgetLimit) +
              ' token budget. Open budget and prompt options.',
            'data-over': over ? 'true' : undefined,
          })
          .on('click', M.OpenModal({ modal: 'context' }))
          .children(
            h.strong(
              m.contextPending ? 'Reading…' : '~' + fmt(total) + ' tokens'
            ),
            !m.contextPending &&
              h.span(
                over
                  ? 'over ' + fmt(m.contextBudgetLimit)
                  : saved
                    ? 'saved ~' + fmt(saved)
                    : 'of ' + fmt(m.contextBudgetLimit)
              )
          ),
        button(
          h,
          m.contextBusy ? 'Finding…' : 'Auto-select',
          M.AutoCastContext(),
          Search,
          'ghost',
          m.contextBusy || m.contextPending
        ).attr(
          'title',
          'Pick files from your question: full files where it matters, outlines for reference.'
        )
      )
    );
}
export function FileViewer(h: H, m: AppModel) {
  const path = m.activeFilePath,
    edit = closedLoop(m);
  const selected = !!path && m.selectedFilePaths.includes(path);
  const language = path ? getLanguageForFilePath(path) : undefined;
  const outline = !!path && selected && m.skeletonFilePaths.includes(path);
  const packed = path
    ? m.context.find(f => f.path === relative(m, path))
    : undefined;
  // In Outline the viewer shows what is sent, so the saving is visible.
  const sent = outline && packed?.isSkeleton ? packed.content : null;
  const content = sent ?? m.content;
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
              !edit &&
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
              !edit && selected && sendMode(h, path, outline),
              button(h, 'Back to task', M.CloseFile(), undefined, 'outline'),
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
                        content,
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
      h.div.class('rw-status').children(
        h.span(
          m.media ||
            ({ javascript: 'JavaScript', typescript: 'TypeScript' }[
              language ?? ''
            ] ??
              language ??
              'Plain text')
        ),
        !m.media && h.span(content.split('\n').length + ' lines'),
        h.span.class('grow'),
        selected && packed && !m.media
          ? h.span
              .class('rw-sent')
              .attr('data-outline', sent === null ? undefined : 'true')
              .children(
                sent === null
                  ? 'Sent in full · ~' + fmt(packed.tokens) + ' tokens'
                  : 'Sent as outline · ~' +
                      fmt(packed.tokens) +
                      ' of ~' +
                      fmt(packed.originalTokens) +
                      ' tokens'
              )
          : h.span(selected ? 'In context' : 'Not in context')
      )
  );
}
