import { isDemoPath } from '#lib/demo_sentinel';
import {
  ArrowLeft,
  Check,
  CircleAlert,
  Columns2,
  Cpu,
  FileDiff,
  Fingerprint,
  Plus,
  Radio,
  RotateCcw,
  ShieldCheck,
  Swords,
  WandSparkles,
} from 'lucide';
import { Button } from '#ui/button';
import { AttachMonacoDiff } from '#lib/monaco_mount';
import { getLanguageForFilePath } from '#lib/language_service';
import { formatConfidence, getArenaVerdict } from '#lib/wizard_lore';
import type { ChangeOperation, PatchTelemetry } from '../../types';
import { M, type H, type AppModel, type ArenaContestantState } from '../types';
import {
  allAgents,
  basename,
  computeFileConsensus,
  getOperationTargetPath,
  getProbe,
  operationFor,
  proposal,
  telemetry,
  variant,
} from '../state/domain';
import { titleCase } from './CommandPalette';
import { button, icon, iconButton, picker, valueField } from './controls';

const lanes = ['bg-indigo-400', 'bg-cyan-500', 'bg-amber-500', 'bg-rose-400'];
const tones = {
  emerald:
    'border-emerald-500/35 bg-emerald-500/8 text-emerald-800 dark:text-emerald-300',
  indigo:
    'border-indigo-500/35 bg-indigo-500/8 text-indigo-800 dark:text-indigo-300',
  amber:
    'border-amber-500/35 bg-amber-500/8 text-amber-800 dark:text-amber-300',
  rose: 'border-rose-500/35 bg-rose-500/8 text-rose-800 dark:text-rose-300',
};
const pill =
  'inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium tabular-nums whitespace-nowrap ';
const disclosure =
  'text-xs text-muted-foreground [&_summary]:py-1 [&_summary:hover]:text-foreground';
const shortName = (name: string) =>
  name
    .replace(/^OpenCode\s*\/\s*/i, '')
    .replace(/\s+(?:1214\s+)?Free$/i, '')
    .trim() || name;

function output(h: H, label: string, text: string) {
  return h.details
    .key(label)
    .class(disclosure)
    .children(
      h.summary(label),
      h.pre
        .class('rw-output thin-scrollbar mt-1 text-foreground')
        .children(text)
    );
}

function stream(h: H, c: ArenaContestantState, runId: string) {
  const text = c.rawMarkdown || c.thought;
  const respChars = c.rawMarkdown.length;
  const respLines = c.rawMarkdown
    ? 1 + (c.rawMarkdown.match(/\n/g)?.length ?? 0)
    : 0;
  const thoughtChars = c.thought.length;
  const thoughtLines = c.thought
    ? 1 + (c.thought.match(/\n/g)?.length ?? 0)
    : 0;
  const header =
    respChars === 0 && thoughtChars > 0
      ? `Thinking · ${c.elapsed}s · 0 chars · ${thoughtChars} thought chars · ${thoughtLines} ${thoughtLines === 1 ? 'line' : 'lines'}`
      : `Streaming · ${c.elapsed}s · ${respChars} chars · ${respLines} ${respLines === 1 ? 'line' : 'lines'}` +
        (thoughtChars > 0 ? ` · ${thoughtChars} thought` : '');
  return h.div.class('grid min-w-0 gap-2').children(
    h.div
      .class('rw-line flex-wrap')
      .children(
        h.span
          .class(
            'inline-flex items-center gap-2 text-xs font-medium tabular-nums'
          )
          .children(
            h.span
              .class(
                'size-2 rounded-full bg-emerald-500 motion-safe:animate-pulse'
              )
              .children(),
            header
          ),
        button(h, 'Cancel', M.CancelAcpRun({ id: runId }), undefined, 'outline')
      ),
    // Keep padding outside the seven-line viewport (7 × leading-5).
    h.div.class('rounded-md border bg-background px-3 py-2').children(
      h.div
        .class('flex h-[8.75rem] flex-col justify-end overflow-hidden')
        .children(
          h.pre
            .class(
              'm-0 shrink-0 font-mono text-xs leading-5 whitespace-pre-wrap wrap-anywhere'
            )
            .children(
              text
                ? text
                    .slice(-900)
                    .split('\n')
                    .slice(-12)
                    .map((line, i) =>
                      h.span
                        .class(
                          line.startsWith('+')
                            ? 'text-success'
                            : line.startsWith('-')
                              ? 'text-rose-700 dark:text-rose-300'
                              : ''
                        )
                        .children(i ? '\n' : '', line)
                    )
                : 'Waiting for the first token…',
              h.span.class('text-brand').children('▍')
            )
        )
    ),
    c.streamStatus && h.small.class('wrap-anywhere').children(c.streamStatus)
  );
}

