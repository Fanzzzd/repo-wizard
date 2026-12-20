import {
  Check,
  CheckCheck,
  Columns2,
  RotateCcw,
  Undo2,
  Flag,
  ShieldAlert,
  ShieldCheck,
} from 'lucide';
import { formatTokenCount as fmt } from '#lib/token_estimator';
import { AttachMonacoDiff } from '#lib/monaco_mount';
import { getLanguageForFilePath } from '#lib/language_service';
import { computeChangeRiskScore } from '#lib/prompt_optimizer';
import { M, type H, type AppModel, type HarnessVerification } from '../types';
import { getOperationTargetPath, telemetry } from '../state/domain';
import { button, icon } from './controls';

function verificationBadge(h: H, v: HarnessVerification) {
  const turns = v.turns + (v.turns === 1 ? ' turn' : ' turns');
  const tokens = v.promptTokens ? ' · ' + fmt(v.promptTokens) + ' tok' : '';
  const skel = v.skeletonTokensSaved
    ? ' · −' + fmt(v.skeletonTokensSaved) + ' skel'
    : '';
  if (v.verified)
    return h.div
      .class('rw-verified')
      .attrs({ role: 'status', 'data-state': 'verified' })
      .children(
        icon(h, ShieldCheck, 14),
        h.strong('Verified'),
        h.span(
          ' · ' +
            v.verifyCmd +
            ' · ' +
            v.verifyMs +
            'ms' +
            tokens +
            ' · ' +
            turns +
            skel
        )
      );
  return h.details
    .class('rw-verified')
    .attrs({ role: 'alert', 'data-state': 'failed', open: '' })
    .children(
      h.summary(
        icon(h, ShieldAlert, 14),
        h.strong('Verify failed · ' + turns),
        h.span(' · ' + v.verifyCmd + tokens + skel)
      ),
      h.pre
        .class('rw-output')
        .children(v.compactOutput || 'No verify output was captured.')
    );
}

