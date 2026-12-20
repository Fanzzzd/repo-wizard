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
  Plug,
  Settings2,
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
  runReadiness,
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
              : (count
                  ? fileCountLabel(count) + ' + task text'
                  : 'No files selected') +
                  ' · ~' +
                  fmt(tokens) +
                  ' of ' +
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
              CONTEXT_BUDGET_PRESETS.map(limit => ({
                id: String(limit),
                name: fmt(limit),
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
            formats.map(format =>
              button(
                h,
                formatNames[format],
                M.SetFormat({ format }),
                undefined,
                'ghost',
                busy,
                { pressed: m.editFormat === format }
              )
            )
          ),
        h.p.class('rw-hint').children(formatAbout[m.editFormat]),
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
            h.strong('Rules & context extras'),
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
              'Add a rule or context extra',
              M.OpenModal({ modal: 'meta' }),
              Plus,
              'outline'
            )
        )
      )
  );
}
/** What pressing the run button produces, in one line. */
function taskOutcome(m: AppModel) {
  if (m.taskMode === 'compare')
    return m.contestants.length + ' patches to compare. You pick per file.';
  if (m.taskMode === 'ask') return 'Answers from selected files. No edits.';
  if (harnessArmed(m))
    return maxTurnsOf(m) > 1
      ? 'Patch, run the check, repair once.'
      : 'Patch, then run the check once.';
  return 'One patch for you to review and apply.';
}
const extraKinds = [
  {
    kind: 'tree',
    type: 'file-tree',
    label: 'File tree',
    about: 'the repository file tree',
  },
  {
    kind: 'git',
    type: 'git-diff',
    label: 'Git diff',
    about: 'your uncommitted Git changes',
  },
  {
    kind: 'terminal',
    type: 'terminal-command',
    label: 'Terminal',
    about: 'the last terminal output',
  },
] as const;
const formats = ['whole', 'unified', 'diff'] as const;
const formatNames = {
  whole: 'Whole file',
  unified: 'Unified diff',
  diff: 'Search/replace',
} as const;
const formatAbout = {
  whole:
    'The agent returns each changed file in full. Easiest to apply, largest replies.',
  unified:
    'The agent returns unified diff hunks. Smaller replies. Each hunk must match the file.',
  diff: 'The agent returns search and replace blocks. Smaller replies. Each search must match the file.',
} as const;
/** Prompt attachments as labeled on/off chips. */
function attachRow(
  h: H,
  m: AppModel,
  sample: boolean,
  trailing: ReturnType<typeof popover>
) {
  const inMode = (p: AppModel['metaPrompts'][number]) =>
    p.mode === 'universal' || p.mode === m.composerMode;
  const enabled = (p: AppModel['metaPrompts'][number]) =>
    m.enabledMetaPromptIds.includes(p.id);
  const rules = m.metaPrompts.filter(
    p => p.promptType !== 'magic' && inMode(p) && enabled(p)
  ).length;
  return h.div
    .class('rw-spec-tools rw-attach')
    .attrs({ role: 'group', 'aria-label': 'Attach to prompt' })
    .children(
      h.span.class('rw-attach-label').children('Attach'),
      extraKinds.map(extra => {
        const on = m.metaPrompts.some(
          p => p.magicType === extra.type && enabled(p)
        );
        const desktopOnly = sample && extra.kind !== 'tree';
        return h.button
          .key(extra.kind)
          .class('rw-chip')
          .attrs({
            'aria-pressed': on ? 'true' : 'false',
            title: desktopOnly
              ? extra.label + ' needs a repository opened in the desktop app.'
              : (on ? 'Attached: ' : 'Attach ') + extra.about + '.',
          })
          .disabled(desktopOnly)
          .on('click', M.ToggleExtra({ kind: extra.kind }))
          .children(extra.label);
      }),
      h.button
        .class('rw-chip')
        .attrs({
          'aria-pressed': rules ? 'true' : 'false',
          'aria-label': rules ? 'Rules, ' + rules + ' on' : 'Rules, none on',
          title: 'Reusable instructions added to every prompt. Open to edit.',
        })
        .on('click', M.OpenModal({ modal: 'meta' }))
        .children(
          'Rules',
          !!rules && h.span.class('rw-count').children(String(rules))
        ),
      h.span.class('grow'),
      trailing
    );
}
/** How the agent returns its edits. Labeled, since the value alone says little. */
const formatPicker = (h: H, m: AppModel, busy: boolean) =>
  h.div
    .class('rw-format')
    .attr('title', 'Edit format: how the agent returns its changes.')
    .children(
      h.span.attr('aria-hidden', 'true').children('Format'),
      picker(
        h,
        'Edit format',
        m.editFormat,
        formats.map(id => ({ id, name: formatNames[id] })),
        value =>
          M.SetFormat({
            format: formats.find(id => id === value) ?? 'whole',
          }),
        busy
      )
    );
