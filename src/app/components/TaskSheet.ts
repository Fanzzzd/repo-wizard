import { writeTarget } from '../state/steps';
import { Effect } from 'effect';
import { Mount } from 'effect/ui';
import {
  Check,
  CircleAlert,
  CircleCheck,
  CircleX,
  Clipboard,
  Eye,
  FileDiff,
  Folder,
  FolderInput,
  Undo2,
  Redo2,
  Ellipsis,
  MessageCircleQuestion,
  Pencil,
  ShieldAlert,
  Trash2,
  History,
  Lock,
  Settings2,
  ChevronDown,
} from 'lucide';
import type { IconNode } from 'lucide';
import type { View } from 'effect/ui';
import { isDemoPath, SAMPLE_NAME } from '#lib/demo_sentinel';
import type { TrialReceipt, TaskStep, TrialFile } from '../../types';
import {
  Confirmation,
  M,
  type H,
  type AppModel,
  type AppMessage,
} from '../types';
import {
  agentConfig,
  allAgents,
  closedLoop,
  getProbe,
  isIdle,
  runReadiness,
  maxTimeoutSecs,
  taskTimeouts,
} from '../state/domain';
import { autoVerifyOn, maxTurnsOf, promptsOn } from '../state/turns';
import {
  holdingThread,
  holderMessage,
  planLine,
  sheetState,
  sheetTone,
} from '../state/sheet';

import {
  outcomeNote,
  checkLine,
  checkSentence,
  checkVerdict,
  classLabels,
  inert,
  inertLine,
  isApplied,
  canAccept,
  fileKind,
  fileStat,
  totalStat,
  verdictSentence,
} from '../state/trial';
import {
  chain,
  pendingReplay,
  repeatStep,
  requestedInstructions,
  locate,
  shownStep,
  writeBlock,
  draftBlock,
} from '../state/steps';
import { button, icon, modKey, picker, popover, row } from './controls';
import { FocusCurrent } from './ChangeNavigator';
import { publishDockTop } from './toastFloor';
type Kid = View.Input<AppMessage>;
const plural = (n: number, word: string) =>
  n + ' ' + word + (n === 1 ? '' : 's');
const clock = (seconds: number) =>
  seconds < 60
    ? seconds + 's'
    : Math.floor(seconds / 60) +
      'm ' +
      String(seconds % 60).padStart(2, '0') +
      's';
const baseName = (path: string) =>
  path
    .replace(/[\\/]+$/, '')
    .split(/[\\/]/)
    .pop() ?? path;

/** The engine's notice, for the moment before the engine has answered. */
export const TRUST_NOTICE =
  'A trial copy is not a sandbox. Agent, setup and check commands run with your OS permissions. They can affect things outside this folder. Undo cannot reverse those effects.';

/** The one filled button of a state. Tests count these. */
const primary = (
  h: H,
  label: string,
  message: AppMessage,
  node?: IconNode,
  disabled = false
) =>
  button(h, label, message, node, 'brand', disabled).attr(
    'data-primary',
    'true'
  );
const link = (h: H, label: string, message: AppMessage, disabled = false) =>
  h.button
    .class('rw-link')
    .attr('type', 'button')
    .disabled(disabled)
    .on('click', message)
    .children(label);

const field = (h: H, label: string, ...children: Kid[]) =>
  h.div
    .class('rw-set-row')
    .children(h.span.class('rw-set-label').children(label), ...children);
const toggle = (
  h: H,
  label: string,
  message: AppMessage,
  on: boolean,
  disabled: boolean,
  reason = ''
) =>
  h.button
    .class('rw-option rw-set-switch')
    .attrs({
      type: 'button',
      role: 'switch',
      'aria-checked': on ? 'true' : 'false',
      title: (disabled && reason) || undefined,
    })
    .disabled(disabled)
    .on('click', message)
    .children(
      h.span.class('grow').children(label),
      h.span.class('rw-switch').children(h.span())
    );

/** The check and setup a run would pin, as the engine will see them. */
function pinnedPlan(m: AppModel) {
  if (!autoVerifyOn(m)) return { check: '', kind: '', setup: '' };
  const typed = (m.verifyCmd ?? '').trim();
  const check = inertLine(typed || (m.detected?.command ?? ''));
  return {
    check,
    // A typed command passes or fails by its exit code alone.
    kind: !check
      ? ''
      : typed
        ? classLabels.exit_code_only
        : classLabels[m.detected?.class ?? 'none'],
    setup: check ? inertLine((m.setupCommand ?? '').trim()) : '',
  };
}

const timeoutLine = (agent: number, check: number) =>
  'Agent ' + agent + ' s · Setup and check ' + check + ' s each';

