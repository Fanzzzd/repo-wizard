import { ListChecks, RotateCcw } from 'lucide';
import { Effect } from 'effect';
import { Mount } from 'effect/ui';
import { M, type H, type AppModel } from '../types';
import {
  basename,
  getOperationTargetPath,
  relative,
  reviewCounts,
} from '../state/domain';
import { leftDrawer, rightDrawer } from '../state/threads';
import { fileIcon } from './FileIcon';
import { button } from './controls';
import { titleCase } from './CommandPalette';

const centerWidth = (m: AppModel) =>
  m.paneWidth -
  (m.leftRailOpen && !leftDrawer(m) ? m.leftRailWidth : 0) -
  (m.rightRailOpen && !rightDrawer(m) ? m.rightRailWidth : 0);
export const railHidden = (m: AppModel) =>
  !!m.paneWidth && centerWidth(m) < 760;
export const compactCode = railHidden;
export const filesButton = (h: H, n: number) =>
  button(
    h,
    'Changes (' + n + ')',
    M.SetDrawer({ drawer: 'files' }),
    undefined,
    'outline'
  );
export const fileCountLabel = (n: number) => n + (n === 1 ? ' file' : ' files');
const parent = (path: string) => path.split('/').slice(0, -1).join('/') || '.';
export const FocusCurrent = Mount.make('FocusCurrent', {}, (el: HTMLElement) =>
  Effect.sync(() => {
    if (
      typeof document !== 'undefined' &&
      !document.querySelector('[aria-modal=true]')
    ) {
      if (el.id === 'instructions' && window.innerWidth < 700) return;
      el.focus({ preventScroll: true });
      el.scrollIntoView({ block: 'nearest' });
    }
  }).pipe(Effect.andThen(Effect.never))
);

export function ReviewNavigator(h: H, m: AppModel) {
  const s = m.review!,
    counts = reviewCounts(s);
  return h.aside
    .class('rw-change-nav')
    .attr('aria-label', 'Changed files')
    .children(
      h.h2(
        fileCountLabel(s.changes.length) + ' · ' + counts.applied + ' applied'
      ),
      h.div.class('rw-change-list').children(
        s.changes.map(c => {
          const path = relative(m, getOperationTargetPath(c.operation)),
            current = c.id === s.activeId;
          const row = h.button
            .key(c.id)
            .class('rw-change-row rw-review-file')
            .attrs({
              'aria-current': current ? 'true' : undefined,
              title: [path, c.sourceModel].filter(Boolean).join(' · '),
              'aria-label': [path, titleCase(c.status)].join(' · '),
            })
            .on('click', M.SelectChange({ id: c.id }));
          return (
            current && !m.modal && !m.menu && !m.drawer && !m.confirmation
              ? row.onMount(FocusCurrent({}))
              : row
          ).children(
            fileIcon(h, path),
            h.span
              .class('rw-filename')
              .children(
                h.strong.class('truncate').children(basename(path)),
                h.small
                  .class('truncate')
                  .children(parent(path) + ' · ' + c.operation.type)
              ),
            h.span
              .attr('data-status', c.status)
              .class(
                c.status === 'error' ? 'text-destructive' : 'rw-file-status'
              )
              .children(titleCase(c.status))
          );
        })
      ),
      h.div.class('rw-batch').children(
        h.div
          .class('rw-line')
          .children(
            h.strong('Written'),
            h.small(counts.applied + ' of ' + s.changes.length)
          ),
        h.progress.attrs({
          max: String(s.changes.length),
          value: String(counts.applied + counts.identical),
          'aria-label': 'Applied or unchanged files',
        }),
        button(
          h,
          'Apply remaining',
          M.ApplyAllChanges(),
          ListChecks,
          'outline',
          m.reviewBusy || !(counts.pending + counts.error)
        ),
        !!counts.applied &&
          button(
            h,
            'Revert applied files',
            M.ResetAllChanges(),
            RotateCcw,
            'outline',
            m.reviewBusy
          )
      )
    );
}

export const deltaMark = (
  h: H,
  delta: { addedLines: number; removedLines: number } | undefined
) =>
  delta &&
  h.span
    .class('rw-delta')
    .attr(
      'title',
      delta.addedLines + ' added, ' + delta.removedLines + ' removed lines'
    )
    .children(
      h.span.class('rw-insertions').children('+' + delta.addedLines),
      h.span.class('rw-deletions').children('−' + delta.removedLines)
    );
