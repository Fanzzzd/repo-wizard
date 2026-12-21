import {
  Check,
  ChevronDown,
  Circle,
  CircleAlert,
  CircleCheck,
  CircleDot,
  CircleStop,
  CircleX,
  Clipboard,
  Eye,
  LoaderCircle,
  MessageCircleQuestion,
  Minus,
  Pencil,
  Play,
  Plug,
  Settings2,
  ShieldAlert,
  X,
} from 'lucide';
import type { IconNode } from 'lucide';
import type { View } from 'effect/ui';
import { Button } from '#ui/button';
import { isDemoPath, SAMPLE_NAME, SAMPLE_RUN_ID } from '#lib/demo_sentinel';
import type { TrialReceipt } from '../../types';
import {
  Confirmation,
  M,
  type AppMessage,
  type AppModel,
  type H,
} from '../types';
import {
  agentConfig,
  allAgents,
  canRunTask,
  closedLoop,
  getProbe,
  isIdle,
  runReadiness,
  taskAction,
  maxTimeoutSecs,
  taskTimeouts,
} from '../state/domain';
import { autoVerifyOn, maxTurnsOf, promptsOn } from '../state/turns';
import {
  holdingThread,
  pipeline,
  planLine,
  sheetState,
  sheetTitle,
  sheetTone,
  type SheetState,
  type Step,
  type Tone,
} from '../state/sheet';
import { activeRound, activeThread, projectPath } from '../state/threads';
import {
  outcomeNote,
  cardActions,
  changedLine,
  checkLine,
  checkSentence,
  checkVerdict,
  classLabels,
  inert,
  inertLine,
  isApplied,
  type TrialAction,
  type TrialActionId,
} from '../state/trial';
import { button, icon, key, modKey, picker, popover, row } from './controls';
import { FocusCurrent } from './ChangeNavigator';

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

const stepIcons: Record<Step['state'], IconNode> = {
  pending: Circle,
  active: LoaderCircle,
  done: Check,
  failed: X,
  skipped: Minus,
};
const stepWords: Record<Step['state'], string> = {
  pending: 'not started',
  active: 'in progress',
  done: 'done',
  failed: 'failed',
  skipped: 'not confirmed',
};
/** Copy, Agent, Check, Result. A row as a receipt, a list while running. */
function steps(
  h: H,
  list: readonly Step[],
  layout: 'row' | 'list',
  elapsed?: number
) {
  return h.ol
    .class('rw-steps')
    .attrs({ 'data-layout': layout, 'aria-label': 'Progress' })
    .children(
      list.map(step =>
        h.li
          .key(step.name)
          .attrs({
            'data-state': step.state,
            'aria-current': step.state === 'active' ? 'step' : undefined,
          })
          .children(
            h.span
              .class('rw-step-mark')
              .attr('aria-hidden', 'true')
              .children(icon(h, stepIcons[step.state], 13)),
            h.span.class('rw-step-name').children(step.name),
            h.span.class('sr-only').children(', ' + stepWords[step.state]),
            !!step.fact && h.span.class('rw-step-fact').children(step.fact),
            step.state === 'active' &&
              elapsed !== undefined &&
              h.span.class('rw-step-time').children(clock(elapsed))
          )
      )
    );
}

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
    null,
    () => changeBody(h, m),
    { text, align: 'start' }
  );