function changeBody(h: H, m: AppModel) {
  const sample = isDemoPath(m.rootPath),
    locked = sample || !isIdle(m),
    agents = allAgents(m).filter(a => a.available),
    agent = m.selectedAgentId,
    probe = getProbe(m, agent),
    models = probe?.models ?? [],
    retry = maxTurnsOf(m) > 1,
    found = inertLine(m.detected?.command ?? ''),
    // A control that is off says why.
    lock = sample
      ? 'Sample: these are the recorded settings. Open a folder to change them.'
      : !isIdle(m)
        ? 'Settings are fixed while this task is working.'
        : '',
    needsCheck = lock || 'Turn on Run the check first.';
  const command = (
    label: string,
    value: string,
    placeholder: string,
    change: (value: string) => AppMessage,
    disabled: boolean,
    reason = lock
  ) =>
    h.input
      .class('rw-field')
      .attrs({
        'aria-label': label,
        placeholder,
        autocomplete: 'off',
        spellcheck: 'false',
        title: (disabled && reason) || undefined,
      })
      .disabled(disabled)
      .value(value)
      .on('input', e => change(e.value));
  const timeout = (
    name: 'agentTimeoutSecs' | 'checkTimeoutSecs',
    label: string
  ) =>
    field(
      h,
      label,
      h.input
        .key(name)
        .class('rw-field')
        .attrs({
          type: 'number',
          min: '1',
          max: String(maxTimeoutSecs),
          step: '1',
          'aria-label': label,
          'aria-invalid': m.timeoutDraft?.field === name ? 'true' : undefined,
          title: locked ? lock : 'Whole seconds, 1 to 86,400',
        })
        .disabled(locked)
        .value(
          m.timeoutDraft?.field === name
            ? m.timeoutDraft.value
            : String(taskTimeouts(m)[name])
        )
        .on('input', e =>
          M.SetTimeoutSecs({ field: name, value: e.value, editing: true })
        )
        .on('change', e => M.SetTimeoutSecs({ field: name, value: e.value }))
    );
  return h.div.class('rw-set').children(
    field(
      h,
      'Agent',
      picker(
        h,
        'Agent',
        sample ? '' : agent,
        sample
          ? [{ id: '', name: 'Sample agent (recorded)' }]
          : [...(!agent ? [{ id: '', name: 'Choose agent' }] : []), ...agents],
        value => M.SelectAgent({ id: value }),
        locked || !agents.length,
        lock || 'No agent is set up yet. Use Set up.'
      ),
      !sample &&
        button(h, 'Set up', M.OpenModal({ modal: 'acp' }), Settings2).attrs({
          'aria-label': 'Set up agents',
          title: 'Add, connect or remove local agents',
        })
    ),
    !sample &&
      !!models.length &&
      field(
        h,
        'Model',
        picker(
          h,
          'Model',
          m.selectedModelId,
          [
            ...(!m.selectedModelId ? [{ id: '', name: 'Agent default' }] : []),
            ...models,
          ],
          value => M.SelectModel({ id: value }),
          locked,
          lock
        )
      ),
    field(
      h,
      'Check command',
      command(
        'Check command',
        m.verifyCmd ?? '',
        found || 'For example: npm test',
        value => M.SetVerifyCmd({ value }),
        locked
      ),
      !sample &&
        link(h, 'Reset', M.ResetVerifyCmd(), locked).attr(
          'title',
          lock || 'Use the command found for this folder'
        )
    ),
    h.p
      .class('rw-set-note')
      .children(
        found
          ? 'Found for this folder: ' +
              found +
              ' (' +
              classLabels[m.detected?.class ?? 'none'] +
              '). A command you type passes or fails by its exit code only.'
          : 'No check was found for this folder. A command you type passes or fails by its exit code only.'
      ),
    field(
      h,
      'Setup command (optional)',
      command(
        'Setup command',
        m.setupCommand ?? '',
        'For example: npm ci',
        value => M.SetField({ field: 'setupCommand', value }),
        locked || !autoVerifyOn(m),
        needsCheck
      )
    ),
    h.p
      .class('rw-set-note')
      .children(
        'Setup runs before the check, in the fresh copy. It needs a check. After Accept you run it yourself in your folder.'
      ),
    h.div
      .class('rw-timeouts')
      .children(
        timeout('agentTimeoutSecs', 'Agent timeout (s)'),
        timeout('checkTimeoutSecs', 'Check timeout (s)')
      ),
    toggle(
      h,
      'Run the check',
      M.ToggleAutoVerify(),
      autoVerifyOn(m),
      locked,
      lock
    ),
    toggle(
      h,
      'Try again once if the check fails',
      M.SetMaxTurns({ value: retry ? 1 : 2 }),
      retry,
      locked || !autoVerifyOn(m),
      needsCheck
    ),
    toggle(
      h,
      'Ask me before the agent uses a tool',
      M.TogglePermissionPrompts(),
      promptsOn(m),
      locked,
      lock
    ),
    h.p
      .class('rw-set-note')
      .children(
        'A request that names a path outside the trial copy is always denied.'
      ),
    !!lock && h.p.class('rw-reason').children(lock)
  );
}
const changeMenu = (h: H, m: AppModel, text = 'Change…') =>
  popover(
    h,
    m,
    'change',
    'Change agent, model, check and setup',
    Settings2,
    () => changeBody(h, m),
    { text, align: 'start' }
  );

function goalField(h: H, m: AppModel, onRun: AppMessage | undefined) {
  return h.textarea
    .key(m.activeThreadId ?? 'prompt')
    .id('instructions')
    .class('rw-field rw-goal')
    .attrs({
      'aria-label': 'Goal',
      placeholder:
        m.composerMode === 'qa'
          ? 'What would you like to understand?'
          : m.viewing
            ? 'Viewing step ' + shownStep(m)?.ordinal + '.'
            : m.runs.length
              ? 'Add an instruction…'
              : m.review
                ? 'What should change next?'
                : 'What should change?',
      spellcheck: 'false',
      rows: '3',
    })
    .attr('readonly', m.viewing ? '' : undefined)
    .attr('aria-describedby', 'prompt-status')
    .value(inert(m.instructions))
    .on('input', e => M.SetField({ field: 'instructions', value: e.value }))
    .onMount(
      FocusCurrent({
        writeId: m.task?.folder_line.write_id ?? '',
        trusting: !!m.trustPrompt && !!m.pendingProbe,
      })
    )
    .on(
      'keydown',
      e =>
        onRun &&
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
          ? onRun
          : undefined,
      { preventDefault: true }
    );
}

/** Legacy prompt copy. Off unless enabled in Settings. */
function legacy(h: H, m: AppModel) {
  const ready =
    isIdle(m) && !m.loading && !m.contextBusy && !m.contextPending && !m.review;
  return [
    h.p
      .class('rw-plan')
      .children(
        'Legacy copy: the prompt goes to the clipboard for a chat window. Nothing runs and nothing is checked. ',
        link(h, 'Use an agent instead', M.SetTaskMode({ mode: 'single' }))
      ),
    h.div
      .class('rw-segments rw-legacy-mode')
      .attrs({ role: 'group', 'aria-label': 'Prompt mode' })
      .children(
        (['edit', 'qa'] as const).map(mode =>
          button(
            h,
            mode === 'edit' ? 'Edit' : 'Question',
            M.SetMode({ mode }),
            undefined,
            'ghost',
            !isIdle(m),
            { pressed: m.composerMode === mode }
          )
        )
      ),
    h.div
      .class('rw-task-actions')
      .children(
        primary(h, 'Generate & Copy Prompt', M.CopyPrompt(), Clipboard, !ready),
        button(h, 'Preview', M.PreviewPrompt(), Eye, 'outline', !ready)
      ),
    h.p
      .class('rw-disclosure')
      .children(
        plural(m.selectedFilePaths.length, 'file') + ' selected. ',
        link(h, 'Choose files', M.OpenModal({ modal: 'context' }))
      ),
  ];
}