function patchInspection(h: H, info: PatchTelemetry, quips: boolean) {
  const { strategy, hunksApplied, canonicalHash, entropy } = info;
  const approximate = strategy === 'fuzzy' || strategy === 'indent_normalized';
  return h.span
    .class(
      'rw-patch-inspection flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] font-normal text-muted-foreground tabular-nums'
    )
    .children(
      h.span
        .class(
          'rounded border px-1.5 font-medium ' +
            (approximate
              ? tones.amber
              : 'border-border bg-card text-foreground')
        )
        .children(titleCase(strategy.replaceAll('_', ' '))),
      h.span(hunksApplied + (hunksApplied === 1 ? ' hunk' : ' hunks')),
      canonicalHash &&
        h.span
          .class('rw-fingerprint inline-flex items-center gap-1 font-mono')
          .children(
            icon(h, Fingerprint, 13),
            h.span.class('sr-only').children('Canonical hash '),
            canonicalHash.slice(0, 8)
          ),
      entropy &&
        h.span
          .class(
            entropy.curseLevel === 'calm' ? 'text-success' : 'text-warning'
          )
          .children(
            (quips
              ? 'LOO Curse Meter · ' + titleCase(entropy.curseLevel)
              : 'Entropy · ' +
                (entropy.curseLevel === 'calm'
                  ? 'Normal'
                  : titleCase(entropy.curseLevel))) +
              ' · z ' +
              entropy.zScore.toFixed(2)
          )
    );
}

function verdictCard(
  h: H,
  m: AppModel,
  c: ArenaContestantState,
  busy: boolean
) {
  const a = c.analysis!;
  const verdict = getArenaVerdict(a);
  const metric = pill + 'border-border bg-card text-foreground';
  const inspections = a.operations.flatMap(op => {
    const info = telemetry(op);
    if (!info) return [];
    return [
      h.div
        .class('grid min-w-0 gap-1')
        .children(
          a.operations.length > 1 &&
            h.span
              .class('text-xs text-foreground wrap-anywhere')
              .children(getOperationTargetPath(op)),
          patchInspection(h, info, m.arcaneQuipsEnabled)
        ),
    ];
  });
  const moreFiles = inspections.length - 2;
  return h.div
    .class('rounded-lg border border-l-[3px] p-3 ' + tones[verdict.tone])
    .children(
      h.div
        .class('rw-line')
        .children(
          h.strong
            .class('text-sm')
            .children(m.arcaneQuipsEnabled ? verdict.title : 'Patch verdict'),
          button(
            h,
            'Pick all',
            M.PickAll({ id: c.id }),
            Check,
            'outline',
            busy || !a.operations.length
          )
        ),
      h.p
        .class('mt-1 text-xs text-muted-foreground')
        .children(m.arcaneQuipsEnabled ? verdict.quip : verdict.serious),
      h.div
        .class('mt-2 flex flex-wrap gap-1.5')
        .children(
          h.span
            .class(metric)
            .children(a.fileCount + (a.fileCount === 1 ? ' file' : ' files')),
          h.span
            .class(metric)
            .children(
              h.span.class('text-success').children('+' + a.totalAddedLines),
              h.span
                .class('text-rose-700 dark:text-rose-300')
                .children('−' + a.totalRemovedLines)
            ),
          h.span
            .class(metric)
            .children(formatConfidence(a.avgConfidence) + ' conf')
        ),
      inspections.length > 0 &&
        h.div
          .class('mt-2 grid gap-2 border-t border-current/15 pt-2')
          .children(
            inspections.slice(0, 2),
            moreFiles > 0 &&
              h.details
                .class(disclosure)
                .children(
                  h.summary(
                    moreFiles + (moreFiles === 1 ? ' more file' : ' more files')
                  ),
                  h.div.class('grid gap-2').children(inspections.slice(2))
                )
          ),
      a.warnings.length > 0 &&
        output(
          h,
          `Match warnings (${a.warnings.length})`,
          a.warnings.join('\n')
        )
    );
}