function goalField(h: H, m: AppModel, onRun: AppMessage | undefined) {
  const thread = activeThread(m),
    round = thread && activeRound(thread);
  return h.textarea
    .key((thread?.id ?? '') + (round?.id ?? ''))
    .id('instructions')
    .class('rw-field rw-goal')
    .attrs({
      'aria-label': 'Goal',
      placeholder:
        m.composerMode === 'qa'
          ? 'What would you like to understand?'
          : 'What should change?',
      spellcheck: 'false',
      rows: '3',
    })
    .disabled(!!m.preparing)
    .value(m.instructions)
    .on('input', e => M.SetField({ field: 'instructions', value: e.value }))
    .onMount(FocusCurrent({}))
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
const goalText = (h: H, m: AppModel) =>
  h.p.class('rw-goal-text').children(inert(m.instructions) || 'No goal yet.');

/** Legacy prompt copy. Off unless enabled in Settings. */
function legacy(h: H, m: AppModel) {
  const ready =
    isIdle(m) && !m.loading && !m.contextBusy && !m.contextPending && !m.review;
  return [
    goalField(h, m, ready ? M.CopyPrompt() : undefined),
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
  const defaults = taskTimeouts({});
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
      (agentTimeoutSecs !== defaults.agentTimeoutSecs ||
        checkTimeoutSecs !== defaults.checkTimeoutSecs) &&
        fact(
          'Timeouts',
          h.span(timeoutLine(agentTimeoutSecs, checkTimeoutSecs))
        ),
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

function draft(h: H, m: AppModel, state: SheetState) {
  const sample = isDemoPath(m.rootPath),
    loop = closedLoop(m),
    run = taskAction(m),
    holder = state === 'Held' ? holdingThread(m) : undefined,
    ready = runReadiness(m),
    canRun = sample
      ? isIdle(m) && !m.review && !!m.instructions.trim()
      : canRunTask(m),
    thread = activeThread(m),
    round = thread && activeRound(thread);
  const connecting = ready.kind === 'connecting' || ready.kind === 'detecting';
  // While the agent is not connected the primary button connects it. A run
  // button that sits disabled with no stated reason is a dead end.
  const connect = sample
    ? null
    : ready.kind === 'none'
      ? primary(h, ready.label, M.OpenModal({ modal: 'acp' }), Settings2)
      : ready.kind === 'connect' || ready.kind === 'failed' || connecting
        ? button(h, ready.label, M.ConnectAgents(), Plug, 'brand', connecting, {
            busy: connecting,
          }).attr('data-primary', 'true')
        : null;
  const more = popover(h, m, 'run', 'More ways to run', ChevronDown, () =>
    h.div(
      loop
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
          ),
      m.legacyClipboardEnabled &&
        row(
          h,
          'Legacy prompt copy',
          M.SetTaskMode({ mode: 'clipboard' }),
          Clipboard
        )
    )
  );
  const hint = sample
    ? canRun
      ? ''
      : 'Write a goal to see the recorded run.'
    : ready.hint || (m.loading ? 'Loading the folder…' : '');
  return [
    goalField(h, m, canRun && !holder ? run.message : undefined),
    round?.status === 'applied' &&
      h.p
        .class('rw-last')
        .children(
          'Last round: ' +
            plural(round.touchedFiles.length, 'file') +
            ' written, +' +
            round.addedLines +
            ' -' +
            round.removedLines +
            '.'
        ),
    h.p.class('rw-plan').children(planLine(m) + ' ', changeMenu(h, m)),
    loop && pinnedFacts(h, m),
    loop && steps(h, pipeline(m, state), 'row'),
    state === 'Held' &&
      h.p
        .class('rw-held')
        .attr('role', 'status')
        .children('Another task is working in this folder.'),
    h.div.class('rw-task-actions').children(
      holder
        ? primary(h, 'Open that task', M.SelectThread({ id: holder.id }))
        : (connect ??
            h.div.class('rw-split').children(
              Button(h, {
                variant: 'brand',
                size: 'sm',
                onPress: run.message,
                props: { disabled: !canRun },
              })
                .attrs({
                  'data-primary': 'true',
                  'aria-describedby': hint ? 'run-hint' : undefined,
                  title:
                    !canRun && hint ? hint : modKey('Enter') + ' in the goal',
                })
                .children(icon(h, Play), run.label, key(h, modKey('↵'))),
              more
            )),
      !!hint &&
        h.span
          .id('run-hint')
          .class('rw-run-hint')
          .attrs({ 'data-state': ready.kind, role: 'status' })
          .children(hint)
    ),
    h.p
      .class('rw-disclosure')
      .children(
        sample
          ? 'Sample: Run shows one recorded run of the bundled shop-app. No agent starts, no check runs and nothing is written.'
          : 'Your folder changes only when you accept. A trial copy is not a sandbox: the agent, setup and check run with your OS permissions.'
      ),
  ];
}

/** Asked once per folder, before its first agent run. */
function trust(h: H, m: AppModel) {
  const plan = pinnedPlan(m),
    probe = m.pendingProbe && agentConfig(m, m.pendingProbe),
    commands = probe ? [] : [plan.setup, plan.check].filter(Boolean);
  return [
    goalText(h, m),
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
          ),
        h.div
          .class('rw-card-actions')
          .children(
            primary(
              h,
              probe
                ? 'Trust this folder and connect'
                : 'Trust this folder and run',
              M.TrustFolder()
            ).attr('aria-describedby', 'trust-notice'),
            button(h, 'Not now', M.DeclineTrust(), undefined, 'outline')
          )
      ),
  ];
}

