import { fileIcon } from './FileIcon';
import { ArrowLeft, Columns2, Ellipsis, Info } from 'lucide';
import { SAMPLE_RUN_ID } from '#lib/demo_sentinel';
import { AttachMonacoDiff } from '#lib/monaco_mount';
import { getLanguageForFilePath } from '#lib/language_service';
import { Confirmation, M, type H, type AppModel } from '../types';
import { sheetTone } from '../state/sheet';
import {
  canAccept,
  changedLine,
  diffAction,
  fileAcceptBlock,
  fileKind,
  fileStat,
  inertLine,
  isApplied,
} from '../state/trial';
import {
  ReviewNavigator,
  compactCode,
  deltaMark,
  filesButton,
  kindWords,
  railHidden,
} from './ChangeNavigator';
import { button, popover } from './controls';

const back = (h: H, label: string, variant: 'ghost' | 'brand') =>
  button(h, label, M.SetView({ view: 'workspace' }), ArrowLeft, variant);

/**
 * The diff of the open result, one file at a time. The text is the engine's
 * own copy of the change. The verdict line repeats the receipt's sentence.
 */
export function DiffReviewView(h: H, m: AppModel) {
  const s = m.review,
    file = s?.files.find(f => f.path === s.activeId) ?? s?.files[0];
  if (!s || !file)
    return h.section
      .key('review')
      .class('rw-changes rw-review rw-review-empty')
      .children(
        h.div
          .class('rw-empty')
          .children(
            h.p(
              !s
                ? 'No result is open.'
                : s.receipt.operations.length
                  ? 'The diff of this result could not be loaded. The result itself is unchanged.'
                  : 'This result changed no files.'
            ),
            back(h, 'Back to task', 'brand').attr('data-primary', 'true')
          )
      );
  const r = s.receipt,
    sample = !!s.sample,
    path = inertLine(file.path),
    stat = fileStat(file),
    kind = kindWords[fileKind(file)],
    applied = isApplied(r),
    accept = canAccept(r),
    busy = m.reviewBusy || m.runs.length > 0,
    oneFile = fileAcceptBlock(r),
    // While the engine writes or a run is in flight nothing else can be sent.
    wait = m.reviewBusy
      ? 'The engine is working on this change.'
      : busy
        ? 'A run is in flight for this task.'
        : undefined,
    tone = sheetTone(m, 'Result'),
    hidden = railHidden(m),
    compact = compactCode(m);
  const more = popover(h, m, 'actions', 'More actions', Ellipsis, () =>
    h.div(
      !applied &&
        button(
          h,
          'Discard…',
          M.RequestConfirmation({ intent: Confirmation.Discard() }),
          undefined,
          'ghost',
          busy
        ).attr('title', wait),
      h.details
        .attr('open', '')
        .children(
          h.summary('Keyboard controls'),
          h.p(
            m.letterShortcutsEnabled
              ? 'j / k · Next / previous file. d · Toggle diff layout. Esc · Back to task. Writing to your folder always takes a button.'
              : 'Letter shortcuts are off in Settings. Esc · Back to task.'
          )
        )
    )
  );
  return h.section
    .key('review')
    .class('rw-changes rw-review')
    .children(
      h.div
        .class('rw-diff-head')
        .children(
          back(h, 'Back to task', 'ghost').attr('title', 'Esc'),
          h.h1('Diff · ' + changedLine(r, s.files).replace(/^Changed /, '')),
          h.span
            .class('rw-diff-goal truncate')
            .attr('title', inertLine(m.instructions))
            .children(inertLine(m.instructions))
        ),
      !hidden && ReviewNavigator(h, m),
      h.div.class('rw-sheet').children(
        h.div
          .class('rw-path')
          .children(
            (hidden || s.files.length > 4) && filesButton(h, s.files.length),
            !compact && fileIcon(h, path),
            h.strong.class('truncate grow').attr('title', path).children(path),
            h.span.class('truncate').attr('title', kind).children(kind),
            !compact &&
              button(
                h,
                s.sideBySide ? 'Inline' : 'Split',
                M.ToggleDiff(),
                Columns2
              ),
            button(h, 'Details', M.SetDrawer({ drawer: 'file' }), Info)
          ),
        !!s.error &&
          h.div
            .class('rw-warning')
            .attr('role', 'alert')
            .children(inertLine(s.error)),
        h.div.class('rw-sources').children(
          h.div
            .class('rw-source')
            .children(h.strong(applied ? 'Before Accept' : 'Your file')),
          h.div.class('rw-source').children(
            h.strong
              .class('truncate')
              .children(applied ? 'In your folder now' : 'Change'),
            deltaMark(h, {
              addedLines: stat.added,
              removedLines: stat.removed,
            })
          )
        ),
        h.div
          .key('diff-editor')
          .class('rw-code')
          .onMount(
            AttachMonacoDiff({
              purpose: 'review',
              documentKey: JSON.stringify([r.run_id, file.path]),
              originalAriaLabel:
                (applied ? 'Before Accept' : 'Your file') + ' · ' + path,
              modifiedAriaLabel:
                (applied ? 'In your folder now' : 'Change') + ' · ' + path,
              original: file.before ?? '',
              modified: file.after ?? '',
              language: getLanguageForFilePath(path) ?? 'plaintext',
              renderSideBySide: s.sideBySide && !compact,
              dark: m.dark,
            })
          )
      ),
      h.footer.class('rw-change-footer').children(
        h.div.class('rw-rail-actions').children(more),
        h.div.class('rw-decision').children(
          h.div.class('rw-check-line').children(
            h.span
              .class(tone === 'success' ? 'rw-verified' : 'rw-checks')
              .attr('data-state', tone)
              .children(
                (!sample
                  ? ''
                  : r.run_id === SAMPLE_RUN_ID
                    ? 'Sample · recorded: '
                    : 'Sample · example: ') + inertLine(r.verdict_sentence)
              )
          ),
          !oneFile &&
            button(
              h,
              'Accept only this file',
              M.AcceptFile({ path: file.path }),
              undefined,
              'outline',
              busy
            ).attr(
              'title',
              wait ??
                'Writes this one file. The check never ran on a subset, so the result is recorded as not checked.'
            ),
          accept &&
            !r.green &&
            button(
              h,
              'Accept anyway',
              M.AcceptTrial(),
              undefined,
              'outline',
              busy
            ).attr(
              'title',
              wait ?? 'Writes every file although nothing confirmed it.'
            ),
          diffAction(r).id === 'accept'
            ? button(
                h,
                'Accept',
                M.AcceptTrial(),
                undefined,
                'brand',
                busy
              ).attrs({ 'data-primary': 'true', title: wait })
            : back(h, 'Back to result', 'brand').attr('data-primary', 'true')
        )
      )
    );
}