function stage(h: H, m: AppModel, c: ArenaContestantState, busy: boolean) {
  const run = m.runs.find(r => r.target === c.id);
  if (run) return stream(h, c, run.id);
  if (c.isAnalyzing)
    return h.div
      .class('rounded-lg border bg-background p-4 text-xs')
      .children('Analyzing patch…');
  if (c.analysis && isDemoPath(m.rootPath))
    return h.small('Sample · In memory');
  if (c.analysis) return verdictCard(h, m, c, busy);
  if (c.error) return null;
  const p = getProbe(m, c.acpAgentId);
  const provider = allAgents(m).find(a => a.available && a.id === c.acpAgentId);
  const model = p?.models.find(x => x.id === c.acpModelId);
  const canceled = c.streamStatus === 'Canceled';
  const ready = provider && p?.ok;
  const probing = m.probing.includes(c.acpAgentId);
  return h.div
    .class(
      'flex min-h-[clamp(88px,13vh,142px)] flex-col justify-center gap-2 rounded-lg border bg-background p-3'
    )
    .children(
      h.div
        .class('rw-line flex-wrap')
        .children(
          h.strong
            .class('min-w-0 flex-1 wrap-anywhere')
            .children(
              provider
                ? provider.name +
                    ' · ' +
                    (model?.name || c.acpModelId || 'Agent default')
                : 'Choose an ACP provider'
            ),
          h.span
            .class(
              pill +
                (ready && !canceled
                  ? tones.emerald
                  : 'border-border text-muted-foreground')
            )
            .children(
              icon(h, ShieldCheck, 13),
              canceled
                ? 'Canceled'
                : probing
                  ? 'Probing…'
                  : ready
                    ? 'Ready · Read-only guard'
                    : 'Awaiting ACP'
            )
        ),
      h.small(
        canceled
          ? 'Launch a new duel to restart this stream.'
          : ready
            ? 'Press Launch Wizard Duel to stream concurrently with zero disk writes.'
            : 'Select a provider above or open Providers to probe an ACP agent.'
      )
    );
}

function seat(
  h: H,
  m: AppModel,
  c: ArenaContestantState,
  index: number,
  busy: boolean
) {
  const run = m.runs.find(r => r.target === c.id);
  const p = getProbe(m, c.acpAgentId);
  const agents = allAgents(m).filter(a => a.available);
  const canceled = c.streamStatus === 'Canceled';
  const set =
    (field: 'name' | 'acpAgentId' | 'acpModelId' | 'rawMarkdown') =>
    (value: string) =>
      M.SetContestant({ id: c.id, field, value });
  const title = shortName(c.name || 'Model ' + (index + 1));
  const letter = c.slot;
  return h.section
    .key(c.id)
    .class('rw-seat')
    .children(
      h.div
        .class('rw-line')
        .children(
          h.div
            .class('flex min-w-0 items-center gap-2')
            .children(
              h.span
                .class(
                  'inline-flex items-center gap-1.5 rounded-md border bg-background px-2 py-1 font-mono text-xs'
                )
                .children(
                  h.span
                    .class('size-2 rounded-full ' + lanes[index])
                    .children(),
                  letter
                ),
              h.div
                .class('grid min-w-0 wrap-anywhere')
                .children(
                  h.strong.class('text-sm').children(title),
                  c.acpModelId &&
                    c.acpModelId !== title &&
                    h.small
                      .class('rw-model-id font-mono')
                      .children(c.acpModelId)
                )
            ),
          m.contestants.length > 2 &&
            !busy &&
            iconButton(h, 'Remove contestant', M.RemoveContestant({ id: c.id }))
        ),
      h.div
        .class('grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-2')
        .children(
          picker(
            h,
            'Provider for ' + c.name,
            c.acpAgentId,
            [{ id: '', name: 'Provider' }, ...agents],
            set('acpAgentId'),
            busy
          ),
          picker(
            h,
            'Model for ' + c.name,
            c.acpModelId,
            [{ id: '', name: 'Agent default' }, ...(p?.models ?? [])],
            set('acpModelId'),
            busy || !p?.models.length
          )
        ),
      stage(h, m, c, busy),
      c.error &&
        h.div
          .class(
            'flex max-h-28 gap-2 overflow-auto rounded-md border p-2.5 text-xs whitespace-pre-wrap wrap-anywhere select-text [&_svg]:shrink-0 ' +
              tones.rose
          )
          .attr('role', 'alert')
          .children(icon(h, CircleAlert), c.error),
      c.thought && output(h, 'Thought stream', c.thought),
      !run &&
        c.rawMarkdown &&
        (c.analysis || canceled || c.error) &&
        output(h, 'Inspect raw output', c.rawMarkdown),
      !run &&
        h.details
          .key('legacy')
          .class('mt-auto border-t pt-1 ' + disclosure)
          .children(
            h.summary('Paste raw response'),
            h.div.class('mt-1 grid gap-2').children(
              h.input
                .class('rw-field')
                .attr('aria-label', 'Contestant name')
                .value(c.name)
                .disabled(busy)
                .on('input', e => set('name')(e.value)),
              h.textarea
                .class('rw-field rw-stream')
                .attrs({
                  placeholder: 'Paste a patch to analyze…',
                  'aria-label': 'Patch from ' + c.name,
                })
                .value(c.rawMarkdown)
                .disabled(busy)
                .on('input', e => set('rawMarkdown')(e.value)),
              button(
                h,
                c.isAnalyzing ? 'Analyzing…' : 'Analyze',
                M.AnalyzeArenaMarkdown({ id: c.id }),
                undefined,
                'secondary',
                busy || !c.rawMarkdown.trim()
              )
            )
          )
    );
}