function running(h: H, m: AppModel) {
  const run = m.runs[0],
    progress = m.harness,
    asked = progress?.permissions[0],
    waiting = (progress?.permissions.length ?? 0) - 1,
    stopping = m.single.streamStatus === 'Stopping…',
    output = [m.single.thought, m.single.rawMarkdown]
      .map(text => inert(text).trim())
      .filter(Boolean)
      .join('\n\n');
  return [
    goalText(h, m),
    steps(h, pipeline(m, 'Running'), 'list', m.single.elapsed),
    h.p
      .class('rw-working')
      .attr('role', 'status')
      .children(inertLine(m.single.streamStatus) || 'Starting.'),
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
    !!output &&
      h.details
        .class('rw-more')
        .children(h.summary('Agent output'), h.pre(output)),
    h.div.class('rw-task-actions').children(
      button(
        h,
        stopping ? 'Stopping…' : 'Stop',
        run ? M.CancelAcpRun({ id: run.id }) : M.Menu({ menu: null }),
        CircleStop,
        'outline',
        !run || stopping
      ).attrs({
        'data-primary': 'true',
        title: !run
          ? 'The run is starting.'
          : stopping
            ? 'Waiting for the engine to remove the copies.'
            : 'Stop the agent and the check. Your folder stays unchanged.',
      }),
      !!progress?.checking &&
        !isDemoPath(m.rootPath) &&
        link(h, 'Show check output', M.SetTerminalTab({ tab: 'check' }))
    ),
  ];
}

const toneIcons: Record<Tone, IconNode> = {
  success: CircleCheck,
  warning: CircleAlert,
  danger: CircleX,
  neutral: CircleDot,
};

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

const actionMessages: Record<TrialActionId, AppMessage> = {
  accept: M.AcceptTrial(),
  view: M.SetView({ view: 'review' }),
  refine: M.RefineTrial(),
  discard: M.RequestConfirmation({ intent: Confirmation.Discard() }),
  undo: M.UndoTrial(),
  done: M.FinishReview(),
  again: M.RunAgain(),
  goal: M.EditGoal(),
};

const BUSY =
  'The engine is working on this change. The buttons return when it answers.';
/** A control that is off says why, right under the row it sits in. */
const reasons = (h: H, actions: readonly TrialAction[], busy: boolean) =>
  busy
    ? [h.p.key('busy').id('why-busy').class('rw-reason').children(BUSY)]
    : actions
        .filter(a => a.disabled)
        .map(a =>
          h.p
            .key(a.id)
            .id('why-' + a.id)
            .class('rw-reason')
            .children(a.label + ' is off. ' + inertLine(a.disabled!))
        );

function actionRow(
  h: H,
  actions: readonly TrialAction[],
  busy: boolean
): Kid[] {
  return actions.map(a => {
    const control = a.primary
      ? primary(h, a.label, actionMessages[a.id], undefined, busy)
      : button(
          h,
          a.label,
          actionMessages[a.id],
          undefined,
          a.id === 'discard' || a.id === 'goal' ? 'ghost' : 'outline',
          busy || !!a.disabled
        );
    return control.attrs({
      'data-action': a.id,
      'aria-describedby': busy
        ? 'why-busy'
        : a.disabled
          ? 'why-' + a.id
          : undefined,
    });
  });
}

/** A follow-up continues from this change and replaces its verdict. */
function refine(h: H, m: AppModel, busy: boolean) {
  const text = m.refine ?? '',
    empty = !text.trim();
  return h.div.class('rw-refine').children(
    h.label.attr('for', 'refine').children('Refine'),
    h.textarea
      .id('refine')
      .class('rw-field')
      .attrs({
        placeholder: 'Ask for a follow-up change…',
        spellcheck: 'false',
        rows: '2',
        'aria-describedby': 'refine-note',
        title: busy ? BUSY : undefined,
      })
      .disabled(busy)
      .value(text)
      .on('input', e => M.SetField({ field: 'refine', value: e.value })),
    h.div.class('rw-refine-row').children(
      h.p
        .id('refine-note')
        .class('rw-reason')
        .children(
          'The agent continues from this change in a new copy. The check runs again and this result is replaced.'
        ),
      button(
        h,
        'Send follow-up',
        M.RefineTrial(),
        undefined,
        'outline',
        busy || empty
      ).attrs({
        'data-action': 'refine',
        'aria-describedby': 'refine-note',
        title: busy
          ? BUSY
          : empty
            ? 'Write a follow-up first.'
            : 'Refine this change',
      })
    )
  );
}

/** The first lines a failed check printed, as the terminal UI shows them. */
const excerpt = (output: string) =>
  output
    .split('\n')
    .filter(line => line.trim())
    .slice(0, 2)
    .join('\n');

