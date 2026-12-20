import { Effect } from 'effect';
import { Mount } from 'effect/ui';
import { M, type H, type AppModel, type Slot } from '../types';
import {
  basename,
  comparisonFiles,
  getOperationTargetPath,
  relative,
  reviewCounts,
  type ComparisonFile,
} from '../state/domain';
import { SourceMark } from './SourceMark';
import { button } from './controls';
import { titleCase } from './CommandPalette';

export const railHidden = (m: AppModel) =>
  !!m.paneWidth && m.paneWidth < (m.view === 'workspace' ? 960 : 1120);
export const compactCode = (m: AppModel) => !!m.paneWidth && m.paneWidth < 760;
export const filesButton = (h: H, n: number) =>
  button(
    h,
    'Files (' + n + ')',
    M.SetDrawer({ drawer: 'files' }),
    undefined,
    'outline'
  );
export const fileCountLabel = (n: number) => n + (n === 1 ? ' file' : ' files');
export const groupLabels = {
  different: 'Different',
  normalized: 'Normalized match',
  single: 'One proposal',
  identical: 'Identical',
};
export const sourceLetter = (name?: string) =>
  name?.match(/^([A-D]) · /)?.[1] as Slot | undefined;
const parent = (path: string) => path.split('/').slice(0, -1).join('/') || '.';
export const FocusCurrent = Mount.make('FocusCurrent', {}, (el: HTMLElement) =>
  Effect.sync(() => {
    if (
      typeof document !== 'undefined' &&
      !document.querySelector('[aria-modal=true]')
    ) {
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
    .attr('aria-label', 'Review files')
    .children(
      h.h2('Review · ' + (counts.pending + counts.error) + ' pending'),
      h.div.class('rw-change-list').children(
        s.changes.map(c => {
          const path = relative(m, getOperationTargetPath(c.operation)),
            letter = sourceLetter(c.sourceModel),
            current = c.id === s.activeId;
          const row = h.button
            .key(c.id)
            .class('rw-change-row rw-review-file')
            .attrs({
              'aria-current': current ? 'true' : undefined,
              title: [path, c.sourceModel].filter(Boolean).join(' · '),
              'aria-label': [path, letter ?? c.sourceModel, titleCase(c.status)]
                .filter(Boolean)
                .join(' · '),
            })
            .on('click', M.SelectChange({ id: c.id }));
          return (
            current && !m.modal && !m.menu && !m.drawer && !m.confirmation
              ? row.onMount(FocusCurrent({}))
              : row
          ).children(
            h.span
              .class('rw-filename')
              .children(
                h.strong.class('truncate').children(basename(path)),
                h.small
                  .class('truncate')
                  .children(parent(path) + ' · ' + c.operation.type)
              ),
            letter && SourceMark(h, letter, true),
            h.span
              .class(
                c.status === 'error' ? 'text-destructive' : 'rw-file-status'
              )
              .children(titleCase(c.status))
          );
        })
      )
    );
}

export function ChangeNavigator(h: H, m: AppModel, files = comparisonFiles(m)) {
  const slots = m.submittedComparison?.slots ?? [];
  const render = (f: ComparisonFile) => {
    const path = relative(m, f.path),
      many = slots.length === 4,
      shared = f.kind === 'identical';
    return h.button
      .key(path)
      .class('rw-change-row' + (many ? ' rw-four' : ''))
      .attrs({
        title: path,
        'aria-current': m.arenaComparePath === f.path ? 'true' : undefined,
        'aria-label': [
          path,
          groupLabels[f.kind],
          f.winner ? 'Using ' + f.winner : 'Unchosen',
        ].join(' · '),
      })
      .on('click', M.OpenComparisonFile({ path: f.path }))
      .children(
        h.span
          .class('rw-filename')
          .children(
            h.strong.class('truncate').children(basename(path)),
            !many && h.small.class('truncate').children(parent(path))
          ),
        h.span
          .class('rw-marks')
          .children(
            shared
              ? [
                  '=',
                  SourceMark(h, f.winner ?? f.sources[0].slot.id, !!f.winner),
                ]
              : slots.map(c =>
                  f.sources.some(s => s.slot.id === c.id)
                    ? SourceMark(h, c.id, c.id === f.winner)
                    : h.span.class('rw-absent').children('—')
                )
          )
      );
  };
  return h.aside
    .class('rw-change-nav')
    .attr('aria-label', 'Comparison files')
    .children(
      h.h2('Files', h.small(files.filter(f => f.winner).length + ' chosen')),
      h.div.class('rw-change-list').children(
        (Object.keys(groupLabels) as ComparisonFile['kind'][]).map(kind => {
          const rows = files.filter(f => f.kind === kind),
            remaining = rows.filter(f => !f.winner).length;
          if (!rows.length) return null;
          const open =
            kind !== 'identical' ||
            rows.length <= 3 ||
            files.length === rows.length ||
            rows.some(f => f.path === m.arenaComparePath);
          return h.details
            .key(kind)
            .attr('open', open ? '' : undefined)
            .children(
              h.summary(groupLabels[kind] + ' · ' + rows.length),
              kind === 'identical' &&
                remaining > 1 &&
                !m.review &&
                button(
                  h,
                  'Include ' + remaining + ' identical files',
                  M.IncludeIdentical()
                ),
              rows.map(render)
            );
        })
      )
    );
}