const steps = [
  [
    Radio,
    'Concurrent ACP Stream',
    'Send one prompt to every model. Watch live output or cancel individual streams.',
  ],
  [
    Fingerprint,
    'Agentless Canonical Hashing',
    'Group matching edits by file and patch hash without another model call.',
  ],
  [
    FileDiff,
    'A-vs-B Diff & Risk-First Review',
    'Compare edits side by side. Pick a winner per file and review risky changes first.',
  ],
] as const;

function workflow(h: H, m: AppModel) {
  const active = m.contestants.some(c => c.isStreaming)
    ? 0
    : m.contestants.some(c => c.isAnalyzing)
      ? 1
      : -1;
  return h.section
    .class('mx-5 mb-5 flex grow flex-col rounded-lg border bg-card')
    .children(
      h.h3.class('border-b px-4 py-3').children('Live Duel Workflow'),
      h.ol
        .class('grid grow items-stretch md:grid-cols-3')
        .children(
          steps.map(([symbol, title, detail], i) =>
            h.li
              .class(
                'flex flex-col justify-center gap-2 px-5 ' +
                  (active < 0 ? 'py-4 md:gap-3' : 'py-3')
              )
              .children(
                active < 0 &&
                  h.div
                    .class('flex items-center gap-3')
                    .children(
                      h.span
                        .class(
                          'rounded-lg border border-border bg-background p-2 text-brand'
                        )
                        .children(icon(h, symbol, 19)),
                      i < 2 &&
                        h.span
                          .class(
                            'hidden grow border-t border-dashed border-input md:block'
                          )
                          .children()
                    ),
                h.h3
                  .class(
                    'flex items-center gap-1.5 text-sm ' +
                      (i === active ? 'text-success' : '')
                  )
                  .children(
                    active >= 0 && icon(h, symbol, 16),
                    h.span
                      .class('font-mono text-muted-foreground')
                      .children(`0${i + 1} · `),
                    title
                  ),
                h.p
                  .class('max-w-[46ch] text-xs leading-5 text-muted-foreground')
                  .children(detail)
              )
          )
        )
    );
}

function reviewPicks(h: H, m: AppModel, busy: boolean) {
  const count = m.submittedComparison?.selectedWinners.length ?? 0;
  return button(
    h,
    `Review picks (${count})`,
    M.StartReviewFromOps(),
    Check,
    'brand',
    busy || !count || m.reviewBusy
  );
}

function proposalMetrics(c: ArenaContestantState, op: ChangeOperation) {
  const info = telemetry(op);
  if (info)
    return `${formatConfidence(info.confidence)} conf · +${info.addedLines} −${info.removedLines}`;
  const a = c.analysis!;
  if (!a.avgConfidence) return op.type;
  return `${op.type} · ${formatConfidence(a.avgConfidence)} avg conf · +${a.totalAddedLines} −${a.totalRemovedLines} overall`;
}