function result(h: H, m: AppModel) {
  const review = m.review!,
    r = review.receipt,
    sample = !!review.sample,
    tone = sheetTone(m, 'Result'),
    busy = m.reviewBusy,
    applied = isApplied(r),
    actions = cardActions(r, sample),
    // With an agent at hand Refine is a field under the buttons. Without
    // one it stays in the row, off, with its reason.
    form = actions.some(a => a.id === 'refine' && !a.disabled),
    row = actions.filter(a => a.id !== 'refine' || !form),
    check = checkLine(r),
    output = inert(r.check_output).trimEnd(),
    failed =
      checkVerdict(r) === 'check_failed' || checkVerdict(r) === 'check_not_run',
    answer = inert(review.answer).trim(),
    setup = inertLine(r.setup_command ?? '');
  const fact = (label: string, ...values: Kid[]) =>
    h.div.children(h.dt(label), h.dd.children(...values));
  return [
    goalText(h, m),
    steps(h, pipeline(m, 'Result'), 'row'),
    h.article
      .class('rw-card')
      .attrs({
        'data-tone': tone,
        'data-verdict': r.verdict_id,
        'aria-labelledby': 'outcome-title',
      })
      .children(
        h.div.class('rw-card-title').children(
          h.span
            .class('rw-card-icon')
            .attr('aria-hidden', 'true')
            .children(icon(h, toneIcons[tone], 16)),
          h.h2.id('outcome-title').children(sheetTitle(m, 'Result'))
        ),
        sample &&
          h.p
            .class('rw-card-sub')
            .children(
              r.run_id === SAMPLE_RUN_ID
                ? 'Sample · recorded run of the bundled shop-app. Nothing ran here and nothing is written.'
                : 'Sample · example of this state, not a recorded run. Nothing ran here and nothing is written.'
            ),
        // The engine refused or rolled back a request. Its words, unchanged.
        !!review.error &&
          h.p
            .class('rw-card-sub rw-card-error')
            .attr('role', 'alert')
            .children(inertLine(review.error)),
        applied &&
          !r.green &&
          h.p
            .class('rw-card-sub')
            .children('Before Accept: ' + checkSentence(r)),
        r.verdict_id === 'non_test_check' &&
          h.p
            .class('rw-card-sub')
            .children(
              'Evidence: ' +
                classLabels[r.evidence_class] +
                '. It exited 0, which does not show that tests ran.'
            ),
        pathList(h, 'Protected paths this change edits:', r.protected_edits),
        pathList(h, 'Changed in your folder since the run:', r.stale_paths),

        failed &&
          !!output &&
          h.pre.class('rw-excerpt').children(excerpt(output)),
        !!setup &&
          r.verdict_id !== 'stale' &&
          r.verdict_id !== 'refused' &&
          h.p
            .class('rw-card-sub rw-setup')
            .children(
              applied ? 'Now run ' : 'After Accept run ',
              h.span.class('rw-mono').children(setup),
              ' in your folder. Repo Wizard ran it only in the copy.'
            ),
        h.dl
          .class('rw-facts')
          .children(
            fact(
              'Changed',
              h.span(changedLine(r, review.files).replace(/^Changed /, ''))
            ),
            fact(
              'Check',
              check
                ? h.span.class('rw-mono').children(check)
                : h.span('none ran')
            ),
            r.tries > 0 &&
              fact('Tries', h.span(r.tries + ' of ' + r.max_tries)),
            r.ignored_omitted > 0 &&
              fact(
                'Ignored',
                h.span(
                  r.ignored_omitted +
                    (r.ignored_omitted === 1 ? ' entry' : ' entries') +
                    ' omitted from the change'
                )
              )
          ),
        h.p.class('rw-note').children(outcomeNote(r, sample)),
        h.div
          .class('rw-card-actions')
          .children(
            ...actionRow(h, row, busy),
            !!answer &&
              !r.operations.length &&
              link(h, 'Copy answer', M.CopyAnswer())
          ),
        ...reasons(h, row, busy),
        form && refine(h, m, busy),
        !!answer &&
          (r.operations.length
            ? h.details
                .class('rw-more')
                .children(h.summary("Agent's answer"), h.pre(answer))
            : h.div
                .class('rw-answer')
                .attr('aria-label', "Agent's answer")
                .children(answer)),
        !!output &&
          h.details
            .class('rw-more')
            .children(
              h.summary('Check output'),
              h.pre.attrs({ tabindex: '0' }).children(output)
            ),
        receiptDetails(h, r)
      ),
  ];
}

