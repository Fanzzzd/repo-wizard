import { baseStep, shownStep } from '../state/steps';
import { fileIcon } from './FileIcon';
import { ArrowLeft, Columns2, Info } from 'lucide';
import { SAMPLE_RUN_ID } from '#lib/demo_sentinel';
import { AttachMonacoDiff } from '#lib/monaco_mount';
import { getLanguageForFilePath } from '#lib/language_service';
import { M, type H, type AppModel } from '../types';
import { sheetTone } from '../state/sheet';
import { fileKind, fileStat, inertLine, isApplied } from '../state/trial';
import {
  ReviewNavigator,
  compactCode,
  deltaMark,
  filesButton,
  kindWords,
  railHidden,
} from './ChangeNavigator';
import { button } from './controls';
import { ReviewFoot } from './toastFloor';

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
            back(h, 'Back to task', 'ghost')
          )
      );
  const r = s.receipt,
    sample = !!s.sample,
    path = inertLine(file.path),
    stat = fileStat(file),
    kind = kindWords[fileKind(file)],
    applied = isApplied(r),
    step = shownStep(m),
    parent = step && m.task && baseStep(m.task, step),
    from =
      s.scope === 'step' && parent
        ? 'Step ' + parent.ordinal
        : applied
          ? 'Before Accept'
          : 'Folder at run',
    to = applied ? 'Written files' : 'Step ' + (step?.ordinal ?? 'result'),
    tone = sheetTone(m, 'Result'),
    hidden = railHidden(m),
    compact = compactCode(m);
  return h.section
    .key('review')
    .class('rw-changes rw-review')
    .children(
      h.div.class('rw-diff-head').children(
        back(h, compact ? 'Back' : 'Back to task', 'ghost').attr(
          'title',
          'Esc'
        ),
        h.div
          .class('rw-segments')
          .attrs({ role: 'group', 'aria-label': 'Diff scope' })
          .children(
            !applied &&
              button(
                h,
                'This step',
                M.ShowDiff({ step: true }),
                undefined,
                'ghost',
                false,
                { pressed: s.scope === 'step' }
              ),
            button(
              h,
              'Whole change',
              M.ShowDiff({ step: false }),
              undefined,
              'ghost',
              false,
              { pressed: s.scope !== 'step' }
            )
          ),
        !compact && h.h1(from + ' → ' + to)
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
          h.div.class('rw-source').children(h.strong(from)),
          h.div.class('rw-source').children(
            h.strong.class('truncate').children(to),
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
              documentKey: JSON.stringify([r.run_id, s.scope, file.path]),
              originalAriaLabel: from + ' · ' + path,
              modifiedAriaLabel: to + ' · ' + path,
              original: file.before ?? '',
              modified: file.after ?? '',
              language: getLanguageForFilePath(path) ?? 'plaintext',
              renderSideBySide: s.sideBySide && !compact,
              dark: m.dark,
            })
          )
      ),
      h.footer
        .class('rw-change-footer')
        .onMount(ReviewFoot({}))
        .children(
          h.div.class('rw-decision').children(
            h.div.class('rw-check-line').children(
              h.span
                .class(tone === 'success' ? 'rw-verified' : 'rw-checks')
                .attr('data-state', tone)
                .children(
                  (!sample
                    ? ''
                    : r.run_id === SAMPLE_RUN_ID || r.run_id.startsWith('task-')
                      ? 'Sample · recorded: '
                      : 'Sample · example: ') + inertLine(r.verdict_sentence)
                )
            )
          )
        )
    );
}
