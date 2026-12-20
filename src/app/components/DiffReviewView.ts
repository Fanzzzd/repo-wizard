import { fileIcon } from './FileIcon';
import { Check, Undo2, Columns2, Info, Ellipsis, TriangleAlert } from 'lucide';
import { isDemoPath } from '#lib/demo_sentinel';
import { AttachMonacoDiff } from '#lib/monaco_mount';
import { getLanguageForFilePath } from '#lib/language_service';
import { M, type H, type AppModel } from '../types';
import {
  getOperationTargetPath,
  telemetry,
  reviewCounts,
} from '../state/domain';
import {
  ReviewNavigator,
  compactCode,
  filesButton,
  railHidden,
  sourceLetter,
} from './ChangeNavigator';
import { button, icon, popover } from './controls';

export function DiffReviewView(h: H, m: AppModel) {
  const s = m.review,
    change = s?.changes.find(c => c.id === s.activeId),
    original = s && change ? new Map(s.originals).get(change.id) : undefined;
  if (!s || !change || original === undefined)
    return h.div.class('rw-empty').children('Preparing a snapshot…');
  const op = change.operation,
    path = getOperationTargetPath(op),
    info = telemetry(op),
    counts = reviewCounts(s),
    v = s.harnessVerification;
  const modified =
    op.type === 'move' ? original : op.type === 'delete' ? '' : op.content;
  const applied = change.status === 'applied',
    identical = change.status === 'identical',
    sample = isDemoPath(m.rootPath),
    hidden = railHidden(m),
    compact = compactCode(m);
  const status = applied ? 'Applied' : 'Selected',
    source = change.sourceModel,
    letter = sourceLetter(source);
  const operation =
    op.type === 'move'
      ? 'Move → ' + op.toPath
      : op.type === 'delete'
        ? 'Deleted file'
        : op.isNewFile
          ? 'New file'
          : op.type === 'rewrite'
            ? 'Rewrite'
            : 'Modify';
  const warnings = [
    ...(info?.warnings ?? []),
    info?.strategy === 'fuzzy'
      ? 'Fuzzy match'
      : info?.strategy === 'indent_normalized'
        ? 'Indentation adjusted'
        : '',
    info?.entropy?.suspiciousLines.length ? 'Unusual lines' : '',
  ].filter(Boolean);
  const more = popover(
    h,
    m,
    'actions',
    hidden ? 'More actions' : 'Review shortcuts',
    Ellipsis,
    () =>
      h.div(
        hidden &&
          button(
            h,
            'Apply remaining…',
            M.ApplyAllChanges(),
            undefined,
            'ghost',
            m.reviewBusy || !(counts.pending + counts.error)
          ),
        hidden &&
          button(
            h,
            'Revert applied files…',
            M.ResetAllChanges(),
            undefined,
            'ghost',
            m.reviewBusy || !counts.applied
          ),
        h.details
          .attr('open', '')
          .children(
            h.summary('Keyboard controls'),
            h.p(
              m.letterShortcutsEnabled
                ? 'j / k · Next / previous file. a · Apply. r · Revert. d · Toggle diff layout.'
                : 'Letter shortcuts are off in Settings.'
            )
          )
      )
  );
  return h.section
    .key('review')
    .class('rw-changes rw-review')
    .children(
      !hidden && ReviewNavigator(h, m),
      h.div.class('rw-sheet').children(
        h.div
          .class('rw-path')
          .children(
            hidden && filesButton(h, s.changes.length),
            !compact && fileIcon(h, path),
            h.strong.class('truncate grow').attr('title', path).children(path),
            h.span
              .class('truncate')
              .attr('title', operation)
              .children(operation),
            !compact &&
              button(
                h,
                s.sideBySide ? 'Inline' : 'Split',
                M.ToggleDiff(),
                Columns2
              ),
            button(h, 'Details', M.SetDrawer({ drawer: 'file' }), Info)
          ),
        m.reviewError &&
          h.div
            .class('rw-warning')
            .attr('role', 'alert')
            .children(m.reviewError, button(h, 'Retry', M.FinishReview())),
        s.error &&
          s.errorChangeId === change.id &&
          h.div.class('rw-warning').attr('role', 'alert').children(s.error),
        !!warnings.length &&
          h.div
            .class('rw-warning')
            .children(icon(h, TriangleAlert), warnings.join(' · ')),
        v &&
          !v.verified &&
          h.details
            .class('rw-verified rw-warning')
            .attrs({ 'data-state': 'failed', open: '' })
            .children(
              h.summary(
                'Verify failed · ' +
                  v.turns +
                  (v.turns === 1 ? ' turn' : ' turns') +
                  ' · ' +
                  v.verifyCmd
              ),
              h.pre
                .class('rw-output')
                .children(v.compactOutput || 'No verify output was captured.')
            ),
        h.div.class('rw-sources').children(
          h.div.class('rw-source').children(h.strong('Snapshot')),
          h.div.class('rw-source').children(
            h.strong
              .class('truncate')
              .attr('title', source)
              .children(status, source ? ' · ' + (letter || source) : ''),
            info && h.span('+' + info.addedLines + ' −' + info.removedLines)
          )
        ),
        h.div
          .key('diff-editor')
          .class('rw-code')
          .onMount(
            AttachMonacoDiff({
              purpose: 'review',
              documentKey: JSON.stringify([s.backupId, change.id]),
              originalAriaLabel: 'Snapshot · ' + path,
              modifiedAriaLabel:
                status + (source ? ' · ' + source : '') + ' · ' + path,
              original,
              modified,
              language: getLanguageForFilePath(path) ?? 'plaintext',
              renderSideBySide: s.sideBySide && !compact,
              dark: m.dark,
            })
          )
      ),
      h.footer.class('rw-change-footer').children(
        h.div.class('rw-rail-actions').children(more),
        h.div.class('rw-decision').children(
          v
            ? h.span
                .class('rw-verified')
                .attr('data-state', v.verified ? 'verified' : 'failure-summary')
                .children(
                  v.verified
                    ? 'Candidate passed ' + v.verifyCmd
                    : 'Candidate failed ' + v.verifyCmd,
                  counts.applied && counts.applied < s.changes.length
                    ? ' · Check covered the full candidate. Current files may differ.'
                    : ''
                )
            : h.span
                .class('rw-checks')
                .children('No checks run · Test the combined changes'),
          button(
            h,
            'Finish review…',
            M.FinishReview(),
            undefined,
            'ghost',
            m.reviewBusy
          ),
          button(
            h,
            identical
              ? 'Already matches'
              : applied
                ? sample
                  ? 'Simulate revert'
                  : 'Revert file'
                : sample
                  ? 'Simulate apply'
                  : 'Apply file',
            applied
              ? M.RevertChange({ id: change.id })
              : M.ApplyChange({ id: change.id }),
            applied ? Undo2 : Check,
            'brand',
            identical || m.reviewBusy
          )
        )
      )
    );
}