/** Check, setup and tries, fixed before the agent starts and shown before Run. */
function pinnedFacts(h: H, m: AppModel) {
  const plan = pinnedPlan(m);
  const { agentTimeoutSecs, checkTimeoutSecs } = taskTimeouts(m);

  const fact = (label: string, ...values: Kid[]) =>
    h.div.children(h.dt(label), h.dd.children(...values));
  return h.dl
    .class('rw-facts rw-pinned')
    .attr('aria-label', 'What this run will do')
    .children(
      fact(
        'Check',
        plan.check
          ? [
              h.span.class('rw-mono').children(plan.check),
              h.span(plan.kind + ', in a second fresh copy'),
            ]
          : h.span(autoVerifyOn(m) ? 'none found' : 'off')
      ),
      !!plan.setup &&
        fact(
          'Setup',
          h.span.class('rw-mono').children(plan.setup),
          h.span('before the check')
        ),

      fact('Timeouts', h.span(timeoutLine(agentTimeoutSecs, checkTimeoutSecs))),
      fact(
        'Tries',
        h.span(
          plan.check
            ? 'up to ' + maxTurnsOf(m)
            : '1, because nothing checks the first'
        )
      )
    );
}

/** Asked once per folder, before its first agent run. */
function trust(h: H, m: AppModel) {
  const plan = pinnedPlan(m),
    probe = m.pendingProbe && agentConfig(m, m.pendingProbe),
    commands = probe ? [] : [plan.setup, plan.check].filter(Boolean);
  return [
    h.article
      .class('rw-card rw-trust')
      .attrs({ 'data-tone': 'warning', 'aria-labelledby': 'trust-title' })
      .children(
        h.div.class('rw-card-title').children(
          h.span
            .class('rw-card-icon')
            .attr('aria-hidden', 'true')
            .children(icon(h, ShieldAlert, 16)),
          h.h2.id('trust-title').children('Run an agent in this folder?')
        ),
        h.p
          .id('trust-notice')
          .class('rw-card-text')
          .children(inert(m.trustNotice || TRUST_NOTICE)),
        h.dl.class('rw-facts').children(
          h.div.children(
            h.dt('Folder'),
            h.dd.children(h.span.class('rw-mono').children(m.rootPath))
          ),
          h.div.children(
            h.dt('Runs'),
            h.dd.children(
              h.span(
                probe
                  ? inertLine(probe.name) +
                      ' in an empty private folder to list models'
                  : 'your agent'
              ),
              commands.map(command =>
                h.span.key(command).class('rw-mono').children(command)
              )
            )
          )
        ),
        h.p
          .class('rw-note')
          .children(
            'You are asked once per folder. Nothing has started and your folder is unchanged.'
          )
      ),
  ];
}

function running(h: H, m: AppModel) {
  const run = m.runs[0],
    progress = m.harness,
    asked = progress?.permissions[0],
    waiting = (progress?.permissions.length ?? 0) - 1,
    stage = inertLine(m.single.streamStatus) || 'Starting.';
  return [
    h.div
      .class('rw-activity')
      .attrs({ role: 'status' })
      .children(
        h.div
          .class('rw-activity-head')
          .children(
            h.span.class('rw-pulse').attr('aria-hidden', 'true'),
            h.strong(m.activeStep?.checking ? 'Rechecking' : 'Working'),
            h.span.class('rw-working').attr('role', 'status').children(stage),
            h.span.class('rw-clock').children(clock(m.single.elapsed))
          ),
        h.p.class('rw-activity-ask').children(inert(run?.prompt ?? '')),
        ...(m.activeStep?.amendments ?? []).map(text =>
          h.p
            .class('rw-amendment')
            .children('Added instruction: ' + inert(text))
        ),
        m.review && h.small('Showing the previous result while this runs.')
      ),
    !!asked &&
      h.section
        .key(asked.requestId)
        .class('rw-card rw-permission')
        .attrs({
          'data-tone': 'warning',
          'aria-labelledby': 'permission-title',
        })
        .children(
          h.div.class('rw-card-title').children(
            h.span
              .class('rw-card-icon')
              .attr('aria-hidden', 'true')
              .children(icon(h, ShieldAlert, 16)),
            h.h2.id('permission-title').children('The agent asks to use a tool')
          ),
          h.p
            .id('permission-what')
            .class('rw-card-text rw-mono')
            .children(inertLine(asked.title) || 'unnamed tool'),
          h.p
            .class('rw-note')
            .children(
              'It names no path outside the trial copy. The tool still runs with your OS permissions.' +
                (waiting > 0
                  ? ' ' + plural(waiting, 'more request') + ' waiting.'
                  : '')
            ),
          h.div
            .class('rw-card-actions')
            .children(
              button(
                h,
                'Allow once',
                M.AnswerPermission({ allow: true }),
                undefined,
                'outline'
              ).attr('aria-describedby', 'permission-what'),
              button(
                h,
                'Deny',
                M.AnswerPermission({ allow: false }),
                undefined,
                'outline'
              ).attr('aria-describedby', 'permission-what')
            )
        ),
  ];
}
const pathList = (h: H, label: string, paths: readonly string[]) =>
  !!paths.length &&
  h.div
    .class('rw-paths')
    .children(
      h.p(label),
      h.ul.children(paths.map(path => h.li.key(path).children(inertLine(path))))
    );

