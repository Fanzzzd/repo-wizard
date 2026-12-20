import { Mount } from 'effect/ui';

import { getLanguageForFilePath } from '#lib/language_service';
import { AttachMonacoDiff, AttachMonacoEditor } from '#lib/monaco_mount';
import {
  M,
  type AppModel,
  type H,
  type ArenaContestantState,
  type Slot,
} from '../types';
import {
  basename,
  comparisonFiles,
  resolvePair,
  telemetry,
  type ComparisonFile,
} from '../state/domain';
import { SourceMark } from './SourceMark';
import {
  ChangeNavigator,
  lineDelta,
  groupLabels,
  railHidden,
  originalTask,
  compactCode,
  fileCountLabel,
  filesButton,
} from './ChangeNavigator';
import { fileIcon } from './FileIcon';
import { ArrowRight, ArrowLeft, Info, Activity } from 'lucide';
import { button, picker } from './controls';

type Source = ComparisonFile['sources'][number];
const lines = (s: string) => (s ? s.split('\n').length : 0);
export function issues(c: ArenaContestantState) {
  return [
    ...new Set([
      ...(c.analysis?.errors ?? []),
      ...(c.analysis?.warnings ?? []),
      ...(c.analysis?.operations.flatMap(op => telemetry(op)?.warnings ?? []) ??
        []),
      ...(!c.analysis?.errors.length && c.error ? [c.error] : []),
    ]),
  ];
}
export function progress(h: H, m: AppModel, c: ArenaContestantState) {
  const run = m.runs.find(r => r.target === c.id),
    text = c.rawMarkdown || c.thought;
  const state = c.isAnalyzing
    ? 'Analyzing'
    : c.error
      ? 'Failed'
      : c.isStreaming
        ? c.rawMarkdown
          ? 'Streaming'
          : c.thought
            ? 'Agent notes'
            : c.streamStatus || 'Connecting…'
        : c.streamStatus === 'Canceled'
          ? 'Canceled'
          : c.analysis?.operations.length
            ? 'Ready'
            : 'No usable changes';
  return h.article
    .class('rw-progress-row')
    .children(
      h.div
        .class('rw-line')
        .children(
          SourceMark(h, c.id),
          h.strong(c.name),
          h.span
            .class('grow')
            .children(
              state +
                ' · ' +
                c.elapsed +
                's · ' +
                c.rawMarkdown.length +
                ' chars · ' +
                lines(c.rawMarkdown) +
                (lines(c.rawMarkdown) === 1 ? ' line' : ' lines') +
                (c.thought
                  ? ' · Agent notes · ' +
                    c.thought.length +
                    ' chars · ' +
                    lines(c.thought) +
                    ' lines'
                  : '')
            ),
          run &&
            button(
              h,
              'Cancel',
              M.CancelAcpRun({ id: run.id }),
              undefined,
              'outline'
            )
        ),
      h.small(
        c.analysis
          ? fileCountLabel(c.analysis.fileCount) + ' touched'
          : 'Files pending analysis'
      ),
      c.error && h.p.attr('role', 'alert').children(c.error),
      h.details(
        h.summary('Expand output'),
        h.div
          .class('rw-tail-frame')
          .children(
            h.div
              .class('rw-tail')
              .children(
                h.pre(
                  (text || 'Waiting for output…')
                    .slice(-2000)
                    .split('\n')
                    .slice(-7)
                    .join('\n')
                )
              )
          )
      )
    );
}