function TaskSpec(h: H, m: AppModel) {
  const armed = harnessArmed(m),
    busy = !isIdle(m),
    sample = isDemoPath(m.rootPath),
    compare = m.taskMode === 'compare',
    run = taskAction(m),
    canRun = !sample && canRunTask(m),
    ready = runReadiness(m);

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
    : "Connecting starts the agent's local process. Providers receive code and may charge. ACP writes are off.";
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
        ).attr(
          'title',
          {
            clipboard: 'Copy the prompt and paste a reply by hand.',
            single:
              'One agent writes one patch. With a verify command it runs the check and repairs once.',
            compare:
              '2 to 4 agents answer the same task. You pick per file in Patch Arena.',
          }[mode]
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
            ).attr(
              'title',
              mode === 'edit'
                ? 'The agent returns a patch.'
                : 'The agent answers. No file changes.'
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
      'New round',
      M.StartNewRound(),
      Plus,
      'ghost',
      busy || !!m.review
    ).attrs({
      'aria-label': 'Start new round',
      title:
        'Start round ' +
        ((round?.number ?? 1) + 1) +
        ' in this thread. Earlier rounds stay in History.',
    }),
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
  // While agents are not connected the primary button connects them. A run
  // button that sits disabled with no stated reason is a dead end.
  const connect =
    ready.kind === 'none'
      ? button(
          h,
          ready.label,
          M.OpenModal({ modal: 'acp' }),
          Settings2,
          'brand'
        )
      : ready.kind === 'connect' ||
          ready.kind === 'failed' ||
          ready.kind === 'connecting' ||
          ready.kind === 'detecting'
        ? button(
            h,
            ready.label,
            M.ConnectAgents(),
            Plug,
            'brand',
            ready.kind === 'connecting' || ready.kind === 'detecting',
            { busy: ready.kind === 'connecting' || ready.kind === 'detecting' }
          )
        : null;
  const hint = (text: string, state: string) =>
    h.p
      .class('rw-run-hint truncate')
      .attrs({ 'data-state': state, title: text, role: 'status' })
      .children(text);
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
          ? [
              arenaButton,
              compare &&
                hint(
                  m.submittedComparison.slots.length +
                    ' prepared patches. You pick per file.',
                  'ready'
                ),
            ]
          : null
        : [
            h.div
              .class('rw-dispatch')
              .children(
                inspect && !connect && arenaButton,
                connect ??
                  (inspect
                    ? iconButton(h, run.label, run.message, Play).disabled(
                        !canRun
                      )
                    : button(
                        h,
                        run.label,
                        run.message,
                        Play,
                        'brand',
                        !canRun
                      ).attr(
                        'title',
                        modKey('Enter') + ' in Task instructions'
                      )),
                !armed &&
                  iconButton(
                    h,
                    'Preview prompt',
                    M.PreviewPrompt(),
                    Eye
                  ).disabled(!inputReady),
                (m.single.rawMarkdown || m.single.streamStatus) &&
                  iconButton(
                    h,
                    'Last response',
                    M.OpenModal({ modal: 'answer' }),
                    Clock3
                  )
              ),
            inspect && !connect
              ? hint(
                  m.submittedComparison!.slots.length +
                    ' patches ready. You pick per file.',
                  'ready'
                )
              : hint(
                  ready.hint ||
                    (m.loading ? 'Loading the repository…' : taskOutcome(m)),
                  ready.kind
                ),
          ];
  const spec = h.div.class('rw-spec-body').children(
    h.div
      .class('rw-spec-text')
      .children(
        h.div
          .class('rw-line rw-spec-label')
          .children(
            h.label.attr('for', 'instructions').children('Task instructions'),
            h.span.class('grow'),
            armed
              ? templates
              : m.composerMode === 'edit' && formatPicker(h, m, busy),
            qa
          ),
        instructions,
        armed
          ? h.div
              .class('rw-automatic')
              .children(
                h.strong('Context is picked automatically'),
                h.p(
                  'Your ' +
                    fileCountLabel(m.selectedFilePaths.length) +
                    ' stay selected for other tasks.'
                )
              )
          : attachRow(h, m, sample, templates)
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
            ...(Array.isArray(dispatch) ? dispatch : [dispatch]),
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