const short = (hash: string | null) => (hash ? hash.slice(0, 12) : 'none');
/** What the engine recorded, for anyone who wants to compare two runs. */
function receiptDetails(h: H, r: TrialReceipt) {
  const fact = (label: string, value: string) =>
    h.div.children(
      h.dt(label),
      h.dd.children(h.span.class('rw-mono').children(inertLine(value)))
    );
  return h.details.class('rw-more rw-receipt').children(
    h.summary('Receipt'),
    h.dl
      .class('rw-facts')
      .children(
        fact('Run', r.run_id),
        fact('Diff', 'sha256 ' + r.diff_sha256),
        fact('Base', r.base_fingerprint),
        !!r.base_commit && fact('Commit', r.base_commit),
        fact('Env', r.env),
        fact('Check', r.check_command ?? 'none'),
        fact('Source', r.check_source),
        fact('Class', classLabels[r.evidence_class]),
        fact('Agent', r.agent_id),
        !!r.agent_timeout_secs &&
          !!r.check_timeout_secs &&
          fact(
            'Timeouts',
            timeoutLine(r.agent_timeout_secs, r.check_timeout_secs)
          ),
        fact('Version', r.rw_version)
      ),
    !!r.operations.length &&
      h.ul
        .class('rw-card-files')
        .attr('aria-label', 'File hashes')
        .children(
          r.operations.map(op =>
            h.li
              .key(op.path)
              .children(
                inertLine(op.path) +
                  '  ' +
                  op.kind +
                  '  ' +
                  short(op.before_sha256) +
                  ' → ' +
                  short(op.after_sha256)
              )
          )
        )
  );
}

const excerpt = (output: string) =>
  output
    .split('\n')
    .filter(line => line.trim())
    .slice(0, 2)
    .join('\n');

const counts = (stat: { added: number; removed: number }) =>
  '+' + stat.added + ' -' + stat.removed;
const diff = (step = false) => M.ShowDiff({ step });
function scopeLink(h: H, files: readonly TrialFile[], step = false) {
  const summary =
    plural(files.length, 'file') + ' · ' + counts(totalStat(files));
  const label = step ? 'this step' : 'whole change';
  return h.button
    .class('rw-link')
    .attrs({
      type: 'button',
      'data-review-source': step ? 'delta' : 'total',
      'aria-label': 'View diff for ' + label + ', ' + summary,
    })
    .on('click', diff(step))
    .children(h.strong(label), ' ', h.span(summary));
}
/**
 * A step's instruction on one line. What was sent while it ran is part of
 * what was asked, so the ladder names it the way `rw tui` does.
 */
const askLine = (step: TaskStep) =>
  inertLine([step.ask, ...step.amendments].join(' + '));