function sourceHeader(
  h: H,
  m: AppModel,
  f: ComparisonFile,
  s: Source,
  other: Source | undefined,
  index: number
) {
  const { slot, operation: op } = s,
    chosen = f.winner === slot.id,
    shared = f.kind === 'identical';
  const label = shared
    ? 'Identical · ' + f.sources.map(x => x.slot.id).join(' and ')
    : slot.name;
  const side = index ? 'right' : 'left';
  const operation =
    op.type === 'move'
      ? op.fromPath + ' → ' + op.toPath
      : op.type === 'delete'
        ? 'Delete ' + op.filePath
        : op.isNewFile
          ? 'New file'
          : '';
  return h.div
    .class('rw-source')
    .attr('data-chosen', String(chosen))
    .attr('data-slot', slot.id)
    .children(
      other && compactCode(m) && h.strong(index ? '+' : '−'),
      SourceMark(h, slot.id, chosen),
      other && m.submittedComparison!.slots.length > 2
        ? picker(
            h,
            'Source on the ' + side,
            slot.id,
            f.sources
              .filter(x => x.slot.id !== other.slot.id)
              .map(x => ({
                id: x.slot.id,
                name: x.slot.id + ' · ' + x.slot.name,
              })),
            id => M.SetComparisonSide({ side, id: id as Slot })
          )
        : h.strong
            .class('truncate grow')
            .attrs({ title: label, tabindex: '0' })
            .children(label),
      operation &&
        h.span.class('truncate').attr('title', operation).children(operation),
      lineDelta(h, m, op),
      button(
        h,
        chosen
          ? '✓ Using ' + slot.id
          : shared
            ? 'Use shared version'
            : 'Use ' + slot.id,
        M.PickWinner({
          path: f.path,
          id: slot.id,
          generation: m.submittedComparison!.generation,
          revision: slot.revision,
        }),
        undefined,
        'outline',
        !!m.review || m.reviewBusy,
        { pressed: chosen }
      ).attr(
        'title',
        m.review
          ? 'Finish the open review to change picks.'
          : chosen
            ? 'Click to clear this pick for ' + basename(f.path) + '.'
            : 'Take ' +
              (shared ? 'the shared version' : slot.name) +
              ' for ' +
              basename(f.path) +
              '. Nothing is written yet.'
      )
    );
}
function code(h: H, m: AppModel, path: string, left: Source, right?: Source) {
  const language = getLanguageForFilePath(path) ?? 'plaintext';
  const summary = (s: Source) =>
    s.operation.type === 'delete'
      ? 'Delete ' + path
      : s.operation.type === 'move'
        ? path + ' → ' + s.operation.toPath
        : null;
  const text = (s: Source) =>
    'content' in s.operation ? s.operation.content : '';
  const label = (s: Source) => s.slot.id + ' · ' + s.slot.name + ' · ' + path;
  if (right && !summary(left) && !summary(right))
    return h.div
      .key('diff-editor')
      .class('rw-code')
      .onMount(
        AttachMonacoDiff({
          purpose: 'compare',
          documentKey: JSON.stringify([
            m.submittedComparison!.generation,
            path,
            left.slot.id,
            right.slot.id,
          ]),
          originalAriaLabel: label(left),
          modifiedAriaLabel: label(right),
          original: text(left),
          modified: text(right),
          language,
          dark: m.dark,
          renderSideBySide: !compactCode(m),
        })
      );
  const pane = (s: Source) =>
    summary(s)
      ? h.pre.class('rw-operation').children(summary(s)!)
      : h.div
          .class('rw-code')
          .attr('aria-label', label(s))
          .onMount(
            AttachMonacoEditor({
              content: text(s),
              language,
              dark: m.dark,
              readOnly: true,
            }).pipe(Mount.map(content => M.EditorChanged({ content })))
          );
  return right
    ? h.div.class('rw-operations').children(pane(left), pane(right))
    : pane(left);
}
export function PatchArenaView(h: H, m: AppModel) {
  const result = m.submittedComparison,
    files = comparisonFiles(m),
    f = files.find(f => f.path === m.arenaComparePath) ?? files[0];
  const edit = button(
      h,
      'Edit task',
      M.SetView({ view: 'workspace' }),
      ArrowLeft
    ),
    details = button(
      h,
      'Run details',
      M.SetDrawer({ drawer: 'run' }),
      Activity
    );
  if (m.preparingComparison)
    return h.div
      .class('rw-empty')
      .children(
        h.p(m.preparingComparison.taskText),
        h.strong('Preparing prompt…'),
        edit
      );
  const running =
    result?.slots.some(c => c.isStreaming || c.isAnalyzing) ||
    m.runs.some(r => r.target !== 'single');
  if (!result || running || !f)
    return h.section.class('rw-run-progress').children(
      h.h1(running ? 'Run progress' : 'No usable changes'),
      h.p(result?.taskText ?? ''),
      result?.slots.map(c => progress(h, m, c)),
      edit,
      result && button(h, 'Inspect responses', M.SetDrawer({ drawer: 'run' }))
    );
  const pair = resolvePair(f, m.arenaCompareModels),
    left =
      f.sources.find(s => s.slot.id === (pair?.[0] ?? f.winner)) ??
      f.sources[0],
    right = f.sources.find(s => s.slot.id === pair?.[1]);
  const chosen = files.filter(f => f.winner).length,
    n = files.length,
    coverage = result.slots.filter(c => c.analysis?.operations.length).length;
  const warnings = result.slots.flatMap(issues),
    hidden = railHidden(m);
  const outside =
    f.winner && f.winner !== left.slot.id && f.winner !== right?.slot.id;
  return h.section
    .key('comparison')
    .class('rw-changes rw-comparison')
    .children(
      originalTask(h, m),
      !hidden && ChangeNavigator(h, m, files),
      h.div.class('rw-sheet').children(
        h.div.class('rw-path').children(
          // The tab strip already lists a short set. The drawer earns its
          // button when tabs are hidden or the list outgrows one row.
          (hidden || n > 4) && filesButton(h, n),
          !compactCode(m) && fileIcon(h, f.path),
          h.strong
            .class('truncate grow')
            .attr('title', f.path)
            .children(f.path),
          h.span
            .class('rw-kind')
            .children(
              groupLabels[f.kind],
              outside ? ' · Using ' + f.winner : ''
            ),

          button(h, 'Details', M.SetDrawer({ drawer: 'file' }), Info),
          m.paneWidth && m.paneWidth < 600 ? null : details
        ),
        coverage < result.slots.length &&
          h.div.class('rw-warning').children(
            coverage +
              ' of ' +
              result.slots.length +
              ' agents returned changes. ',
            result.slots
              .filter(c => c.error)
              .map(c => h.p(c.id + ' failed · ' + c.error))
          ),
        !!warnings.length &&
          button(
            h,
            warnings.length +
              ' warning' +
              (warnings.length === 1 ? '' : 's') +
              ' · Inspect responses',
            M.SetDrawer({ drawer: 'run' })
          ),
        f.kind === 'normalized' &&
          h.p
            .class('rw-warning')
            .children('Formatting or comments may differ. Choose a version.'),
        h.div
          .class('rw-sources')
          .children(
            sourceHeader(h, m, f, left, right, 0),
            right && sourceHeader(h, m, f, right, left, 1)
          ),
        code(h, m, f.path, left, right)
      ),
      h.footer.class('rw-change-footer').children(
        !hidden && h.div.class('rw-rail-actions').children(edit),
        h.div.class('rw-decision').children(
          hidden && edit,
          !hidden &&
            h.progress.attrs({
              max: String(n),
              value: String(chosen),
              'aria-label': 'Files chosen',
            }),
          h.span
            .attr('role', 'status')
            .children(
              chosen + ' of ' + n + ' picked',
              h.span
                .class('sr-only')
                .children(
                  f.winner
                    ? '. Using ' + f.winner + ' for ' + f.path
                    : '. ' + f.path + ' unchosen'
                )
            ),
          h.span
            .class('rw-checks')
            .children(
              m.review
                ? 'A review is open for these picks'
                : chosen
                  ? 'Review diffs each pick against your files. Nothing is written yet.'
                  : 'Pick a version for at least one file'
            ),
          m.review
            ? button(
                h,
                'Resume review',
                M.SetView({ view: 'review' }),
                undefined,
                'brand'
              )
            : button(
                h,
                chosen ? 'Review ' + fileCountLabel(chosen) : 'Review files',
                M.StartReviewFromOps(),
                ArrowRight,
                'brand',
                !chosen || m.reviewBusy
              )
        )
      )
    );
}
