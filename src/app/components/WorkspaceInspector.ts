import { Meter, Tabs } from 'effect/ui/kit';
import { Button } from '#ui/button';
import { TabsList, TabsTab, TabsIndicator, TabsPanel } from '#ui/tabs';
import {
  MeterRoot,
  MeterLabel,
  MeterTrack,
  MeterIndicator,
  MeterValue,
} from '#ui/meter';
import {
  BookOpen,
  CircleStop,
  Clipboard,
  Clock3,
  Cpu,
  FilePenLine,
  History,
  Layers,
  MessageSquare,
  Settings2,
  ShieldCheck,
  Sparkles,
  Swords,
  WandSparkles,
  Zap,
} from 'lucide';
import { ARCANE_SPELLBOOK } from '#lib/spellbook';
import {
  CONTEXT_BUDGET_PRESETS,
  estimateTokens,
  formatTokenCount as fmt,
} from '#lib/token_estimator';
import {
  analyzePromptContext,
  recommendEditFormat,
} from '#lib/prompt_optimizer';
import { getCauldronMood } from '#lib/wizard_lore';
import { M, type H, type AppModel } from '../types';
import { allAgents, getProbe, savings, sumTokens } from '../state/domain';
import { autoVerifyOn, harnessArmed, maxTurnsOf } from '../state/turns';
import {
  button,
  icon,
  iconButton,
  key,
  modKey,
  picker,
  popover,
  row,
  toggleButton,
  valueField,
} from './controls';
import { spellIcons } from './Launchpad';
import { titleCase } from './CommandPalette';