function stepRow(h: H, m: AppModel, step: TaskStep, history = false) {
  const current = shownStep(m)?.id === step.id && !!m.review;
  const verdict =
    current && !m.task?.last_attempt && m.review
      ? m.review.receipt.verdict_sentence
      : (m.marks?.[step.id] ?? verdictSentence(step.verdict_at_publish));
  const green =
    current && m.review && !m.task?.last_attempt
      ? m.review.receipt.green &&
        !m.review.receipt.partial &&
        checkVerdict(m.review.receipt) === 'passed'
      : verdict === verdictSentence('passed');
  const stats = step.touched.reduce(
    (n, f) => ({ added: n.added + f.added, removed: n.removed + f.removed }),
    { added: 0, removed: 0 }
  );
  const ask = askLine(step);
  return h.div
    .key(step.id)
    .class('rw-step-row')
    .attr('aria-current', current ? 'step' : undefined)
    .children(
      h.span.class('rw-index').children(String(step.ordinal)),
      h.span
        .class(green ? 'rw-pass' : 'rw-caution')
        .attrs({ role: 'img', 'aria-label': verdict, title: verdict })
        .children(icon(h, green ? Check : CircleAlert, 15)),
      h.span.class('rw-ask').attr('title', ask).children(ask),
      h.span.class('rw-stat').children(counts(stats)),
      isIdle(m) &&
        (!current || history || !!m.task?.last_attempt) &&
        link(h, 'View', M.ShowStep({ id: step.id })).attr(
          'aria-label',
          'View step ' + step.ordinal
        ),
      current &&
        !history &&
        !m.task?.last_attempt &&
        h.span
          .class('rw-current')
          .children(
            m.viewing
              ? 'Viewing'
              : isApplied(m.review!.receipt)
                ? 'Written'
                : 'Current'
          ),
      !history &&
        !m.viewing &&
        !m.task?.last_attempt &&
        current &&
        isIdle(m) &&
        !m.instructions &&
        !isDemoPath(m.rootPath) &&
        step.epoch === m.task?.folder_line.epoch &&
        link(
          h,
          'Retry differently',
          M.RunStep({ operation: 'retry', source: step.id })
        )
    );
}
function ladder(h: H, m: AppModel) {
  const task = m.task,
    boundary = task?.folder_line,
    step = shownStep(m),
    steps = task ? chain(task, step) : [];
  const published = task?.steps.filter(s => s.state === 'published') ?? [];
  const count =
    (m.viewing ? m.storedReview : m.review)?.receipt.operations.length ?? 0;
  const waiting =
    task?.last_attempt && task.pointer
      ? chain(task, locate(task, task.pointer)).filter(
          s => s.epoch === boundary?.epoch
        ).length
      : 0;
  const line = boundary?.write_id
    ? 'In your folder · ' +
      plural(boundary.file_count, 'file') +
      ' · accepted ' +
      new Date(boundary.at!).toTimeString().slice(0, 5)
    : 'In your folder · ' +
      (waiting ? plural(waiting, 'step') : plural(count, 'file')) +
      ' pending';
  const undo =
    !!boundary?.write_id &&
    !m.viewing &&
    task &&
    !task.pointer &&
    isIdle(m) &&
    m.review?.receipt.verdict_id !== 'stale';
  // The boundary is a rule: rows above it are in the folder, rows below are pending.
  const folder = () =>
    h.div.class('rw-folder').children(
      icon(h, Folder, 14),
      h.span.class('rw-folder-label').children(line),
      h.span.class('rw-folder-rule').attr('aria-hidden', 'true'),
      undo &&
        button(
          h,
          'Undo write',
          M.RequestConfirmation({
            intent: Confirmation.Undo({
              taskId: task.id,
              generation: task.generation,
            }),
          }),
          undefined,
          'ghost',
          !!m.instructions
        ).attr('title', m.instructions ? draftBlock : 'Restore the last write')
    );
  const recent = steps.slice(-4);
  const history = M.Panel({ panel: 'history' });
  const rows = () => [
    steps.length > 4 && link(h, steps.length - 4 + ' earlier', history),
    ...recent.map(s => stepRow(h, m, s)),
  ];
  const currentIndex = recent.findIndex(s => s.epoch === boundary?.epoch);
  const split =
    boundary?.write_id || boundary?.context_head
      ? currentIndex < 0
        ? recent.length
        : currentIndex
      : 0;
  const aside = published.filter(p => !steps.includes(p)).length;
  return h.section
    .class('rw-ladder')
    .attr('aria-label', 'Steps')
    .children(
      h.div
        .class('rw-ladder-wide')
        .children(
          steps.length > 4 && link(h, steps.length - 4 + ' earlier', history),
          ...recent
            .slice(0, split)
            .map(s => stepRow(h, m, s).attr('data-place', 'folder')),
          folder(),
          ...recent.slice(split).map(s => stepRow(h, m, s)),
          !!aside &&
            !m.viewing &&
            link(h, 'History · ' + aside + ' set aside', history)
        ),
      h.div.class('rw-ladder-small').children(
        folder(),
        step &&
          h.details.children(
            h.summary.children(
              h.strong(
                'Step ' + step.ordinal + ' of ' + published.at(-1)?.ordinal
              ),
              m.review?.receipt.green &&
                h.span
                  .class('rw-pass')
                  .attrs({
                    role: 'img',
                    'aria-label': m.review.receipt.verdict_sentence,
                  })
                  .children(icon(h, Check)),
              h.span.class('truncate').children(askLine(step)),
              icon(h, ChevronDown)
            ),
            ...rows(),
            link(h, 'History', history)
          )
      )
    );
}
function requestBlock(h: H, m: AppModel) {
  if (!m.task) return null;
  const { requests, omitted } = requestedInstructions(
    m.task,
    shownStep(m),
    !!m.viewing
  );
  if (!requests.length) return null;
  return h.section
    .class('rw-sheet-block')
    .children(
      h.h3.class('rw-section-label').children('Requested'),
      h.div
        .class('rw-requests')
        .children(
          !!omitted &&
            h.p(omitted + ' earlier instructions omitted from the brief.'),
          ...requests.map((ask, i) => h.p.key(String(i)).children(inert(ask)))
        )
    );
}
function sheetResult(h: H, m: AppModel) {
  const s = m.review!,
    r = s.receipt,
    task = m.task,
    step = shownStep(m),
    tone = sheetTone(m, 'Result'),
    applied = isApplied(r),
    answer = inert(s.answer),
    output = inert(r.check_output).trimEnd();
  const steps = task ? chain(task, step) : [],
    latest = s.delta ?? s.files;
  const files = [
    ...s.files,
    ...latest.filter(f => !s.files.some(x => x.path === f.path)),
  ];
  const file = (f: TrialFile) => {
    const d = latest.find(x => x.path === f.path),
      reverted = !s.files.includes(f),
      kind = d && fileKind(d);
    const ids = steps
      .filter(
        p => p.epoch === step?.epoch && p.touched.some(t => t.path === f.path)
      )
      .map(p => p.ordinal);
    const path = inertLine(f.path);
    const split = path.lastIndexOf('/') + 1;
    const stat = fileStat(f);
    return h.button
      .key(f.path)
      .class('rw-file-row')
      .attr('data-review-source', 'file-' + inertLine(f.path))
      .on('click', M.ShowDiff({ path: f.path, step: reverted }))
      .children(
        h.span
          .class('rw-op')
          .attr('data-kind', kind)
          .attr(
            'aria-label',
            !kind
              ? 'Unchanged this step'
              : kind === 'modify'
                ? 'Modified'
                : kind === 'create'
                  ? 'Added'
                  : 'Deleted'
          )
          .children(
            kind === 'modify'
              ? '~'
              : kind === 'create'
                ? '+'
                : kind === 'delete'
                  ? '-'
                  : ''
          ),
        h.span
          .class('rw-file-name')
          .children(h.span(path.slice(0, split)), path.slice(split)),
        h.span
          .class('rw-stat')
          .children(
            h.span('+' + stat.added),
            ' ',
            h.span
              .class(stat.removed ? 'rw-removed' : '')
              .children('-' + stat.removed)
          ),
        h.span
          .class('rw-credit')
          .children(
            reverted
              ? 'Restored'
              : ids.length
                ? (ids.length > 1 ? 'steps ' : 'step ') + ids.join(' ')
                : ''
          )
      );
  };
  return [
    h.article
      .class('rw-card rw-evidence')
      .attrs({
        'data-tone': tone,
        'data-verdict': r.verdict_id,
        'aria-labelledby': 'outcome-title',
      })
      .children(
        h.div
          .class('rw-section-label')
          .children(
            'Check',
            m.viewing &&
              h.span
                .class('rw-section-sub')
                .children('recorded at step ' + step?.ordinal)
          ),
        h.div.class('rw-evidence-body').children(
          h.div.class('rw-card-title').children(
            h.span
              .class('rw-card-icon')
              .attr('aria-hidden', 'true')
              .children(
                icon(
                  h,
                  tone === 'success'
                    ? CircleCheck
                    : tone === 'danger'
                      ? CircleX
                      : CircleAlert,
                  20
                )
              ),
            h.h2.id('outcome-title').children(inertLine(r.verdict_sentence))
          ),
          h.p
            .class('rw-evidence-line')
            .children(
              (checkLine(r) ?? 'No check command') +
                (r.tries ? ' · try ' + r.tries + ' of ' + r.max_tries : '')
            ),
          applied && !r.green && h.p('Before Accept: ' + checkSentence(r)),
          !!s.error && h.p.attr('role', 'alert').children(inertLine(s.error)),
          pathList(h, 'Protected paths', r.protected_edits),
          pathList(h, 'Changed in your folder', r.stale_paths),
          (checkVerdict(r) === 'check_failed' ||
            checkVerdict(r) === 'check_not_run') &&
            !!output &&
            h.pre.class('rw-excerpt').children(excerpt(output)),
          !!r.setup_command &&
            r.verdict_id !== 'stale' &&
            r.verdict_id !== 'refused' &&
            h.p
              .class('rw-setup')
              .children(
                (applied ? 'Now run ' : 'After Accept run ') +
                  inertLine(r.setup_command) +
                  ' in your folder. Repo Wizard ran it only in the copy.'
              ),
          !!r.ignored_omitted &&
            h.p(plural(r.ignored_omitted, 'ignored entry') + ' omitted.'),
          (r.verdict_id === 'stale' || r.verdict_id === 'refused') &&
            h.p(outcomeNote(r, !!s.sample))
        )
      ),
    !!files.length &&
      h.section
        .class('rw-sheet-block')
        .children(
          h.h3.class('rw-section-label').children('Changed'),
          h.div
            .class('rw-paths-body')
            .children(
              h.div
                .class('rw-stats')
                .children(
                  !!s.files.length
                    ? scopeLink(h, s.files)
                    : h.span('0 files pending'),
                  !applied && !!s.delta && scopeLink(h, latest, true)
                ),
              ...files.map(file)
            )
        ),
    requestBlock(h, m),
    !m.runs.length && !!answer && agentSays(h, answer, false),
    h.div
      .class('rw-evidence-links')
      .children(
        !!output &&
          h.details
            .class('rw-more')
            .children(
              h.summary('Check output'),
              h.pre.attr('tabindex', '0').children(output)
            ),
        receiptDetails(h, r)
      ),
    !!s.sample &&
      h.p
        .class('rw-caption')
        .children(
          r.run_id.startsWith('sample-') &&
            r.verdict_id !== 'passed' &&
            !applied
            ? 'Example state · in memory only.'
            : 'Recorded shop-app run · in-memory replay.'
        ),
  ];
}
const agentSays = (h: H, text: string, open: boolean) =>
  h.details
    .key('agent-says')
    .class('rw-more rw-agent-says')
    .attrs({ 'aria-label': 'Agent says', open: open ? '' : undefined })
    .children(
      h.summary('Agent says · unverified agent output'),
      h.pre(inert(text)),
      !open && link(h, 'Copy answer', M.CopyAnswer())
    );
