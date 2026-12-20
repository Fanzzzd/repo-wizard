import { fileIcon } from './FileIcon';
import {
  Check,
  Undo2,
  Columns2,
  Info,
  Ellipsis,
  TriangleAlert,
  Play,
  SquareTerminal,
} from 'lucide';
import { isDemoPath } from '#lib/demo_sentinel';
import { AttachMonacoDiff } from '#lib/monaco_mount';
import { getLanguageForFilePath } from '#lib/language_service';
import { M, type H, type AppModel } from '../types';
import {
  checkVerdict,
  getOperationTargetPath,
  lineCounts,
  telemetry,
  reviewCounts,
  reviewCheckStatus,
} from '../state/domain';
import {
  ReviewNavigator,
  compactCode,
  deltaMark,
  fileCountLabel,
  filesButton,
  railHidden,
  originalTask,
  sourceLetter,
} from './ChangeNavigator';
import { button, icon, popover } from './controls';

/**
 * States a Review check exactly as it ran: the command, the exit code when
 * one was read, and how many files were applied. Green is reserved for a
 * parsed exit code 0 on the current applied set.
 */
function checkStatus(
  h: H,
  check: NonNullable<ReturnType<typeof reviewCheckStatus>>
) {
  const scope =
    ' · ' + check.applied + ' of ' + fileCountLabel(check.total) + ' applied';
  if (check.state === 'running')
    return h.span
      .class('rw-checks')
      .attr('role', 'status')
      .children('Running ' + check.command + '…');
  if (check.state === 'unknown')
    return h.span
      .class('rw-checks')
      .attr('data-state', 'unknown')
      .children('Check ended without an exit code · ' + check.command);
  const passed = check.state === 'passed';
  if (check.stale)
    return h.span
      .class('rw-checks')
      .attr('data-state', 'stale')
      .children(
        'Files changed since the check ' +
          (passed ? 'passed' : 'failed') +
          ' · Run it again'
      );
  const text =
    checkVerdict(check.exitCode, check.applied) + ' · ' + check.command + scope;
  // Nothing applied: the command ran on the unpatched files. That result is
  // a baseline and never earns the green state.
  if (!check.applied)
    return h.span
      .class('rw-checks')
      .attrs({
        'data-state': 'baseline',
        title: 'No file was applied when this ran. Apply, then run it again.',
      })
      .children(text);
  return h.span
    .class('rw-verified')
    .attr('data-state', passed ? 'verified' : 'failed')
    .children(text);
}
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
    v = s.harnessVerification,
    check = reviewCheckStatus(s, m.terminalBusy),
    command = (m.verifyCmd ?? '').trim();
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
  const more = popover(h, m, 'actions', 'More actions', Ellipsis, () =>
    h.div(
      button(
        h,
        'Apply remaining…',
        M.ApplyAllChanges(),
        undefined,
        'ghost',
        m.reviewBusy || !(counts.pending + counts.error)
      ),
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
      originalTask(h, m),
      !hidden && ReviewNavigator(h, m),
      h.div.class('rw-sheet').children(
        h.div
          .class('rw-path')
          .children(
            (hidden || s.changes.length > 4) &&
              filesButton(h, s.changes.length),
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
            deltaMark(
              h,
              info ??
                (op.type === 'move'
                  ? undefined
                  : lineCounts(original, modified))
            )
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
          h.div.class('rw-check-line').children(
            check
              ? checkStatus(h, check)
              : v
                ? h.span
                    .class('rw-verified')
                    .attr(
                      'data-state',
                      v.verified ? 'verified' : 'failure-summary'
                    )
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
                    .children(
                      sample
                        ? 'No checks run · Checks run in the desktop app'
                        : 'No checks run'
                    ),
            check &&
              !sample &&
              button(
                h,
                'Output',
                M.OpenModal({ modal: 'terminal' }),
                SquareTerminal,
                'ghost'
              ).attr('title', 'Open the check output in Terminal'),
            check?.state !== 'running' &&
              button(
                h,
                !sample && !command
                  ? 'Open Terminal'
                  : check
                    ? 'Run again'
                    : 'Run check',
                M.RunReviewCheck(),
                !sample && !command ? SquareTerminal : Play,
                'outline',
                sample || m.terminalBusy || m.reviewBusy
              ).attr(
                'title',
                sample
                  ? 'Desktop only. The sample runs in memory.'
                  : command
                    ? 'Runs ' +
                      command +
                      ' against your files as they are now: ' +
                      counts.applied +
                      ' of ' +
                      s.changes.length +
                      ' applied.'
                    : 'No check command detected. Run your own in Terminal.'
              )
          ),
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