function cauldron(h: H, m: AppModel, bypassed: boolean) {
  const tokens = sumTokens(m) + estimateTokens(m.instructions),
    max = m.contextBudgetLimit,
    saved = savings(m);
  const mood = getCauldronMood(tokens, max);
  const report = analyzePromptContext({
    files: [...m.context],
    instructions: m.instructions,
    totalTokens: tokens,
    budgetLimit: max,
    uShapedOrdering: m.uShapedOrdering,
    arcaneQuips: m.arcaneQuipsEnabled,
  });
  return h.section
    .class('rw-cauldron' + (bypassed ? ' rw-manual-bypassed' : ''))
    .attr('data-bypassed', bypassed ? 'true' : 'false')
    .children(
      Meter(h, {
        props: {
          value: Math.min(tokens, max),
          max,
          valueText: fmt(tokens) + ' of ' + fmt(max),
        },
        view: meter =>
          MeterRoot(h, meter, {
            level:
              tokens > max ? 'high' : tokens > max * 0.7 ? 'medium' : undefined,
          })
            .attr('title', m.arcaneQuipsEnabled ? mood.quip : mood.serious)
            .children(
              MeterLabel(h, meter).children('Token Cauldron'),
              MeterValue(h, meter).children(fmt(tokens) + ' / ' + fmt(max)),
              MeterTrack(h, meter, { class: 'h-1.5' }).children(
                MeterIndicator(h, meter)
              )
            ),
      }),
      h.div.class('rw-line').children(
        h.small(
          m.contextPending
            ? 'Reading files…'
            : m.selectedFilePaths.length -
                m.skeletonFilePaths.length +
                ' full · ' +
                m.skeletonFilePaths.length +
                ' skel' +
                (saved ? ' · −' + fmt(saved) : '')
        ),
        picker(
          h,
          'Token budget',
          String(max),
          CONTEXT_BUDGET_PRESETS.map(p => ({
            id: String(p.limit),
            name: fmt(p.limit),
          })),
          v => M.SetBudget({ value: Number(v) })
        )
      ),
      report.diagnostics.length > 0 &&
        h.details(
          h.summary('Context quality · ' + report.score + '/100'),
          report.diagnostics.map(d =>
            h.div.class('rw-hint').children(
              d.message,
              d.actionType &&
                button(
                  h,
                  d.actionLabel!,
                  M.Optimize({
                    kind: d.actionType,
                    paths: d.targetPaths ?? [],
                  }),
                  undefined,
                  'secondary'
                )
            )
          )
        )
    );
}
// One compact row: the command, the turn budget, and the auto-verify switch.
function verifyRow(h: H, m: AppModel, busy: boolean) {
  const on = autoVerifyOn(m),
    turns = maxTurnsOf(m);
  return h.div
    .class('rw-verify')
    .attr('data-armed', harnessArmed(m) ? 'true' : 'false')
    .children(
      h.label
        .class('rw-verify-label')
        .attr('for', 'verify-cmd')
        .children(icon(h, ShieldCheck, 13), 'Verify'),
      h.input
        .id('verify-cmd')
        .class('rw-verify-cmd')
        .attrs({
          placeholder: 'e.g. pnpm test',
          autocomplete: 'off',
          spellcheck: 'false',
          title: 'Runs after each patch. Failures feed one repair turn.',
        })
        .value(m.verifyCmd ?? '')
        .disabled(busy)
        .on('input', ({ value }) => M.SetVerifyCmd({ value })),
      h.div.class('rw-turns-wrap').children(
        h.span.class('rw-turns-label').children('Turns'),
        h.div
          .class('rw-turns')
          .attrs({ role: 'group', 'aria-label': 'Max turns' })
          .children(
            ([1, 2] as const).map(n =>
              h.button
                .attrs({
                  'aria-pressed': turns === n ? 'true' : 'false',
                  title: n === 1 ? 'Single attempt' : 'Allow one repair turn',
                })
                .disabled(busy)
                .on('click', M.SetMaxTurns({ value: n }))
                .children(String(n))
            )
          )
      ),
      h.button
        .class('rw-verify-switch')
        .attrs({
          role: 'switch',
          'aria-label': 'Auto-verify',
          'aria-checked': on ? 'true' : 'false',
          title: on ? 'Auto-verify on' : 'Auto-verify off',
        })
        .disabled(busy)
        .on('click', M.ToggleAutoVerify())
        .children(h.span())
    );
}
function liveStageSummary(m: AppModel) {
  const p = m.harness;
  if (!p) return 'Live response · ' + m.single.elapsed + 's';
  const stageLabel =
    p.stage === 'pack'
      ? 'Pack'
      : p.stage === 'patch'
        ? 'Patch'
        : p.stage === 'verify'
          ? 'Verify'
          : titleCase(p.stage);
  const turn = p.turn ? ` · Turn ${p.turn}/${p.maxTurns}` : '';
  return `${stageLabel}${turn} · ${m.single.elapsed}s`;
}
function compose(h: H, m: AppModel) {
  const probe = getProbe(m),
    advice = recommendEditFormat([...m.context]),
    edit = m.composerMode === 'edit',
    closedLoop = harnessArmed(m);
  const busy = !!m.runs.length || !!m.preparing || m.reviewBusy;
  const singleRun = m.runs.find(r => r.target === 'single');
  const agents = allAgents(m).filter(a => a.available);
  const models = probe?.models ?? [];
  return h.div.class('rw-compose pb-5').children(
    h.div.class('rw-line').children(
      h.div.class('rw-mini-tabs').children(
        (['edit', 'qa'] as const).map(mode =>
          h.button
            .attr('aria-pressed', mode === m.composerMode ? 'true' : 'false')
            .on('click', M.SetMode({ mode }))
            .children(
              icon(h, mode === 'edit' ? FilePenLine : MessageSquare, 13),
              mode === 'edit' ? 'Edit' : 'Q&A'
            )
        )
      ),
      popover(h, m, 'spells', 'Spellbook', BookOpen, () =>
        h.div(
          ARCANE_SPELLBOOK.map((spell, i) =>
            row(h, spell.title, M.ApplySpell({ id: spell.id }), spellIcons[i])
          )
        )
      )
    ),
    h.div.class('rw-instructions').children(
      h.label.attr('for', 'instructions').children('Instructions'),
      h.div.class('rw-prompt-box').children(
        h.textarea
          .id('instructions')
          .attrs({
            placeholder: edit
              ? 'Describe the change you want to make…'
              : 'Ask about the selected code…',
            spellcheck: 'false',
          })
          .value(m.instructions)
          .on('input', valueField('instructions'))
      ),
      h.div
        .class('rw-line')
        .children(
          button(
            h,
            m.contextBusy ? 'Finding files…' : 'Auto-Cast Context',
            M.AutoCastContext(),
            Sparkles,
            'ghost',
            m.contextBusy
          ),
          h.small(fmt(estimateTokens(m.instructions)) + ' tok')
        )
    ),
    cauldron(h, m, closedLoop),
    h.div.class('rw-agent').children(
      h.div
        .class('rw-line')
        .children(
          h.strong
            .class('flex items-center gap-1.5')
            .children(icon(h, Cpu), 'ACP provider'),
          iconButton(
            h,
            'Configure ACP providers',
            M.OpenModal({ modal: 'acp' }),
            Settings2
          )
        ),
      agents.length
        ? picker(
            h,
            'ACP provider',
            m.selectedAgentId,
            [
              ...(!m.selectedAgentId
                ? [{ id: '', name: 'Choose provider' }]
                : []),
              ...agents,
            ],
            id => M.SelectAgent({ id }),
            busy
          )
        : button(
            h,
            m.discovering ? 'Discovering…' : 'Set up ACP',
            M.OpenModal({ modal: 'acp' }),
            undefined,
            'outline'
          ),
      m.selectedAgentId &&
        picker(
          h,
          'ACP model',
          m.selectedModelId,
          [
            ...(!m.selectedModelId
              ? [
                  {
                    id: '',
                    name: m.probing.includes(m.selectedAgentId)
                      ? 'Probing…'
                      : probe?.ok
                        ? 'Agent default'
                        : 'Probe provider',
                  },
                ]
              : []),
            ...models,
          ],
          id => M.SelectModel({ id }),
          busy || !models.length
        ),
      edit && verifyRow(h, m, busy),
      closedLoop &&
        h.div
          .class('rw-harness-armed')
          .attrs({ role: 'note', 'data-harness-note': 'true' })
          .children(
            icon(h, Sparkles, 13),
            h.span(
              'Auto-Cast packs context automatically while Auto-Verify is armed. Manual file selection and prompt options are bypassed until toggled off.'
            )
          )
    ),
    Button(h, {
      onPress: M.RunAcpSingle(),
      class: 'rw-primary',
      props: { disabled: busy },
    }).children(
      icon(h, closedLoop ? ShieldCheck : WandSparkles),
      closedLoop ? 'Run & Verify' : edit ? 'Cast Patch via ACP' : 'Ask via ACP',
      key(h, modKey('↵'))
    ),
    singleRun && m.modal !== 'answer'
      ? h.div
          .class('rw-live-pill')
          .attrs({ role: 'status', 'aria-live': 'polite' })
          .children(
            h.button
              .on('click', M.OpenModal({ modal: 'answer' }))
              .children(
                icon(h, singleRun.harness ? ShieldCheck : Clock3, 13),
                h.span.class('truncate').children(liveStageSummary(m))
              ),
            button(
              h,
              'Cancel',
              M.CancelAcpRun({ id: singleRun.id }),
              CircleStop,
              'outline'
            )
          )
      : (m.single.rawMarkdown || m.single.streamStatus) &&
          button(
            h,
            singleRun
              ? 'Live response · ' + m.single.elapsed + 's'
              : 'Last response',
            M.OpenModal({ modal: 'answer' }),
            Clock3,
            'secondary'
          ),
    h.div
      .class('rw-secondary' + (closedLoop ? ' rw-manual-bypassed' : ''))
      .children(
        edit &&
          h.details(
            h.summary(
              'Edit format',
              h.span.class('ml-auto').children(titleCase(m.editFormat))
            ),
            h.div.class('rw-mini-tabs').children(
              (['whole', 'diff', 'unified'] as const).map(format =>
                h.button
                  .attr(
                    'aria-pressed',
                    m.editFormat === format ? 'true' : 'false'
                  )
                  .on('click', M.SetFormat({ format }))
                  .children(titleCase(format))
              )
            ),
            advice &&
              h.div
                .class('rw-hint')
                .children(
                  button(
                    h,
                    'AdaEdit · ' + titleCase(advice.recommended),
                    M.SetFormat({ format: advice.recommended }),
                    Zap,
                    'brand'
                  ),
                  advice.reason
                )
          ),
        toggleButton(
          h,
          'U-shaped ordering',
          M.ToggleUOrder(),
          m.uShapedOrdering,
          Layers
        ),
        row(
          h,
          'Meta prompts' +
            (m.enabledMetaPromptIds.length
              ? ' (' + m.enabledMetaPromptIds.length + ')'
              : ''),
          M.OpenModal({ modal: 'meta' }),
          BookOpen
        ),
        h.details(
          h.summary('Manual clipboard'),
          h.div.class('rw-stack').children(
            h.div
              .class('rw-line')
              .children(
                button(h, 'Preview', M.PreviewPrompt()),
                button(h, 'Copy prompt', M.CopyPrompt(), Clipboard, 'secondary')
              ),
            h.textarea
              .class('rw-field')
              .attrs({
                placeholder: 'Paste a Markdown patch…',
                'aria-label': 'Markdown response',
                rows: '6',
              })
              .value(m.legacy)
              .on('input', valueField('legacy')),
            button(
              h,
              'Review response',
              M.StartReviewFromMarkdown({
                markdown: m.legacy,
                sourceModel: 'Clipboard',
              }),
              undefined,
              'brand',
              !m.legacy.trim() || busy
            )
          )
        )
      )
  );
}
export function WorkspaceInspector(h: H, m: AppModel) {
  return h.aside.class('rw-inspector').children(
    Tabs(h, {
      key: 'compose',
      props: {
        value: m.panel,
        tabs: [{ value: 'compose' }, { value: 'history' }],
      },
      onEmit: {
        Selected: ({ value }) =>
          M.Panel({ panel: value === 'history' ? 'history' : 'compose' }),
      },
      view: t =>
        t.root(h.div.class('rw-inspector-tabs')).children(
          h.div.class('rw-rail-head').children(
            TabsList(h, t, { class: 'rw-rail-tabs' })
              .attr('aria-label', 'Inspector')
              .children(
                TabsTab(h, t, { value: 'compose' }).children(
                  icon(h, FilePenLine),
                  'Compose'
                ),
                TabsTab(h, t, { value: 'history' }).children(
                  icon(h, History),
                  'History'
                ),
                TabsIndicator(h, t)
              ),
            iconButton(h, 'Patch Arena', M.SetView({ view: 'arena' }), Swords)
          ),
          TabsPanel(h, t, {
            value: 'compose',
            class: 'rw-rail-body thin-scrollbar',
          })?.children(compose(h, m)),
          TabsPanel(h, t, {
            value: 'history',
            class: 'rw-rail-body thin-scrollbar',
          })?.children(
            h.div.class('rw-stack p-4').children(
              m.promptHistory.length
                ? button(h, 'Clear history', M.ClearHistory())
                : h.p('Your recent prompts will appear here.'),
              m.promptHistory.map(entry =>
                h.button
                  .class('rw-history')
                  .on('click', M.RestoreHistory({ id: entry.id }))
                  .children(
                    h.small(new Date(entry.timestamp).toLocaleString()),
                    h.p(entry.instructions)
                  )
              )
            )
          )
        ),
    })
  );
}
