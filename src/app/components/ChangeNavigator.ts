import { Effect, Stream, Schema } from 'effect';
import { Mount } from 'effect/ui';
import { M, type H, type AppModel } from '../types';
import { basename } from '../state/domain';
import { leftDrawer, rightDrawer } from '../state/threads';
import { changedLine, fileKind, fileStat, inertLine } from '../state/trial';
import { fileIcon } from './FileIcon';
import { button } from './controls';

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
export const kindWords = {
  create: 'New file',
  delete: 'Deleted file',
  modify: 'Modified',
} as const;
const focusArgs = Schema.Struct({
  writeId: Schema.optionalKey(Schema.String),
  trusting: Schema.optionalKey(Schema.Boolean),
});
export function focusCurrent(
  el: Pick<HTMLElement, 'focus' | 'scrollIntoView'>,
  initial: typeof focusArgs.Type,
  changes: Stream.Stream<typeof focusArgs.Type>
) {
  const focus = Effect.sync(() => {
    if (
      typeof document !== 'undefined' &&
      !document.querySelector('[aria-modal=true]')
    ) {
      el.focus({ preventScroll: true });
      el.scrollIntoView({ block: 'nearest' });
    }
  });
  let last = initial;
  return focus.pipe(
    Effect.andThen(
      Stream.runForEach(changes, next => {
        const restore =
          next.writeId !== last.writeId || (last.trusting && !next.trusting);
        last = next;
        return restore ? focus : Effect.void;
      })
    )
  );
}
export const FocusCurrent = Mount.make(
  'FocusCurrent',
  { args: focusArgs },
  (el: HTMLElement, initial, changes) =>
    focusCurrent(el, initial, changes).pipe(Effect.andThen(Effect.never))
);

/** The files of the open result. Picking one shows its diff. */
export function ReviewNavigator(h: H, m: AppModel) {
  const s = m.review!;
  return h.aside
    .class('rw-change-nav')
    .attr('aria-label', 'Changed files')
    .children(
      h.h2(changedLine(s.receipt, s.files, s.files.length)),
      h.div.class('rw-change-list').children(
        s.files.map(file => {
          const path = inertLine(file.path),
            stat = fileStat(file),
            kind = kindWords[fileKind(file)],
            current = file.path === s.activeId;
          const row = h.button
            .key(file.path)
            .class('rw-change-row rw-review-file')
            .attrs({
              type: 'button',
              'aria-current': current ? 'true' : undefined,
              title: path,
              'aria-label':
                path +
                ' · ' +
                kind +
                ' · ' +
                stat.added +
                ' added, ' +
                stat.removed +
                ' removed',
            })
            .on('click', M.SelectChange({ id: file.path }));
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
                h.small.class('truncate').children(parent(path) + ' · ' + kind)
              ),
            deltaMark(h, { addedLines: stat.added, removedLines: stat.removed })
          );
        })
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
