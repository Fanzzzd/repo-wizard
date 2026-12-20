import {
  BookOpen,
  Bot,
  Columns2,
  ArrowRight,
  Clipboard,
  WandSparkles,
  FolderTree,
  SlidersHorizontal,
  Eye,
  FileDiff,
  Play,
  Plus,
  X,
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
import { fileCountLabel, FocusCurrent } from './ChangeNavigator';
import { splitter } from './Splitter';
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
          .attr('title', 'Selected files + task text (excludes rules)')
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
            h.span('Files + instructions'),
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
          toggleButton(
            h,
            'Put focus files at prompt edges',
            M.ToggleUOrder(),
            m.uShapedOrdering,
            Layers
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
        m.contextBusy ? 'Finding…' : 'Auto-select',
        M.AutoCastContext(),
        Search,
        'ghost',
        m.contextBusy || m.contextPending
      ).attr('title', 'Find relevant files from your instructions')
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

// Context references change when files are read, removed or regenerated.
// Avoid rescanning every source line on each keystroke and stream update.
const adviceFor = new WeakMap<
  AppModel['context'],
  ReturnType<typeof recommendEditFormat>
>();
function formatAdvice(files: AppModel['context']) {
  if (!adviceFor.has(files))
    adviceFor.set(files, recommendEditFormat([...files]));
  return adviceFor.get(files);
}
export function WorkspaceInspector(h: H, m: AppModel) {
  const armed = harnessArmed(m),
    busy = !isIdle(m),
    sample = isDemoPath(m.rootPath),
    compare = m.taskMode === 'compare',
    run = taskAction(m),
    canRun = !sample && canRunTask(m);
  const singleRun = m.runs.find(r => r.target === 'single'),
    advice = formatAdvice(m.context);

  const clipboard = m.legacyClipboardEnabled && m.taskMode === 'clipboard';
  const channels = m.legacyClipboardEnabled
    ? (['single', 'compare', 'clipboard'] as const)
    : (['single', 'compare'] as const);
  const inputReady = !busy && !m.loading && !m.contextBusy && !m.contextPending;
  const title = h.div
    .class('rw-composer-heading')
    .children(
      icon(
        h,
        m.panel === 'history' ? History : clipboard ? Clipboard : Bot,
        17
      ),
      h.h1(
        m.panel === 'history'
          ? 'Task history'
          : clipboard
            ? 'Legacy prompt'
            : 'Agent task'
      ),
      h.span.class('grow'),
      button(
        h,
        m.panel === 'history' ? 'Back to task' : 'History',
        M.Panel({ panel: m.panel === 'history' ? 'compose' : 'history' }),
        m.panel === 'history' ? Bot : History
      )
    );
  const divider =
    (!m.paneWidth || m.paneWidth >= 700) && splitter(h, 'composer');
  if (m.panel === 'history')
    return h.section.class('rw-composer').children(
      divider,
      title,
      h.div.class('rw-task-scroll').children(
        m.promptHistory.length
          ? button(h, 'Clear history', M.ClearHistory())
          : h.p('Run a task to save your instructions here.'),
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
  const meta = m.metaPrompts.filter(
    p => p.mode === 'universal' || p.mode === m.composerMode
  );
  const instructions = h.textarea
    .id('instructions')
    .class('rw-field')
    .attrs({
      placeholder:
        m.composerMode === 'qa'
          ? 'What would you like to understand?'
          : 'Describe the change and how to check it.',
      spellcheck: 'false',
    })
    .disabled(!!m.preparing)
    .value(m.instructions)
    .on('input', valueField('instructions'))
    .onMount(FocusCurrent({}))
    .on(
      'keydown',
      e =>
        (clipboard ? inputReady : canRun) &&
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
    );
  const disclosure = armed
    ? 'Temporarily writes edits and runs ' +
      m.verifyCmd +
      '. Checks can have lasting effects. Your provider receives code and may charge.'
    : compare
      ? 'Each provider receives this prompt and may charge. ACP writes and terminal access are disabled. Use trusted agents.'
      : 'Your provider receives this prompt and may charge. Use a trusted local agent.';
  const example = sample && m.submittedComparison?.slots[0]?.rawMarkdown;
  return h.section
    .class('rw-composer')
    .attr('data-channel', m.taskMode)
    .attr('aria-label', 'Task composer')
    .children(
      divider,
      title,
      h.div.class('rw-task-scroll thin-scrollbar').children(
        h.div.class('rw-form').children(
          h.div
            .class('rw-segments rw-task-modes')
            .attrs({ role: 'group', 'aria-label': 'Task mode' })
            .children(
              channels.map(mode =>
                button(
                  h,
                  {
                    clipboard: 'Legacy copy',
                    single: 'Agent',
                    compare: 'Compare',
                  }[mode],
                  M.SetTaskMode({
                    mode:
                      mode === 'single' && m.composerMode === 'qa'
                        ? 'ask'
                        : mode,
                  }),
                  !m.legacyClipboardEnabled
                    ? mode === 'compare'
                      ? Columns2
                      : Bot
                    : undefined,
                  'ghost',
                  busy,
                  {
                    pressed:
                      m.taskMode === mode ||
                      (m.taskMode === 'ask' && mode === 'single'),
                  }
                )
              )
            ),
          !clipboard && AgentInputs(h, m),
          !compare &&
            h.div.class('rw-line').children(
              h.strong('Mode'),
              h.div
                .class('rw-segments')
                .attrs({ role: 'group', 'aria-label': 'Prompt mode' })
                .children(
                  (['edit', 'qa'] as const).map(mode =>
                    button(
                      h,
                      mode === 'edit' ? 'Edit' : 'Q&A',
                      clipboard
                        ? M.SetMode({ mode })
                        : M.SetTaskMode({
                            mode: mode === 'edit' ? 'single' : 'ask',
                          }),
                      undefined,
                      'ghost',
                      busy,
                      { pressed: m.composerMode === mode }
                    )
                  )
                )
            ),
          h.div.class('rw-group').children(
            h.div.class('rw-line').children(
              h.label.attr('for', 'instructions').children('Task instructions'),
              popover(h, m, 'spells', 'Templates', BookOpen, () =>
                h.div(
                  ARCANE_SPELLBOOK.map(spell =>
                    row(
                      h,
                      spell.title,
                      M.ApplySpell({ id: spell.id }),
                      BookOpen
                    )
                  )
                )
              )
            ),
            instructions,
            armed
              ? h.div
                  .class('rw-automatic')
                  .children(
                    h.strong('Context will be selected automatically'),
                    h.p(
                      fileCountLabel(m.selectedFilePaths.length) +
                        ' saved for other tasks.'
                    )
                  )
              : context(h, m)
          ),
          !armed &&
            m.composerMode === 'edit' &&
            h.div.class('rw-group').children(
              h.strong('Edit format'),
              h.div
                .class('rw-segments')
                .attrs({ role: 'group', 'aria-label': 'Edit format' })
                .children(
                  (['whole', 'unified', 'diff'] as const).map(format =>
                    button(
                      h,
                      {
                        whole: 'Whole file',
                        unified: 'Unified diff',
                        diff: 'Search/replace',
                      }[format],
                      M.SetFormat({ format }),
                      undefined,
                      'ghost',
                      busy,
                      { pressed: m.editFormat === format }
                    )
                  )
                ),
              advice &&
                advice.recommended !== m.editFormat &&
                button(
                  h,
                  'Suggest ' + titleCase(advice.recommended),
                  M.SetFormat({ format: advice.recommended })
                ).attr('title', advice.reason)
            ),
          !armed &&
            h.div.class('rw-group').children(
              h.div
                .class('rw-line')
                .children(
                  h.strong('Meta prompts'),
                  button(
                    h,
                    'Manage',
                    M.OpenModal({ modal: 'meta' }),
                    SlidersHorizontal
                  )
                ),
              h.div.class('rw-rules').children(
                meta.map(p => {
                  const on = m.enabledMetaPromptIds.includes(p.id);
                  return h.button
                    .key(p.id)
                    .attrs({
                      'aria-pressed': on ? 'true' : 'false',
                      title: p.content,
                    })
                    .on('click', M.ToggleMeta({ id: p.id }))
                    .children(
                      icon(
                        h,
                        p.magicType === 'file-tree' ? FolderTree : WandSparkles,
                        13
                      ),
                      h.span.class('truncate').children(p.name),
                      icon(h, on ? X : Plus, 12)
                    );
                }),
                !meta.length &&
                  button(
                    h,
                    'Add a meta prompt',
                    M.OpenModal({ modal: 'meta' }),
                    Plus,
                    'outline'
                  )
              )
            ),
          !m.review &&
            m.reviewError &&
            h.p
              .class('rw-warning')
              .attr('role', 'alert')
              .children(m.reviewError),
          clipboard
            ? [
                h.div
                  .class('rw-copy')
                  .children(
                    button(
                      h,
                      'Generate & Copy Prompt',
                      M.CopyPrompt(),
                      Clipboard,
                      'brand',
                      !inputReady
                    ).attr('title', modKey('Enter') + ' in Task instructions'),
                    button(
                      h,
                      'Preview',
                      M.PreviewPrompt(),
                      Eye,
                      'outline',
                      !inputReady
                    )
                  ),
                m.composerMode === 'edit' &&
                  !m.review &&
                  h.div.class('rw-group rw-response').children(
                    h.div.class('rw-line').children(
                      h.strong('Paste response'),
                      h.span.class('grow'),
                      example &&
                        !m.legacy &&
                        button(
                          h,
                          'Try example',
                          M.SetField({ field: 'legacy', value: example })
                        ),
                      button(
                        h,
                        'Review',
                        M.StartReviewFromMarkdown({
                          markdown: m.legacy,
                          sourceModel: 'Clipboard',
                        }),
                        FileDiff,
                        'outline',
                        busy || !m.legacy.trim()
                      )
                    ),
                    h.textarea
                      .class('rw-field')
                      .attrs({
                        'aria-label': 'Markdown response',
                        placeholder: 'Paste the full Markdown reply here…',
                        spellcheck: 'false',
                      })
                      .value(m.legacy)
                      .on('input', valueField('legacy'))
                  ),
              ]
            : !sample && m.taskMode === 'single' && verifyRow(h, m, busy)
        )
      ),
      m.review
        ? button(
            h,
            'Resume review',
            M.SetView({ view: 'review' }),
            FileDiff,
            'brand'
          )
        : singleRun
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
          : !clipboard && sample
            ? h.div
                .class('rw-task-footer rw-sample-actions')
                .children(
                  h.p(
                    m.submittedComparison
                      ? 'Prepared patches · Run live agents on desktop.'
                      : 'The sample review is complete.'
                  ),
                  h.div
                    .class('rw-actions')
                    .children(
                      m.submittedComparison
                        ? button(
                            h,
                            'Open Patch Arena',
                            M.SetView({ view: 'arena' }),
                            ArrowRight,
                            'brand'
                          )
                        : button(
                            h,
                            'Reset sample',
                            M.LoadDemoWorkspace(),
                            undefined,
                            'brand'
                          ),
                      m.submittedComparison &&
                        button(
                          h,
                          'Details',
                          M.SetDrawer({ drawer: 'run' }),
                          Eye,
                          'outline'
                        )
                    )
                )
            : !clipboard && (m.preparingComparison || m.runs.length)
              ? button(
                  h,
                  'Open Patch Arena',
                  M.SetView({ view: 'arena' }),
                  Columns2,
                  'brand'
                )
              : !clipboard &&
                h.div
                  .class('rw-task-footer')
                  .children(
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
                          Play,
                          'brand',
                          !canRun
                        ).attr(
                          'title',
                          modKey('Enter') + ' in Task instructions'
                        ),
                        !armed &&
                          button(
                            h,
                            'Preview',
                            M.PreviewPrompt(),
                            Eye,
                            'outline',
                            !inputReady
                          ),
                        (m.single.rawMarkdown || m.single.streamStatus) &&
                          button(
                            h,
                            'Last response',
                            M.OpenModal({ modal: 'answer' }),
                            Clock3
                          )
                      )
                  )
    );
}