export function DiffReviewView(h: H, m: AppModel) {
  const s = m.review;
  if (!s) return h.div.class('rw-empty').children('Preparing a snapshot…');
  const change = s.changes.find(c => c.id === s.activeId) ?? s.changes[0];
  const op = change.operation,
    path = getOperationTargetPath(op);
  const original = new Map(s.originals).get(change.id) ?? '';
  const modified =
    op.type === 'move' ? original : op.type === 'delete' ? '' : op.content;
  const info = telemetry(op),
    entropy = info?.entropy;
  const applied = s.changes.filter(c => c.status === 'applied').length;
  const pending = s.changes.filter(
    c => c.status === 'pending' || c.status === 'error'
  ).length;
  return h.section.class('rw-review').children(
    h.aside.class('rw-review-list').children(
      h.div
        .class('rw-page-head')
        .children(
          h.h2('Risk-first review'),
          h.small(applied + ' applied · ' + pending + ' pending')
        ),
      h.div.class('grow overflow-y-auto').children(
        s.changes.map(c => {
          const t = telemetry(c.operation);
          return h.button
            .class('rw-review-row')
            .attr('aria-pressed', change.id === c.id ? 'true' : 'false')
            .on('click', M.SelectChange({ id: c.id }))
            .children(
              h.div
                .class('rw-line')
                .children(
                  h.small('Risk ' + computeChangeRiskScore(c)),
                  h.small
                    .class(
                      c.status === 'applied'
                        ? 'text-success'
                        : c.status === 'error'
                          ? 'text-destructive'
                          : ''
                    )
                    .children(c.status)
                ),
              h.strong(getOperationTargetPath(c.operation)),
              h.small(
                c.operation.type,
                t ? ' · +' + t.addedLines + ' −' + t.removedLines : '',
                c.sourceModel ? ' · ' + c.sourceModel : ''
              )
            );
        })
      ),
      h.div
        .class('rw-stack p-3 border-t')
        .children(
          h.div
            .class('rw-line')
            .children(
              button(
                h,
                'Apply All',
                M.ApplyAllChanges(),
                CheckCheck,
                'secondary',
                m.reviewBusy || !pending
              ),
              button(
                h,
                'Reset All',
                M.ResetAllChanges(),
                RotateCcw,
                'ghost',
                m.reviewBusy || !applied
              )
            ),
          button(
            h,
            'Finish Review',
            M.FinishReview(),
            Flag,
            'outline',
            m.reviewBusy
          ),
          h.small(
            'Finish keeps applied changes and releases the backup. Keys: j/k navigate · a apply · r revert · d diff.'
          )
        )
    ),
    h.div.class('rw-viewer').children(
      s.harnessVerification && verificationBadge(h, s.harnessVerification),
      h.div.class('rw-review-bar').children(
        h.strong
          .class('truncate grow')
          .attr('title', path)
          .children(path, op.type === 'move' ? ' → ' + op.toPath : ''),
        m.arcaneQuipsEnabled && s.combo >= 2 && h.small('Combo ×' + s.combo),
        button(h, s.sideBySide ? 'Inline' : 'Split', M.ToggleDiff(), Columns2),
        change.status === 'applied'
          ? button(
              h,
              'Revert',
              M.RevertChange({ id: change.id }),
              Undo2,
              'outline',
              m.reviewBusy
            )
          : button(
              h,
              change.status === 'identical' ? 'Identical' : 'Apply',
              M.ApplyChange({ id: change.id }),
              Check,
              'brand',
              m.reviewBusy || change.status === 'identical'
            )
      ),
      h.div.class('rw-badges').children(
        h.span(op.type),
        change.sourceModel && h.span(change.sourceModel),
        info &&
          h.span(
            info.strategy.replaceAll('_', ' ') +
              ' · ' +
              Math.round(info.confidence * 100) +
              '%'
          ),
        info &&
          h.span(
            '+' +
              info.addedLines +
              ' −' +
              info.removedLines +
              ' · ' +
              info.hunksApplied +
              (info.hunksApplied === 1 ? ' hunk' : ' hunks')
          ),
        entropy &&
          h.span
            .class(
              entropy.curseLevel === 'calm' ? 'text-success' : 'text-warning'
            )
            .attr(
              'title',
              'Mean ' +
                entropy.meanBits.toFixed(2) +
                ' bits · baseline ' +
                entropy.baselineBits.toFixed(2)
            )
            .children(
              (m.arcaneQuipsEnabled
                ? 'LOO Curse Meter · ' + entropy.curseLevel
                : 'Entropy · ' +
                  (entropy.curseLevel === 'calm'
                    ? 'normal'
                    : entropy.curseLevel)) +
                ' · z ' +
                entropy.zScore.toFixed(2)
            )
      ),
      entropy &&
        entropy.suspiciousLines.length > 0 &&
        h.details.class('rw-warnings').children(
          h.summary(
            'Inspect ' + entropy.suspiciousLines.length + ' unusual lines'
          ),
          entropy.suspiciousLines.map(x =>
            h.p(
              'L' +
                x.lineNumber +
                ' · ' +
                x.bits.toFixed(1) +
                ' bits · ' +
                x.preview
            )
          )
        ),
      info?.warnings.length
        ? h.div.class('rw-warnings').children(info.warnings.join(' · '))
        : null,
      s.error &&
        s.errorChangeId === change.id &&
        h.div.class('rw-warnings').attr('role', 'alert').children(s.error),
      h.div.class('rw-editor').onMount(
        AttachMonacoDiff({
          purpose: 'review',
          documentKey: JSON.stringify([s.backupId, change.id]),
          originalAriaLabel: 'Snapshot · ' + path,
          modifiedAriaLabel:
            (change.status === 'applied' ? 'Applied' : 'Selected') +
            (change.sourceModel ? ' · ' + change.sourceModel : '') +
            ' · ' +
            path,
          original,
          modified,
          language: getLanguageForFilePath(path) ?? 'plaintext',
          renderSideBySide:
            s.sideBySide && (!m.paneWidth || m.paneWidth >= 760),
          dark: m.dark,
        })
      )
    )
  );
}
