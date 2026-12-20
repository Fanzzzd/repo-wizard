import { Check, Clipboard, CircleStop } from 'lucide';
import { formatTokenCount as fmt } from '#lib/token_estimator';
import {
  M,
  type H,
  type AppModel,
  type HarnessStage,
  type HarnessProgress,
} from '../types';
import { button } from './controls';
import { fileCountLabel } from './ChangeNavigator';

const RAIL = [
  ['pack', 'Pack'],
  ['patch', 'Patch'],
  ['verify', 'Verify'],
  ['done', 'Done'],
] as const;
type StepState = 'pending' | 'active' | 'done' | 'failed';
// Map the live stage onto the four fixed rail steps.
function stepStates(p: HarnessProgress, live: boolean): StepState[] {
  const order: HarnessStage[] = RAIL.map(([stage]) => stage);
  const halted = p.stage === 'failed' || p.stage === 'canceled';
  const reached = halted
    ? p.command
      ? 2
      : p.turn > 0
        ? 1
        : 0
    : order.indexOf(p.stage);
  return order.map((_, i) => {
    if (i < reached) return 'done';
    if (i > reached) return 'pending';
    if (halted) return 'failed';
    if (p.stage === 'done') return p.verified === false ? 'failed' : 'done';
    return live ? 'active' : 'done';
  });
}
function harnessRail(h: H, p: HarnessProgress, live: boolean) {
  const states = stepStates(p, live);
  const filesMetric =
    !p.files && p.stage === 'pack'
      ? 'Packing…'
      : fileCountLabel(p.files) +
        (p.skeletonFiles
          ? ` (${p.skeletonFiles} ${p.skeletonFiles === 1 ? 'outline' : 'outlines'})`
          : '');
  return h.div
    .class('rw-harness')
    .attrs({ role: 'region', 'aria-live': 'polite' })
    .children(
      h.ol
        .class('rw-rail')
        .attr('aria-label', 'Run & Verify progress')
        .children(
          RAIL.map(([stage, label], i) =>
            h.li
              .class('rw-rail-step')
              .attrs({
                'data-stage': stage,
                'data-state': states[i],
                ...(states[i] === 'active' ? { 'aria-current': 'step' } : {}),
              })
              .children(
                stage === 'done' && p.stage === 'done' && p.verified === false
                  ? 'Failed'
                  : label
              )
          ),
          p.repairStage &&
            h.li
              .class('rw-rail-repair')
              .attr('title', 'Repair after ' + p.repairStage + ' failure')
              .children('Repair')
        ),
      h.small
        .class('rw-harness-metrics')
        .children(
          [
            filesMetric,
            p.promptTokens ? fmt(p.promptTokens) + ' prompt tokens' : '',
            p.skeletonTokensSaved
              ? fmt(p.skeletonTokensSaved) + ' tokens saved by outlines'
              : '',
            p.turn ? 'Turn ' + p.turn + '/' + p.maxTurns : '',
            p.command,
          ]
            .filter(Boolean)
            .join(' · ')
        ),
      p.diagnostic &&
        h.details
          .class('rw-harness-diagnostic')
          .children(
            h.summary('Repair diagnostic · ' + (p.repairStage ?? 'verify')),
            h.pre.class('rw-output').children(p.diagnostic.slice(-2400))
          )
    );
}
export function AgentOutput(h: H, m: AppModel, inline = false) {
  const run = m.runs.find(r => r.target === 'single'),
    s = m.single;
  const lines = s.rawMarkdown
    ? 1 + (s.rawMarkdown.match(/\n/g)?.length ?? 0)
    : 0;
  const live = !!run?.harness;
  return h.div
    .class('rw-stack')
    .children(
      m.harness && harnessRail(h, m.harness, live),
      h.div
        .class('rw-line flex-wrap')
        .children(
          h.strong(m.singleLabel),
          h.small(
            `${s.elapsed}s · ${s.rawMarkdown.length} chars · ${lines} ${lines === 1 ? 'line' : 'lines'} · ${s.thought.length} agent note chars`
          )
        ),
      h.small(s.streamStatus),
      s.thought &&
        h.details(
          h.summary('Agent notes'),
          h.pre.class('rw-output').children(s.thought)
        ),
      inline
        ? h.details(
            h.summary('Live log'),
            h.pre
              .class('rw-output')
              .children(s.rawMarkdown || s.thought || 'Waiting for output…')
          )
        : h.pre
            .class('rw-output')
            .children(
              run
                ? s.rawMarkdown.slice(-3500) || s.thought.slice(-600)
                : s.rawMarkdown
            ),
      inline
        ? null
        : run
          ? button(
              h,
              'Cancel turn',
              M.CancelAcpRun({ id: run.id }),
              CircleStop,
              'outline'
            )
          : h.div
              .class('rw-line')
              .children(
                m.legacyClipboardEnabled &&
                  button(
                    h,
                    'Copy answer',
                    M.CopyText({ text: s.rawMarkdown }),
                    Clipboard,
                    'secondary',
                    !s.rawMarkdown
                  ),
                button(
                  h,
                  'Review as patch',
                  M.ReviewAgentResponse(),
                  Check,
                  'brand',
                  !s.rawMarkdown || m.reviewBusy
                )
              )
    );
}