function compare(
  h: H,
  m: AppModel,
  path: string,
  ids: readonly string[],
  busy: boolean
) {
  const pair = ids.flatMap(id => {
    const c = m.contestants.find(row => row.id === id);
    const op = c && operationFor(c, path);
    return c && op ? [{ c, op }] : [];
  });
  if (pair.length !== 2) return consensusList(h, m, busy);
  const [{ op: opA }, { op: opB }] = pair;
  const isDistinct = variant(opA) !== variant(opB);
  const winner = new Map(m.submittedComparison?.selectedWinners).get(path);
  return h.div.class('rw-viewer').children(
    h.div
      .class('rw-toolbar')
      .children(
        button(
          h,
          'Back to Arena',
          M.CloseArenaCompare(),
          ArrowLeft,
          'secondary'
        ),
        h.strong
          .class('min-w-0 grow truncate font-mono')
          .attr('title', path)
          .children(path),
        h.span
          .class(pill + (isDistinct ? tones.amber : tones.emerald))
          .children(
            isDistinct
              ? 'Comparing 2 distinct proposals'
              : 'Comparing 2 matching proposals (canonical consensus)'
          ),
        reviewPicks(h, m, busy)
      ),
    h.div
      .class(
        'grid shrink-0 grid-cols-1 divide-y border-b bg-card sm:grid-cols-2 sm:divide-x sm:divide-y-0'
      )
      .children(
        pair.map(({ c, op }, i) => {
          const picked = winner === c.id;
          const info = telemetry(op);
          const side = i ? 'Right' : 'Left';
          return h.div
            .class(
              'flex min-w-0 flex-wrap items-center gap-2 px-4 py-3 ' +
                (picked ? 'bg-brand-wash' : '')
            )
            .children(
              h.div.class('grid min-w-0 flex-1 gap-0.5').children(
                h.strong
                  .class('truncate')
                  .attr('title', c.name)
                  .children(
                    h.span
                      .class(
                        'mr-2 inline-block size-2 rounded-full ' +
                          lanes[m.contestants.indexOf(c)]
                      )
                      .children(),
                    side.toUpperCase() + ' · ' + c.name
                  ),
                h.small(proposalMetrics(c, op)),
                info && patchInspection(h, info, m.arcaneQuipsEnabled)
              ),
              button(
                h,
                picked ? 'Picked' : 'Pick ' + side,
                M.PickWinner({
                  path,
                  id: c.id,
                  revision: c.revision,
                  generation: m.submittedComparison?.generation ?? -1,
                }),
                picked ? Check : undefined,
                picked ? 'brand' : 'outline',
                busy || m.reviewBusy
              ).attr('aria-pressed', picked ? 'true' : 'false')
            );
        })
      ),
    h.div.class('rw-editor').onMount(
      AttachMonacoDiff({
        purpose: 'compare',
        documentKey: JSON.stringify([
          m.submittedComparison?.generation,
          path,
          ...ids,
        ]),
        originalAriaLabel: pair[0].c.id + ' · ' + pair[0].c.name + ' · ' + path,
        modifiedAriaLabel: pair[1].c.id + ' · ' + pair[1].c.name + ' · ' + path,
        original: proposal(opA),
        modified: proposal(opB),
        dark: m.dark,
        language: getLanguageForFilePath(path) ?? 'plaintext',
        renderSideBySide: !m.paneWidth || m.paneWidth >= 760,
      })
    )
  );
}

