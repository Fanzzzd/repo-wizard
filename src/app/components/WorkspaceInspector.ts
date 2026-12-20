import {
  BookOpen,
  Clipboard,
  Clock3,
  History,
  Layers,
  ShieldCheck,
  CircleStop,
  Search,
} from 'lucide';
import { isDemoPath } from '#lib/demo_sentinel';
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
import { M, type H, type AppModel } from '../types';
import {
  savings,
  sumTokens,
  relative,
  taskAction,
  canRunTask,
  isIdle,
} from '../state/domain';
import { autoVerifyOn, harnessArmed, maxTurnsOf } from '../state/turns';
import {
  button,
  icon,
  picker,
  popover,
  row,
  toggleButton,
  valueField,
  modKey,
} from './controls';
import { titleCase } from './CommandPalette';
import {
  fileCountLabel,
  filesButton,
  railHidden,
  FocusCurrent,
} from './ChangeNavigator';
import { AgentInputs } from './AgentInputs';

function context(h: H, m: AppModel) {
  const tokens = sumTokens(m) + estimateTokens(m.instructions),
    max = m.contextBudgetLimit,
    saved = savings(m);

  const report = analyzePromptContext({
    files: [...m.context],
    instructions: m.instructions,
    totalTokens: tokens,
    budgetLimit: max,
    uShapedOrdering: m.uShapedOrdering,
    arcaneQuips: false,
  });

  const count = m.selectedFilePaths.length;
  return h.section
    .class('rw-context')
    .attr('aria-label', 'Context estimate')
    .children(
      h.details(
        h.summary
          .attr('title', 'Selected files + task text')
          .children(
            m.contextPending
              ? 'Reading files…'
              : (count ? fileCountLabel(count) : 'No files selected') +
                  ' · ~' +
                  fmt(tokens) +
                  ' / ' +
                  fmt(max) +
                  ' tokens',
            tokens > max
              ? ' · Over budget by ~' + fmt(tokens - max) + ' tokens'
              : tokens > max * 0.9
                ? ' · Near budget'
                : ''
          ),
        h.div.class('rw-stack').children(
          h.div.class('rw-line').children(
            'Selected files + task text',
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
          !!saved && h.small('Outlines save ~' + fmt(saved) + ' tokens'),
          m.selectedFilePaths.map(path =>
            h.div
              .class('rw-line')
              .children(
                h.span
                  .class('truncate')
                  .attr('title', path)
                  .children(relative(m, path)),
                button(
                  h,
                  m.skeletonFilePaths.includes(path)
                    ? 'Use full content'
                    : 'Use outline',
                  M.ToggleSkeleton({ path })
                )
              )
          ),
          !!count && button(h, 'Clear selection', M.ClearSelection()),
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
      ),
      button(
        h,
        m.contextBusy ? 'Finding files…' : 'Find relevant files',
        M.AutoCastContext(),
        Search,
        'ghost',
        m.contextBusy || m.contextPending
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
        .children('Auto-verify', h.span())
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

export function WorkspaceInspector(h: H, m: AppModel) {
  const armed = harnessArmed(m),
    busy = !isIdle(m),
    sample = isDemoPath(m.rootPath),
    compare = m.taskMode === 'compare',
    run = taskAction(m),
    canRun = !sample && canRunTask(m);
  const singleRun = m.runs.find(r => r.target === 'single'),
    advice = recommendEditFormat([...m.context]);
  const title = h.div
    .class('rw-line')
    .children(
      railHidden(m) && filesButton(h, m.files.length),
      h.h1(
        m.panel === 'history'
          ? 'Recent prompts'
          : m.instructions
            ? 'Task'
            : 'New task'
      ),
      button(
        h,
        m.panel === 'history' ? 'Back to task' : 'Recent prompts',
        M.Panel({ panel: m.panel === 'history' ? 'compose' : 'history' }),
        History
      )
    );
  if (m.panel === 'history')
    return h.div.class('rw-task-scroll').children(
      h.div.class('rw-form').children(
        title,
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
    );
  const instructions = h.textarea
    .id('instructions')
    .class('rw-field')
    .attrs({
      placeholder: 'Describe the change and how to check it.',
      spellcheck: 'false',
    })
    .disabled(!!m.preparing)
    .value(m.instructions)
    .on('input', valueField('instructions'));
  const disclosure = armed
    ? 'Temporarily writes candidate files and runs ' +
      m.verifyCmd +
      '. Builds its own context. Your selected files and prompt options are saved for other modes.'
    : compare
      ? (m.contestants.length === 2 ? 'Both' : 'All') +
        ' agents receive the same prompt. Each provider may charge for its run. ACP file writes and terminal access are disabled. Use trusted local agents.'
      : (m.taskMode === 'single' && autoVerifyOn(m)
          ? 'No check configured. This run will only request a patch. '
          : '') +
        'The agent receives your task and selected context. Your provider may charge for this run. Use trusted local agents.';
  return h.section
    .class('rw-composer')
    .attr('aria-label', 'Task composer')
    .children(
      h.div.class('rw-task-scroll').children(
        h.div.class('rw-form').children(
          title,
          h.div
            .class('rw-task-modes')
            .attrs({ role: 'group', 'aria-label': 'Task mode' })
            .children(
              (['compare', 'single', 'ask'] as const).map(mode =>
                button(
                  h,
                  { compare: 'Compare', single: 'Single agent', ask: 'Ask' }[
                    mode
                  ],
                  M.SetTaskMode({ mode }),
                  undefined,
                  'ghost',
                  busy,
                  { pressed: m.taskMode === mode }
                )
              )
            ),
          h.div.class('rw-line').children(
            h.label.attr('for', 'instructions').children('Task instructions'),
            popover(h, m, 'spells', 'Templates', BookOpen, () =>
              h.div(
                ARCANE_SPELLBOOK.map(spell =>
                  row(h, spell.title, M.ApplySpell({ id: spell.id }), BookOpen)
                )
              )
            )
          ),
          instructions
            .onMount(FocusCurrent({}))
            .on(
              'keydown',
              e =>
                canRun &&
                !m.modal &&
                !m.menu &&
                !m.drawer &&
                !m.confirmation &&
                e.key === 'Enter' &&
                (e.meta || e.ctrl) &&
                !e.alt &&
                !e.shift &&
                !e.composing &&
                !e.repeat
                  ? run.message
                  : undefined,
              { preventDefault: true }
            ),
          armed
            ? h.div
                .class('rw-automatic')
                .children(
                  h.strong('Context will be selected automatically'),
                  h.p(
                    fileCountLabel(m.selectedFilePaths.length) +
                      ' saved for manual runs.'
                  )
                )
            : context(h, m),
          sample
            ? h.p(
                'Sample · In memory. Agent runs are available in the desktop app.'
              )
            : AgentInputs(h, m),
          !sample && m.taskMode === 'single' && verifyRow(h, m, busy),
          !m.review &&
            m.reviewError &&
            h.p
              .class('rw-warning')
              .attr('role', 'alert')
              .children(m.reviewError),
          h.details.class('rw-advanced').children(
            h.summary('Advanced', armed ? ' · Saved for manual runs' : ''),
            m.composerMode === 'edit' &&
              h.div.class('rw-line').children(
                'Edit format',
                picker(
                  h,
                  'Edit format',
                  m.editFormat,
                  ['whole', 'diff', 'unified'].map(id => ({
                    id,
                    name: titleCase(id),
                  })),
                  value =>
                    M.SetFormat({ format: value as AppModel['editFormat'] })
                )
              ),
            advice &&
              m.composerMode === 'edit' &&
              h.div
                .class('rw-hint')
                .children(
                  button(
                    h,
                    'Suggested format · ' + titleCase(advice.recommended),
                    M.SetFormat({ format: advice.recommended })
                  ),
                  advice.reason
                ),
            toggleButton(
              h,
              'Put focus files at prompt edges',
              M.ToggleUOrder(),
              m.uShapedOrdering,
              Layers
            ),
            row(h, 'Prompt rules', M.OpenModal({ modal: 'meta' }), BookOpen),
            h.div
              .class('rw-actions')
              .children(
                button(h, 'Preview', M.PreviewPrompt()),
                button(h, 'Copy prompt', M.CopyPrompt(), Clipboard)
              )
          )
        )
      ),
      h.footer.class('rw-task-footer').children(
        singleRun
          ? h.div
              .class('rw-live-pill rw-actions')
              .attr('role', 'status')
              .children(
                button(
                  h,
                  liveStageSummary(m),
                  M.OpenModal({ modal: 'answer' }),
                  Clock3
                ),
                button(
                  h,
                  'Cancel',
                  M.CancelAcpRun({ id: singleRun.id }),
                  CircleStop,
                  'outline'
                )
              )
          : m.review
            ? button(
                h,
                'Resume review',
                M.SetView({ view: 'review' }),
                undefined,
                'brand'
              )
            : sample || m.preparingComparison || m.runs.length
              ? button(
                  h,
                  m.submittedComparison || m.preparingComparison
                    ? 'Open comparison'
                    : 'Reset sample',
                  m.submittedComparison || m.preparingComparison
                    ? M.SetView({ view: 'arena' })
                    : M.LoadDemoWorkspace(),
                  undefined,
                  'brand'
                )
              : [
                  h.p
                    .attr('data-harness-note', armed ? 'true' : undefined)
                    .children(disclosure),
                  h.div
                    .class('rw-actions')
                    .children(
                      button(
                        h,
                        run.label,
                        run.message,
                        undefined,
                        'brand',
                        !canRun
                      ).attr(
                        'title',
                        modKey('Enter') + ' in Task instructions'
                      ),
                      (m.single.rawMarkdown || m.single.streamStatus) &&
                        button(
                          h,
                          'Last response',
                          M.OpenModal({ modal: 'answer' }),
                          Clock3
                        )
                    ),
                ]
      )
    );
}
