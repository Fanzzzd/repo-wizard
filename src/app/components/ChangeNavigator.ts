import { ChevronDown, ListChecks, RotateCcw, WandSparkles } from 'lucide';
import { Effect } from 'effect';
import { Mount } from 'effect/ui';
import { M, type H, type AppModel, type Slot } from '../types';
import type { ChangeOperation } from '../../types';
import {
  basename,
  comparisonFiles,
  fileDelta,
  getOperationTargetPath,
  relative,
  reviewCounts,
  type ComparisonFile,
} from '../state/domain';
import {
  activeThread,
  activeRound,
  leftDrawer,
  rightDrawer,
} from '../state/threads';
import { fileIcon } from './FileIcon';
import { SourceMark } from './SourceMark';
import { button, icon } from './controls';
import { titleCase } from './CommandPalette';

const centerWidth = (m: AppModel) =>
  m.paneWidth -
  (m.leftRailOpen && !leftDrawer(m) ? m.leftRailWidth : 0) -
  (m.rightRailOpen && !rightDrawer(m) ? m.rightRailWidth : 0);
export const railHidden = (m: AppModel) =>
  !!m.paneWidth && centerWidth(m) < 760;
export const compactCode = railHidden;
export function originalTask(h: H, m: AppModel) {
  const s = activeThread(m),
    round = s && activeRound(s);
  const text =
    round?.instructions || m.submittedComparison?.taskText || m.instructions;
  return h.details
    .class('rw-original')
    .children(
      h.summary(
        icon(h, WandSparkles, 14),
        h.strong('Original task'),
        h.span.class('truncate grow').children(text),
        h.span.class('rw-round').children('Round ' + (round?.number ?? 1)),
        icon(h, ChevronDown, 14)
      ),
      h.p(text)
    );
}
export const filesButton = (h: H, n: number) =>
  button(
    h,
    'Changes (' + n + ')',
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
            fileIcon(h, path),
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
            h.strong('Review progress'),
            h.small(counts.applied + ' applied')
          ),
        h.progress.attrs({
          max: String(s.changes.length),
          value: String(counts.applied + counts.identical),
          'aria-label': 'Applied or unchanged files',
        }),
        button(
          h,
          'Apply remaining…',
          M.ApplyAllChanges(),
          ListChecks,
          'outline',
          m.reviewBusy || !(counts.pending + counts.error)
        ),
        !!counts.applied &&
          button(
            h,
            'Revert applied files…',
            M.ResetAllChanges(),
            RotateCcw,
            'outline',
            m.reviewBusy
          )
      )
    );
}

/** Line delta of one proposal for one file, when it is known. */
export function lineDelta(
  h: H,
  m: AppModel,
  operation: ChangeOperation | undefined
) {
  return deltaMark(h, operation && fileDelta(m, operation));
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
function pickState(h: H, m: AppModel, f: ComparisonFile) {
  const picked = f.sources.find(s => s.slot.id === f.winner);
  return h.span
    .class('rw-pick')
    .attr('data-picked', picked ? 'true' : 'false')
    .children(
      picked
        ? lineDelta(h, m, picked.operation) || 'Picked'
        : f.kind === 'identical'
          ? 'Include?'
          : 'Pick'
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
        !many && fileIcon(h, path),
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
          ),
        // The tab states the decision: what the picked version changes, or
        // that a pick is still owed.
        pickState(h, m, f)
      );
  };
  // Files arrive sorted by kind, so one caption per kind reads as a group.
  const strip = files.flatMap((f, i) => [
    f.kind !== files[i - 1]?.kind &&
      h.span
        .key('kind-' + f.kind)
        .class('rw-tab-group')
        .attr('data-kind', f.kind)
        .children(
          groupLabels[f.kind],
          h.small(String(files.filter(x => x.kind === f.kind).length))
        ),
    render(f),
  ]);
  return h.aside
    .class('rw-change-nav')
    .attr('aria-label', 'Comparison files')
    .children(
      h.h2(
        'Patch Arena',
        h.small(files.filter(f => f.winner).length + ' chosen')
      ),
      h.div.class('rw-change-list').children(
        m.drawer !== 'files'
          ? strip
          : (Object.keys(groupLabels) as ComparisonFile['kind'][]).map(kind => {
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
      ),
      m.submittedComparison?.taskText &&
        h.section
          .class('rw-brief')
          .children(
            h.strong(icon(h, WandSparkles, 15), 'Original task'),
            h.p(m.submittedComparison.taskText)
          )
    );
}