function history(h: H, m: AppModel) {
  const task = m.task,
    active = task
      ? chain(task, locate(task, task.pointer ?? task.folder_line.context_head))
      : [],
    other =
      task?.steps.filter(s => s.state === 'published' && !active.includes(s)) ??
      [];
  return [
    h.div
      .class('rw-line')
      .children(
        h.h2('History'),
        button(h, 'Back to task', M.Panel({ panel: 'compose' }))
      ),
    ...active.map(s => stepRow(h, m, s, true)),
    !!other.length && h.h3('Set aside'),
    ...other.map(s => stepRow(h, m, s, true)),
    !!m.promptHistory.length &&
      button(h, 'Clear goal history', M.ClearHistory()),
    ...m.promptHistory.map(entry =>
      h.button
        .key(entry.id)
        .class('rw-history')
        .on('click', M.RestoreHistory({ id: entry.id }))
        .children(
          h.small(new Date(entry.timestamp).toLocaleString()),
          h.p(inert(entry.instructions))
        )
    ),
  ];
}
const taskAttempt = (m: AppModel) =>
  !!m.task?.last_attempt && !!m.task.pointer && !m.viewing;
// The input stays mounted. Keep the review opener and the sheet scroll position
// with this window's dock while Monaco occupies the center pane, and tell the
// notifications where the dock begins.
export const TrackReview = Mount.make('TrackReview', {}, (dock: HTMLElement) =>
  Effect.gen(function* () {
    const center = dock.parentElement!;
    yield* publishDockTop(dock);
    const remember = (e: Event) => {
      const origin = (e.target as HTMLElement)?.closest<HTMLElement>(
        '[data-review-source]'
      );
      if (!origin) return;
      dock.dataset.origin = origin.dataset.reviewSource;
      dock.dataset.top = String(
        center.querySelector('.rw-current-sheet')?.scrollTop ?? 0
      );
    };
    const events = ['pointerdown', 'keydown', 'click'];
    for (const name of events) center.addEventListener(name, remember, true);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const name of events)
          center.removeEventListener(name, remember, true);
      })
    );
    return yield* Effect.never;
  })
);
export const RestoreSheet = Mount.make('RestoreSheet', {}, (el: HTMLElement) =>
  Effect.sync(() => {
    const center = el.closest('.rw-center');
    const dock = center?.querySelector<HTMLElement>('.rw-prompt-dock');
    if (!dock?.dataset.origin) return;
    const prompt = dock.querySelector('textarea');
    const origin = Array.from(
      center!.querySelectorAll<HTMLElement>('[data-review-source]')
    ).find(node => node.dataset.reviewSource === dock.dataset.origin);
    const sheet = el.querySelector('.rw-current-sheet');
    if (sheet) sheet.scrollTop = Number(dock.dataset.top ?? 0);
    (prompt?.value ? prompt : (origin ?? prompt))?.focus({
      preventScroll: true,
    });
    delete dock.dataset.origin;
  }).pipe(Effect.andThen(Effect.never))
);
export function TaskSheet(h: H, m: AppModel) {
  const state = sheetState(m),
    s = m.review,
    live = s
      ? inertLine(s.receipt.verdict_sentence)
      : m.task?.last_attempt?.verdict_id === 'run_stopped'
        ? verdictSentence('run_stopped', {
            reason: m.task.last_attempt.reason ?? '',
          })
        : '',
    run = m.runs[0];
  const body: Kid[] =
    m.panel === 'history'
      ? history(h, m)
      : state === 'Trust'
        ? trust(h, m)
        : [
            !run &&
              m.task?.recovery_notice &&
              h.p
                .class('rw-warning')
                .attr('role', 'alert')
                .children(inertLine(m.task.recovery_notice)),
            !s && !!live && h.h2.id('outcome-title').children(live),
            !!m.reviewError &&
              !live.endsWith(inertLine(m.reviewError)) &&
              h.p
                .class('rw-card-error')
                .attr('role', 'alert')
                .children(inertLine(m.reviewError)),
            ...(run ? running(h, m) : []),
            ...(s ? sheetResult(h, m) : []),
            !s && !run && !!m.task?.last_attempt && requestBlock(h, m),
            taskAttempt(m) &&
              !run &&
              h.div
                .class('rw-line')
                .children(
                  button(
                    h,
                    'Return to step ' +
                      locate(m.task!, m.task!.pointer)?.ordinal,
                    M.UseStep({ target: m.task!.pointer }),
                    undefined,
                    'outline',
                    !!m.instructions
                  ).attr(
                    'title',
                    m.instructions ? draftBlock : 'Restore the previous result'
                  )
                ),
            run &&
              !!(m.single.rawMarkdown || m.single.thought) &&
              agentSays(
                h,
                [m.single.rawMarkdown, m.single.thought]
                  .filter(Boolean)
                  .join('\n'),
                !s
              ),
            !run &&
              !s &&
              m.taskMode !== 'clipboard' &&
              h.div
                .class('rw-draft-body')
                .children(
                  h.h2('What would you like to change?'),
                  h.p.class('rw-plan').children(planLine(m)),
                  closedLoop(m) && pinnedFacts(h, m),
                  state === 'Held' &&
                    h.p.class('rw-held').children(holderMessage(m)),
                  h.p(
                    isDemoPath(m.rootPath)
                      ? 'Only the recorded shop-app instructions replay here. Real agents run in the desktop app.'
                      : 'Your folder changes only when you accept. A trial copy is not a sandbox. Commands run with your OS permissions.'
                  )
                ),
          ];
  return h.section
    .class('rw-task-sheet')
    .onMount(RestoreSheet({}))
    .attrs({ 'aria-label': 'Task', 'data-state': state })
    .children(
      ladder(h, m),
      h.div
        .key('verdict-live')
        .id('verdict-live')
        .class('sr-only')
        .attrs({ role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' })
        .children(live),
      h.div
        .key('sheet-' + m.panel)
        .class('rw-current-sheet')
        .children(...body)
    );
}

export function PromptDock(h: H, m: AppModel) {
  const task = m.task,
    s = m.review,
    r = s?.receipt,
    step = shownStep(m),
    run = m.runs[0],
    draft = !!m.instructions,
    ready = runReadiness(m),
    sample = isDemoPath(m.rootPath),
    inDiff = m.view === 'review',
    blocked = writeBlock(m);
  const editable =
    !m.viewing && !m.preparing && !m.reviewBusy && !m.trustPrompt;
  const replay = !m.runs.length && pendingReplay(task);
  const submit = replay
    ? M.RunAgain()
    : m.taskMode === 'clipboard'
      ? M.CopyPrompt()
      : M.RunAcpSingle();
  const send =
    editable && (replay || m.instructions.trim()) ? submit : undefined;
  const locked = !!blocked,
    acceptLabel = r?.green
      ? 'Accept ' + plural(r.operations.length, 'file')
      : 'Accept anyway';
  const propose = (path?: string) => {
    const target = writeTarget(m, path);
    if (!target) return M.AcceptTrial();
    return target.allowNonGreen
      ? M.RequestConfirmation({ intent: Confirmation.Write({ target }) })
      : M.WriteStep({ target });
  };
  const accept = (filled = false) =>
    button(
      h,
      acceptLabel,
      propose(),
      locked ? Lock : filled ? FolderInput : undefined,
      filled ? 'brand' : 'outline',
      locked
    ).attrs({
      title: blocked ?? 'Write to ' + m.rootPath,
      'data-primary': filled ? 'true' : undefined,
    });
  const folder = sample ? SAMPLE_NAME : baseName(m.rootPath);
  let status = 'Describe the change.',
    action: Kid,
    secondary: Kid = null;
  const back = M.SetView({ view: 'workspace' });
  const pending = !!r && canAccept(r);
  const repeat = task && repeatStep(task, r);
  const settings = changeMenu(h, m, 'Settings');
  const more = popover(h, m, 'run', 'More ways to run', Ellipsis, () =>
    h.div(
      row(h, 'History', M.Panel({ panel: 'history' }), History),
      !s &&
        (closedLoop(m)
          ? row(
              h,
              'Ask a question (no check)',
              M.AskQuestion(),
              MessageCircleQuestion
            )
          : row(
              h,
              'Make a change (with a check)',
              M.SetTaskMode({ mode: 'single' }),
              Pencil
            )),
      !s &&
        m.legacyClipboardEnabled &&
        row(
          h,
          'Legacy prompt copy',
          M.SetTaskMode({ mode: 'clipboard' }),
          Clipboard
        ),
      !draft &&
        !m.viewing &&
        isIdle(m) &&
        task &&
        (task.pointer || !!task.redo.length || task.last_attempt) &&
        row(
          h,
          'Discard pending…',
          M.RequestConfirmation({ intent: Confirmation.Discard() }),
          Trash2
        ),
      !sample &&
        task?.pointer &&
        pending &&
        !blocked &&
        row(
          h,
          'Run check again',
          M.RunStep({ operation: 'check', source: task.pointer }),
          Check
        )
    )
  );
  if (inDiff) {
    status =
      blocked ??
      (r?.green
        ? 'Accept writes to ' + folder + '.'
        : 'This change did not pass a clean check.');
    const fill = pending && !locked && !!r?.green;
    action = fill ? accept(true) : primary(h, 'Back to task', back);
    secondary = [
      pending && !fill && accept(),
      pending &&
        s &&
        r!.operations.length > 1 &&
        !!s.activeId &&
        button(
          h,
          'Accept only this file',
          propose(s.activeId),
          undefined,
          'ghost',
          locked || !writeTarget(m, s.activeId)
        ).attr(
          'title',
          blocked ??
            (!writeTarget(m, s.activeId)
              ? 'File identity is ambiguous.'
              : 'This subset was not checked.')
        ),
    ];
  } else if (m.trustPrompt) {
    status = 'Read the trust notice first.';
    secondary = button(h, 'Not now', M.DeclineTrust());
    action = primary(
      h,
      m.pendingProbe
        ? 'Trust this folder and connect'
        : 'Trust this folder and run',
      M.TrustFolder()
    ).attr('aria-describedby', 'trust-notice');
  } else if (m.viewing && task) {
    const target = locate(task, task.pointer);
    status =
      'Viewing step ' +
      step?.ordinal +
      '. ' +
      (draft
        ? draftBlock
        : s?.usable
          ? 'Read-only preview.'
          : 'Historical copy. Read only.');
    action = primary(
      h,
      target ? 'Back to step ' + target.ordinal : 'Back to folder',
      M.ReturnStep()
    );
    secondary =
      s?.usable &&
      !draft &&
      button(
        h,
        'Continue from here',
        M.UseStep({ target: m.viewing }),
        undefined,
        'outline'
      );
  } else if (run) {
    status = draft
      ? 'Restarts from the clean parent. Another run may cost extra.'
      : 'Working in a private copy. Esc stops the run.';
    const stop = M.CancelAcpRun({ id: run.id });
    secondary = draft && button(h, 'Stop', stop, undefined, 'outline');
    action =
      m.single.streamStatus === 'Stopping…'
        ? primary(h, 'Stopping…', stop, undefined, true).attr(
            'title',
            'Waiting for the engine to remove the copies.'
          )
        : draft
          ? primary(h, 'Stop and retry', submit)
          : primary(h, 'Stop', stop);
  } else if (sheetState(m) === 'Held' && holdingThread(m)) {
    status = holderMessage(m);
    action = primary(
      h,
      'Open that task',
      M.SelectThread({ id: holdingThread(m)!.id })
    );
  } else if (replay) {
    status = 'Replay step ' + replay.ordinal + ' first. Your draft stays here.';
    action = primary(h, 'Run again', submit);
  } else if (pending && !draft) {
    status = 'Accept writes to ' + folder + '.';
    action = r?.green
      ? accept(true)
      : primary(h, 'View diff', diff(), FileDiff).attr(
          'data-review-source',
          'diff'
        );
    secondary = r?.green
      ? button(h, 'View diff', diff(), FileDiff, 'outline').attr(
          'data-review-source',
          'diff'
        )
      : accept();
  } else if (r?.verdict_id === 'applied' && !draft) {
    status = 'Type the next change to continue from ' + folder + '.';
    action = primary(h, 'View written files', diff()).attr(
      'data-review-source',
      'written'
    );
  } else if (
    (r?.verdict_id === 'stale' ||
      r?.verdict_id === 'run_stopped' ||
      (r?.verdict_id === 'no_change' && repeat) ||
      (!s && task?.last_attempt)) &&
    !draft
  ) {
    const source = task && repeat && locate(task, repeat.source);
    status =
      repeat && source
        ? repeat.operation === 'check'
          ? 'Run the check again on step ' + source.ordinal + '.'
          : repeat.operation === 'retry'
            ? 'Try step ' + source.ordinal + ' a different way.'
            : 'Replay step ' + source.ordinal + ' from the current folder.'
        : task?.pointer && step
          ? 'Run again from step ' + step.ordinal + '.'
          : 'Run again from the current folder.';
    action = primary(h, 'Run again', M.RunAgain());
  } else {
    const connect =
      !sample && ready.kind !== 'ready' && ready.kind !== 'instructions';
    const waiting = ready.kind === 'connecting' || ready.kind === 'detecting';
    status = pending
      ? draftBlock
      : connect
        ? ready.hint
        : send
          ? modKey('Enter') + ' to send · Enter for a new line.'
          : 'Describe the change.';
    secondary = pending && [
      button(h, 'View diff', diff(), FileDiff).attr(
        'data-review-source',
        'diff'
      ),
      accept(),
    ];
    action = connect
      ? primary(h, ready.label, M.ConnectAgents(), undefined, waiting).attr(
          'title',
          ready.hint
        )
      : primary(
          h,
          closedLoop(m) ? 'Run' : 'Ask',
          submit,
          undefined,
          !send
        ).attr('title', status);
  }
  const showTools = !inDiff && !m.trustPrompt && !m.viewing && !run;
  const legacyMode = m.legacyClipboardEnabled && m.taskMode === 'clipboard';
  // An unsent draft holds every write. Say so where the eye already is.
  const held = draft && status.includes(draftBlock);
  return h.footer
    .key('dock')
    .class('rw-prompt-dock')
    .attr('data-held', held ? 'draft' : undefined)
    .onMount(TrackReview({}))
    .children(
      // One composer: the prompt on top, then a single toolbar. Status and
      // tools sit on the left; the secondary and primary actions on the right.
      h.div.class('rw-composer').children(
        goalField(h, m, send),
        h.div.class('rw-composer-bar').children(
          h.span
            .class('rw-run-hint')
            .id('prompt-status')
            .attr('role', 'status')
            .children(
              held &&
                h.span
                  .class('rw-held-mark')
                  .attr('aria-hidden', 'true')
                  .children(icon(h, Lock, 13)),
              status
            ),
          h.div
            .class('rw-composer-tools')
            .children(
              showTools &&
                task?.pointer &&
                !draft &&
                isIdle(m) &&
                button(h, 'Back one', M.BackOne(), Undo2).attr(
                  'title',
                  modKey('[')
                ),
              showTools &&
                !!task?.redo.length &&
                !draft &&
                button(h, 'Redo', M.RedoStep(), Redo2),
              showTools && settings,
              showTools && more
            ),
          !legacyMode &&
            h.div.class('rw-composer-actions').children(secondary, action)
        )
      ),
      ...(legacyMode ? legacy(h, m) : [])
    );
}