function consensusList(h: H, m: AppModel, busy: boolean) {
  const consensus = computeFileConsensus(m.contestants);
  if (!consensus.length) return workflow(h, m);
  const winners = new Map(m.submittedComparison?.selectedWinners);
  return h.section.class('shrink-0 border-t bg-card').children(
    h.div
      .class('rw-toolbar')
      .children(
        h.strong.class('grow').children('File consensus · ' + consensus.length),
        !isDemoPath(m.rootPath) &&
          button(h, 'Auto-pick', M.AutoPick(), WandSparkles, 'secondary', busy),
        reviewPicks(h, m, busy)
      ),
    consensus.map(
      ({
        filePath: path,
        contestantIds,
        agreeingCount,
        totalTouching,
        distinctVariants,
      }) => {
        const rows = m.contestants.filter(c => contestantIds.includes(c.id));
        const first = variant(operationFor(rows[0], path)!);
        const other = rows.find(c => variant(operationFor(c, path)!) !== first);
        const file = basename(path);
        const directory = path.slice(0, -file.length);
        return h.div
          .key(path)
          .class('rw-picks hover:bg-muted/50')
          .children(
            h.div
              .class('grid min-w-0 flex-[1_1_150px]')
              .attr('title', path)
              .children(
                h.strong.class('truncate').children(file),
                directory && h.small.class('truncate').children(directory)
              ),
            other
              ? h.span
                  .class(pill + tones.amber)
                  .children(`Disagreement (${distinctVariants})`)
              : totalTouching > 1
                ? h.span
                    .class(pill + tones.emerald)
                    .children(`Consensus ${agreeingCount}/${totalTouching}`)
                : h.span
                    .class(pill + 'border-border text-muted-foreground')
                    .children('Single proposal'),
            (other || rows.length >= 2) &&
              button(
                h,
                other ? 'Compare A vs B' : 'Inspect A vs B',
                M.OpenArenaCompare({
                  path,
                  models: [rows[0].id, (other ?? rows[1]).id],
                }),
                Columns2,
                other ? 'brand' : 'outline',
                busy
              ),
            h.div.class('flex max-w-full flex-wrap gap-1.5').children(
              rows.map(c => {
                const picked = winners.get(path) === c.id;
                const op = operationFor(c, path)!;
                const info = telemetry(op);
                return h.button
                  .key(c.id)
                  .class(
                    'rw-proposal grid w-68 max-w-full grid-cols-1 content-center gap-1 rounded-md border px-2.5 py-1.5 text-left text-xs font-medium ' +
                      (picked
                        ? 'border-brand bg-brand-wash text-brand'
                        : 'border-border bg-background hover:border-brand')
                  )
                  .attrs({
                    'aria-pressed': picked ? 'true' : 'false',
                    title: c.name,
                  })
                  .disabled(busy)
                  .on(
                    'click',
                    M.PickWinner({
                      path,
                      id: c.id,
                      revision: c.revision,
                      generation: m.submittedComparison?.generation ?? -1,
                    })
                  )
                  .children(
                    h.span
                      .class(
                        'flex flex-wrap items-center justify-between gap-x-2'
                      )
                      .children(
                        h.span
                          .class('inline-flex min-w-0 items-center gap-1')
                          .children(
                            picked && icon(h, Check, 13),
                            h.span.class('truncate').children(shortName(c.name))
                          ),
                        h.span
                          .class(
                            'text-[11px] font-normal text-muted-foreground tabular-nums'
                          )
                          .children(proposalMetrics(c, op))
                      ),
                    info && patchInspection(h, info, m.arcaneQuipsEnabled)
                  );
              })
            )
          );
      }
    )
  );
}

export function PatchArenaView(h: H, m: AppModel) {
  if (m.submittedComparison)
    m = { ...m, contestants: m.submittedComparison.slots };
  const path = m.arenaComparePath,
    ids = m.arenaCompareModels;
  const busy =
    !!m.runs.length || !!m.preparing || m.contestants.some(c => c.isAnalyzing);
  if (path && ids) return compare(h, m, path, ids, busy);
  return h.section
    .class('rw-full rw-arena rw-observatory-bg thin-scrollbar')
    .children(
      h.div
        .class('rw-toolbar')
        .children(
          h.h2('Patch Arena'),
          h.small
            .class('grow')
            .children(
              'Read-only staging · ' +
                m.selectedFilePaths.length +
                (m.selectedFilePaths.length === 1 ? ' file' : ' files')
            ),
          button(h, 'Providers', M.OpenModal({ modal: 'acp' }), Cpu),
          button(
            h,
            'Add model',
            M.AddContestant(),
            Plus,
            'ghost',
            busy || m.contestants.length >= 4
          ),
          iconButton(h, 'Reset Arena', M.ResetArena(), RotateCcw).disabled(busy)
        ),
      h.div.class('rw-duel shrink-0').children(
        h.textarea
          .class('rw-field')
          .attrs({
            'aria-label': 'Duel instructions',
            placeholder: 'Give every model the same editing task…',
            rows: '2',
          })
          .value(m.instructions)
          .on('input', valueField('instructions')),
        Button(h, {
          variant: 'brand',
          class: 'h-10',
          props: { disabled: busy },
          onPress: M.RunAcpDuel(),
        }).children(icon(h, Swords), 'Launch Wizard Duel')
      ),
      h.div
        .class('rw-seats shrink-0')
        .children(m.contestants.map((c, i) => seat(h, m, c, i, busy))),
      consensusList(h, m, busy)
    );
}