/** The run ended without a result. The engine's sentence says why. */
function failed(h: H, m: AppModel) {
  const blocker = holdingThread(m),
    details = inert(
      [m.reviewError ?? '', m.single.rawMarkdown]
        .map(text => text.trim())
        .filter(Boolean)
        .join('\n\n')
    );
  return [
    goalText(h, m),
    h.article
      .class('rw-card')
      .attrs({ 'data-tone': 'danger', 'aria-labelledby': 'outcome-title' })
      .children(
        h.div.class('rw-card-title').children(
          h.span
            .class('rw-card-icon')
            .attr('aria-hidden', 'true')
            .children(icon(h, CircleX, 16)),
          h.h2
            .id('outcome-title')
            .children(inertLine(sheetTitle(m, 'Failed')) || 'The run failed.')
        ),
        h.p
          .class('rw-card-sub')
          .children('Nothing was written. Your folder is unchanged.'),
        details.includes('\n') &&
          h.details
            .class('rw-more')
            .children(h.summary('Details'), h.pre(details)),
        h.div.class('rw-card-actions').children(
          // A folder another task holds cannot take a second run. Point at it.
          blocker
            ? primary(h, 'Open that task', M.SelectThread({ id: blocker.id }))
            : primary(h, 'Run again', M.RunAgain()),
          button(h, 'Edit goal', M.EditGoal(), undefined, 'outline'),
          !blocker && changeMenu(h, m)
        )
      ),
  ];
}

function history(h: H, m: AppModel) {
  const thread = activeThread(m);
  return [
    h.div
      .class('rw-task-actions')
      .children(
        primary(h, 'Back to task', M.Panel({ panel: 'compose' })),
        !!m.promptHistory.length &&
          button(h, 'Clear goal history', M.ClearHistory())
      ),
    h.div.class('rw-rounds').children(
      thread?.rounds
        .slice()
        .reverse()
        .map(r =>
          h.article
            .key(r.id)
            .class('rw-history')
            .children(
              h.strong('Round ' + r.number + ' · ' + r.status),
              h.p(inert(r.instructions) || 'No goal yet'),
              r.touchedFiles.length > 0 &&
                h.small(
                  '+' +
                    r.addedLines +
                    ' -' +
                    r.removedLines +
                    ' · ' +
                    r.touchedFiles.map(inertLine).join(', ')
                )
            )
        ),
      m.promptHistory.map(entry =>
        h.button
          .key(entry.id)
          .class('rw-history')
          .on('click', M.RestoreHistory({ id: entry.id }))
          .children(
            h.small(new Date(entry.timestamp).toLocaleString()),
            h.p(inert(entry.instructions))
          )
      )
    ),
  ];
}

/** What a screen reader hears when the sheet settles on a result. */
const announcement = (m: AppModel, state: SheetState) =>
  state === 'Result' || state === 'Failed'
    ? inertLine(sheetTitle(m, state))
    : state === 'Trust'
      ? 'Trust this folder before the agent runs.'
      : '';

/** The task, as one sheet: goal, progress, result. */
export function TaskSheet(h: H, m: AppModel) {
  const state = sheetState(m),
    thread = activeThread(m),
    round = thread && activeRound(thread),
    clipboard = m.legacyClipboardEnabled && m.taskMode === 'clipboard';
  const body: Kid[] =
    m.panel === 'history'
      ? history(h, m)
      : state === 'Running'
        ? running(h, m)
        : state === 'Result'
          ? result(h, m)
          : state === 'Trust'
            ? trust(h, m)
            : state === 'Failed'
              ? failed(h, m)
              : clipboard
                ? legacy(h, m)
                : draft(h, m, state);
  return h.div.class('rw-workbench').children(
    h.section
      .class('rw-task-sheet')
      .attrs({ 'aria-label': 'Task', 'data-state': state })
      .children(
        h.header.class('rw-task-head').children(
          h.h1
            .class('truncate')
            .attr('title', thread?.title ?? 'New task')
            .children(
              m.panel === 'history' ? 'History' : (thread?.title ?? 'New task')
            ),
          !!thread?.branch &&
            h.span
              .class('rw-task-where')
              .attr('title', thread.worktreePath)
              .children(
                h.span
                  .class('rw-task-repo')
                  .children(
                    (isDemoPath(m.rootPath)
                      ? SAMPLE_NAME
                      : baseName(projectPath(m))) + ' · '
                  ),
                thread.branch
              ),
          (round?.number ?? 1) > 1 &&
            h.span.class('rw-round').children('Round ' + round!.number)
        ),
        // Always in the tree, so a new verdict is announced when it lands.
        h.div
          .key('verdict-live')
          .id('verdict-live')
          .class('sr-only')
          .attrs({
            role: 'status',
            'aria-live': 'polite',
            'aria-atomic': 'true',
          })
          .children(m.panel === 'history' ? '' : announcement(m, state)),
        ...body
      )
  );
}
