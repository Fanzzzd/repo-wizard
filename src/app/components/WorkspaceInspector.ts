import {
  BookOpen,
  Bot,
  ChevronDown,
  ChevronUp,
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
  iconButton,
  picker,
  popover,
  row,
  toggleButton,
  valueField,
  modKey,
} from './controls';
import { titleCase } from './CommandPalette';
import { fileCountLabel, FocusCurrent } from './ChangeNavigator';

import { branchBadge } from './ThreadSidebar';
import { activeThread, activeRound } from '../state/threads';
import { FileViewer } from './Sidebar';
import { AgentOutput } from './AgentOutput';
import { progress } from './PatchArenaView';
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

export function ContextOptions(h: H, m: AppModel) {
  const advice = formatAdvice(m.context),
    armed = harnessArmed(m),
    busy = !isIdle(m);
  const meta = m.metaPrompts.filter(
    p => p.mode === 'universal' || p.mode === m.composerMode
  );

  return h.div.class('rw-stack rw-form').children(
    context(h, m),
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
      )
  );
}
export function TaskSpec(h: H, m: AppModel) {
  const armed = harnessArmed(m),
    busy = !isIdle(m),
    sample = isDemoPath(m.rootPath),
    compare = m.taskMode === 'compare',
    run = taskAction(m),
    canRun = !sample && canRunTask(m);

  const clipboard = m.legacyClipboardEnabled && m.taskMode === 'clipboard';
  const channels = m.legacyClipboardEnabled
    ? (['single', 'compare', 'clipboard'] as const)
    : (['single', 'compare'] as const);
  const inputReady = !busy && !m.loading && !m.contextBusy && !m.contextPending;

  const thread = activeThread(m),
    round = thread && activeRound(thread);
  const history = m.panel === 'history';
  const instructions = h.textarea
    .key((thread?.id ?? '') + (round?.id ?? ''))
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
    ? 'Temporarily edits files and runs ' +
      m.verifyCmd +
      '. Checks may have lasting effects. Providers receive code and may charge.'
    : 'Choosing an agent starts its local process. Providers receive code and may charge. ACP writes are off.';
  const example = sample && m.submittedComparison?.slots[0]?.rawMarkdown;

  const modes = h.div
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
            mode: mode === 'single' && m.composerMode === 'qa' ? 'ask' : mode,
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
    );
  const qa =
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
    );
  const templates = popover(h, m, 'spells', 'Templates', BookOpen, () =>
    h.div(
      ARCANE_SPELLBOOK.map(spell =>
        row(h, spell.title, M.ApplySpell({ id: spell.id }), BookOpen)
      )
    )
  );
  const heading = h.div.class('rw-spec-heading').children(
    h.h1
      .class('truncate')
      .attr('title', thread?.title ?? 'Task')
      .children(thread?.title ?? 'Agent task'),
    thread && branchBadge(h, thread.branch),
    h.span.class('rw-round').children('Round ' + (round?.number ?? 1)),
    button(
      h,
      'Round',
      M.StartNewRound(),
      Plus,
      'ghost',
      busy || !!m.review
    ).attrs({ 'aria-label': 'Start new round', title: 'Start new round' }),
    h.span.class('grow'),
    !history && !m.specCollapsed && modes,
    iconButton(
      h,
      history ? 'Back to task' : 'History',
      M.Panel({ panel: history ? 'compose' : 'history' }),
      history ? Bot : History
    ),
    iconButton(
      h,
      m.specCollapsed ? 'Expand task' : 'Collapse task',
      M.ToggleSpec(),
      m.specCollapsed ? ChevronDown : ChevronUp
    )
  );
  const arenaButton = button(
    h,
    'Open Patch Arena',
    M.SetView({ view: 'arena' }),
    ArrowRight,
    'brand'
  );
  const inspect = compare && !!m.submittedComparison;
  const dispatch = m.review
    ? button(
        h,
        'Resume review',
        M.SetView({ view: 'review' }),
        FileDiff,
        'brand'
      )
    : busy
      ? h.small('Preparing results…')
      : sample
        ? m.submittedComparison
          ? arenaButton
          : h.small('Run live agents on desktop.')
        : h.div
            .class('rw-dispatch')
            .children(
              inspect && arenaButton,
              inspect
                ? iconButton(h, run.label, run.message, Play).disabled(!canRun)
                : button(
                    h,
                    run.label,
                    run.message,
                    Play,
                    'brand',
                    !canRun
                  ).attr('title', modKey('Enter') + ' in Task instructions'),
              !armed &&
                iconButton(h, 'Preview', M.PreviewPrompt(), Eye).disabled(
                  !inputReady
                ),
              (m.single.rawMarkdown || m.single.streamStatus) &&
                iconButton(
                  h,
                  'Last response',
                  M.OpenModal({ modal: 'answer' }),
                  Clock3
                )
            );
  const spec = h.div.class('rw-spec-body').children(
    h.div
      .class('rw-spec-text')
      .children(
        h.div
          .class('rw-line')
          .children(
            h.label.attr('for', 'instructions').children('Task instructions'),
            qa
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
          : h.div
              .class('rw-spec-tools')
              .children(
                templates,
                button(
                  h,
                  'Meta prompts',
                  M.OpenModal({ modal: 'meta' }),
                  WandSparkles
                ),
                iconButton(
                  h,
                  'Context & prompt options',
                  M.OpenModal({ modal: 'context' }),
                  SlidersHorizontal
                )
              )
      ),
    h.div.class('rw-dispatch-box').children(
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
        : [
            AgentInputs(h, m),
            !sample && m.taskMode === 'single' && verifyRow(h, m, busy),
            dispatch,
          ]
    )
  );
  return h.section
    .class('rw-spec')
    .attrs({
      'aria-label': 'Task spec',
      'data-channel': m.taskMode,
      'data-collapsed': String(m.specCollapsed),
    })
    .children(
      heading,
      !m.specCollapsed &&
        (history
          ? h.div.class('rw-rounds').children(
              thread?.rounds
                .slice()
                .reverse()
                .map(r =>
                  h.article
                    .class('rw-history')
                    .children(
                      h.strong(
                        'Round ' + r.number + ' · ' + titleCase(r.status)
                      ),
                      h.p(r.instructions || 'No instructions yet'),
                      r.touchedFiles.length > 0 &&
                        h.small(
                          r.summary +
                            ' · +' +
                            r.addedLines +
                            ' −' +
                            r.removedLines +
                            ' · ' +
                            r.touchedFiles.join(', ')
                        )
                    )
                ),
              !!m.promptHistory.length &&
                button(h, 'Clear history', M.ClearHistory()),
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
          : [
              spec,
              !clipboard &&
                !sample &&
                h.p
                  .class('rw-disclosure')
                  .attr('data-harness-note', armed ? 'true' : undefined)
                  .children(disclosure),
              !m.review &&
                m.reviewError &&
                h.p
                  .class('rw-warning')
                  .attr('role', 'alert')
                  .children(m.reviewError),
            ])
    );
}

export function WorkbenchCenter(h: H, m: AppModel) {
  const single = m.runs.find(r => r.target === 'single');
  const running =
    m.runs.length > 0 || m.submittedComparison?.slots.some(s => s.isAnalyzing);
  return h.div
    .class('rw-workbench')
    .children(
      TaskSpec(h, m),
      running
        ? h.div
            .class('rw-executions')
            .children(
              single
                ? h.article
                    .class('rw-execution')
                    .children(
                      h.div
                        .class('rw-live-pill rw-line')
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
                            M.CancelAcpRun({ id: single.id }),
                            CircleStop,
                            'outline'
                          )
                        ),
                      AgentOutput(h, m, true)
                    )
                : m.submittedComparison?.slots.map(c => progress(h, m, c))
            )
        : FileViewer(h, m)
    );
}
