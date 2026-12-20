import { fileIcon } from './FileIcon';
import {
  ArrowLeft,
  Check,
  CircleStop,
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
  checkBusy,
  checkVerdict,
  getOperationTargetPath,
  lineCounts,
  telemetry,
  reviewCounts,
  reviewCheckStatus,
  reviewDelta,
} from '../state/domain';
import { sheetState } from '../state/sheet';
import {
  ReviewNavigator,
  compactCode,
  deltaMark,
  fileCountLabel,
  filesButton,
  railHidden,
} from './ChangeNavigator';
import { button, icon, popover } from './controls';

/**
 * States a check exactly as it ran: the command, the typed exit code, and how
 * many files were applied. Green is reserved for exit code 0 on the current
 * applied set.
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
    return h.div.class('rw-empty').children('Preparing the diff…');
  const op = change.operation,
    path = getOperationTargetPath(op),
    info = telemetry(op),
    counts = reviewCounts(s),
    delta = reviewDelta(s),
    v = s.harnessVerification,
    running = checkBusy(m),
    check = reviewCheckStatus(s, running),
    command = (m.verifyCmd ?? '').trim(),
    state = sheetState(m);
  const modified =
    op.type === 'move' ? original : op.type === 'delete' ? '' : op.content;
  const applied = change.status === 'applied',
    identical = change.status === 'identical',
    sample = isDemoPath(m.rootPath),
    hidden = railHidden(m),
    compact = compactCode(m);
  const status = applied ? 'Written' : 'Change',
    source = change.sourceModel;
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
  const busy = m.reviewBusy || running;
  const more = popover(h, m, 'actions', 'More actions', Ellipsis, () =>
    h.div(
      button(
        h,
        'Apply remaining',
        M.ApplyAllChanges(),
        undefined,
        'ghost',
        busy || !(counts.pending + counts.error)
      ),
      button(
        h,
        'Revert applied files',
        M.ResetAllChanges(),
        undefined,
        'ghost',
        busy || !counts.applied
      ),
      button(
        h,
        counts.applied ? 'Done' : 'Discard…',
        M.FinishReview(),
        undefined,
        'ghost',
        busy
      ),
      h.details
        .attr('open', '')
        .children(
          h.summary('Keyboard controls'),
          h.p(
            m.letterShortcutsEnabled
              ? 'j / k · Next / previous file. a · Apply. r · Revert. d · Toggle diff layout. Esc · Back to task.'
              : 'Letter shortcuts are off in Settings. Esc · Back to task.'
          )
        )
    )
  );
  // What the loop's own check said about the whole change, before any
  // manual check. The sample only replays a recording, so it stays neutral.
  const verdict = !v?.checked
    ? h.span
        .class('rw-checks')
        .children(
          sample
            ? 'Checks run in the desktop app. Nothing ran here.'
            : 'No check has run'
        )
    : v.stale
      ? h.span
          .class('rw-checks')
          .attr('data-state', 'stale')
          .children('Files changed since the check · Run it again')
      : h.span
          .class(sample ? 'rw-checks' : 'rw-verified')
          .attr(
            'data-state',
            sample ? 'recorded' : v.verified ? 'verified' : 'failure-summary'
          )
          .children(
            (sample ? 'Recorded: the change ' : 'The change ') +
              (v.verified ? 'passed ' : 'failed ') +
              v.verifyCmd,
            sample
              ? ' · Checks run in the desktop app. Nothing ran here.'
              : counts.applied && counts.applied < s.changes.length
                ? ' · The check covered the whole change. Current files may differ.'
                : ''
          );
  return h.section
    .key('review')
    .class('rw-changes rw-review')
    .children(
      h.div
        .class('rw-diff-head')
        .children(
          button(
            h,
            'Back to task',
            M.SetView({ view: 'workspace' }),
            ArrowLeft,
            'ghost'
          ).attr('title', 'Esc'),
          h.h1(
            'Diff · ' +
              fileCountLabel(s.changes.length) +
              ' · +' +
              delta.addedLines +
              ' -' +
              delta.removedLines
          ),
          h.span
            .class('rw-diff-goal truncate')
            .attr('title', m.instructions)
            .children(m.instructions)
        ),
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
        v?.checked &&
          !v.verified &&
          h.details
            .class('rw-verified rw-warning')
            .attrs({ 'data-state': 'failed', open: '' })
            .children(
              h.summary(
                'Check failed · ' +
                  v.turns +
                  (v.turns === 1 ? ' try' : ' tries') +
                  ' · ' +
                  v.verifyCmd
              ),
              h.pre
                .class('rw-pre')
                .children(v.compactOutput || 'The check printed nothing.')
            ),
        h.div.class('rw-sources').children(
          h.div.class('rw-source').children(h.strong('Your file')),
          h.div.class('rw-source').children(
            h.strong
              .class('truncate')
              .attr('title', source)
              .children(status, source ? ' · ' + source : ''),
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
              originalAriaLabel: 'Your file · ' + path,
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
      h.footer
        .class('rw-change-footer')
        .children(
          h.div.class('rw-rail-actions').children(more),
          h.div
            .class('rw-decision')
            .children(
              h.div
                .class('rw-check-line')
                .children(
                  check ? checkStatus(h, check) : verdict,
                  check &&
                    !sample &&
                    button(
                      h,
                      'Output',
                      M.SetTerminalTab({ tab: 'check' }),
                      SquareTerminal,
                      'ghost'
                    ).attr(
                      'title',
                      'Show the check output in the terminal panel'
                    ),
                  !sample &&
                    (running
                      ? button(h, 'Stop', M.StopCheck(), CircleStop, 'outline')
                      : command
                        ? button(
                            h,
                            check ? 'Run again' : 'Run check',
                            M.RunReviewCheck(),
                            Play,
                            'outline',
                            m.reviewBusy
                          ).attr(
                            'title',
                            'Runs ' +
                              command +
                              ' against your files as they are now: ' +
                              counts.applied +
                              ' of ' +
                              s.changes.length +
                              ' applied.'
                          )
                        : button(
                            h,
                            'Open Terminal',
                            M.ToggleTerminal(),
                            SquareTerminal,
                            'outline'
                          ).attr(
                            'title',
                            'No check command is set. Run your own in the terminal.'
                          ))
                ),
              (state === 'Unchecked' || state === 'CheckFailed') &&
                button(
                  h,
                  sample ? 'Simulate accept' : 'Accept anyway',
                  M.ApplyAllChanges(),
                  undefined,
                  'outline',
                  busy
                ).attr(
                  'title',
                  state === 'Unchecked'
                    ? 'Writes every file. No check has run.'
                    : 'Writes every file although the check failed.'
                ),
              button(
                h,
                identical
                  ? 'Already matches'
                  : applied
                    ? sample
                      ? 'Simulate revert file'
                      : 'Revert file'
                    : sample
                      ? 'Simulate apply file'
                      : 'Apply file',
                applied
                  ? M.RevertChange({ id: change.id })
                  : M.ApplyChange({ id: change.id }),
                applied ? Undo2 : Check,
                'brand',
                identical || busy
              )
            )
        )
    );
}
