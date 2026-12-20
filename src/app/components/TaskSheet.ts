import {
  Check,
  ChevronDown,
  Circle,
  CircleAlert,
  CircleCheck,
  CircleDot,
  CircleSlash,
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
  X,
} from 'lucide';
import type { IconNode } from 'lucide';
import type { View } from 'effect/ui';
import { Button } from '#ui/button';
import { isDemoPath, SAMPLE_NAME } from '#lib/demo_sentinel';
import { M, type AppMessage, type AppModel, type H } from '../types';
import {
  allAgents,
  canRunTask,
  checkBusy,
  closedLoop,
  getOperationTargetPath,
  getProbe,
  isIdle,
  reviewCheckStatus,
  runReadiness,
  taskAction,
} from '../state/domain';
import { autoVerifyOn, maxTurnsOf } from '../state/turns';
import {
  holdingThread,
  pipeline,
  planLine,
  sheetFacts,
  sheetState,
  sheetTitle,
  sheetTone,
  uncheckedReason,
  type SheetFacts,
  type SheetState,
  type Step,
  type Tone,
} from '../state/sheet';
import { activeRound, activeThread, projectPath } from '../state/threads';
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
  skipped: 'skipped',
};
/** Read, Edit, Check, Result. A row as a receipt, a list while running. */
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
  disabled: boolean
) =>
  h.button
    .class('rw-option rw-set-switch')
    .attrs({
      type: 'button',
      role: 'switch',
      'aria-checked': on ? 'true' : 'false',
    })
    .disabled(disabled)
    .on('click', message)
    .children(
      h.span.class('grow').children(label),
      h.span.class('rw-switch').children(h.span())
    );

/** Agent, model, check command and the two switches. Nothing else is a setting. */
function changeBody(h: H, m: AppModel, only?: 'check') {
  const sample = isDemoPath(m.rootPath),
    locked = sample || !isIdle(m),
    agents = allAgents(m).filter(a => a.available),
    agent = m.selectedAgentId,
    probe = getProbe(m, agent),
    models = probe?.models ?? [],
    retry = maxTurnsOf(m) > 1;
  const command = h.input
    .class('rw-field')
    .attrs({
      'aria-label': 'Check command',
      placeholder: 'For example: npm test',
      autocomplete: 'off',
      spellcheck: 'false',
    })
    .disabled(sample || checkBusy(m))
    .value(m.verifyCmd ?? '')
    .on('input', e => M.SetVerifyCmd({ value: e.value }));
  return h.div.class('rw-set').children(
    !only &&
      field(
        h,
        'Agent',
        picker(
          h,
          'Agent',
          sample ? '' : agent,
          sample
            ? [{ id: '', name: 'Sample agent (recorded)' }]
            : [
                ...(!agent ? [{ id: '', name: 'Choose agent' }] : []),
                ...agents,
              ],
          value => M.SelectAgent({ id: value }),
          locked || !agents.length
        ),
        !sample &&
          button(h, 'Set up', M.OpenModal({ modal: 'acp' }), Settings2).attrs({
            'aria-label': 'Set up agents',
            title: 'Add, connect or remove local agents',
          })
      ),
    !only &&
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
          locked
        )
      ),
    field(
      h,
      'Check command',
      command,
      !sample &&
        link(h, 'Reset', M.ResetVerifyCmd(), checkBusy(m)).attr(
          'title',
          'Use the command found for this project'
        )
    ),
    !only &&
      toggle(h, 'Run the check', M.ToggleAutoVerify(), autoVerifyOn(m), locked),
    !only &&
      toggle(
        h,
        'Try again once if the check fails',
        M.SetMaxTurns({ value: retry ? 1 : 2 }),
        retry,
        locked || !autoVerifyOn(m)
      ),
    sample &&
      h.p
        .class('rw-set-note')
        .children('Sample: these are the recorded settings.')
  );
}
const changeMenu = (h: H, m: AppModel, text = 'Change…', only?: 'check') =>
  popover(
    h,
    m,
    'change',
    only ? 'Set a check command' : 'Change agent, model and check',
    null,
    () => changeBody(h, m, only),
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
  h.p.class('rw-goal-text').children(m.instructions || 'No goal yet.');

/** Legacy copy and paste. Off unless enabled in Settings. */
function legacy(h: H, m: AppModel) {
  const ready =
    isIdle(m) && !m.loading && !m.contextBusy && !m.contextPending && !m.review;
  return [
    goalField(h, m, ready ? M.CopyPrompt() : undefined),
    h.p
      .class('rw-plan')
      .children(
        'Legacy copy: the prompt goes to the clipboard and you paste the reply back. ',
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
    m.composerMode === 'edit' &&
      !m.review &&
      h.div.class('rw-paste').children(
        h.label.attr('for', 'legacy-reply').children('Paste the reply'),
        h.textarea
          .id('legacy-reply')
          .class('rw-field')
          .attrs({
            placeholder: 'Paste the full Markdown reply here…',
            spellcheck: 'false',
            rows: '4',
          })
          .value(m.legacy)
          .on('input', e => M.SetField({ field: 'legacy', value: e.value })),
        button(
          h,
          'Stage the change',
          M.StartReviewFromMarkdown({
            markdown: m.legacy,
            sourceModel: 'Clipboard',
          }),
          undefined,
          'outline',
          !isIdle(m) || !m.legacy.trim()
        )
      ),
  ];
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
            'Ask a question (no edits)',
            M.AskQuestion(),
            MessageCircleQuestion
          )
        : row(
            h,
            'Make a change (edits files)',
            M.SetTaskMode({ mode: 'single' }),
            Pencil
          ),
      !loop && row(h, 'Preview the prompt', M.PreviewPrompt(), Eye),
      m.legacyClipboardEnabled &&
        row(
          h,
          'Legacy copy and paste',
          M.SetTaskMode({ mode: 'clipboard' }),
          Clipboard
        )
    )
  );
  const hint = sample
    ? ''
    : ready.hint || (m.loading ? 'Loading the repository…' : '');
  return [
    goalField(h, m, canRun && !holder ? run.message : undefined),
    round?.status === 'applied' &&
      h.p
        .class('rw-last')
        .children(
          'Done. ' +
            plural(round.touchedFiles.length, 'file') +
            ' written, +' +
            round.addedLines +
            ' -' +
            round.removedLines +
            '.'
        ),
    h.p.class('rw-plan').children(planLine(m) + ' ', changeMenu(h, m)),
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
                  title: modKey('Enter') + ' in the goal',
                })
                .children(icon(h, Play), run.label, key(h, modKey('↵'))),
              more
            )),
      !!hint &&
        h.span
          .class('rw-run-hint')
          .attrs({ 'data-state': ready.kind, role: 'status' })
          .children(hint)
    ),
    loop &&
      !sample &&
      h.p
        .class('rw-disclosure')
        .children(
          'Your agent reads the files the harness picks. The check runs on this machine.'
        ),
    !loop &&
      h.p
        .class('rw-disclosure')
        .children(
          plural(m.selectedFilePaths.length, 'file') + ' selected. ',
          link(h, 'Choose files', M.OpenModal({ modal: 'context' }))
        ),
  ];
}

function running(h: H, m: AppModel) {
  const run = m.runs[0],
    loop = closedLoop(m) || !!run?.harness,
    output = [m.single.thought, m.single.rawMarkdown]
      .map(text => text.trim())
      .filter(Boolean)
      .join('\n\n');
  return [
    goalText(h, m),
    loop
      ? steps(h, pipeline(m, 'Running'), 'list', m.single.elapsed)
      : h.p
          .class('rw-working')
          .attr('role', 'status')
          .children(
            'Your agent is answering',
            !!m.single.elapsed && ' · ' + clock(m.single.elapsed)
          ),
    loop &&
      !isDemoPath(m.rootPath) &&
      h.p
        .class('rw-note')
        .children(
          'The change is tried in your folder for the check, then put back.'
        ),
    !!output &&
      h.details.class('rw-more').children(h.summary('Details'), h.pre(output)),
    h.div
      .class('rw-task-actions')
      .children(
        button(
          h,
          'Cancel',
          run ? M.CancelAcpRun({ id: run.id }) : M.Menu({ menu: null }),
          CircleStop,
          'outline',
          !run
        ).attr('data-primary', 'true')
      ),
  ];
}

const toneIcons: Record<Tone, IconNode> = {
  success: CircleCheck,
  warning: CircleAlert,
  danger: CircleX,
  neutral: CircleDot,
};
function cardIcon(state: SheetState, tone: Tone) {
  if (state === 'Applied') return Check;
  if (state === 'NoChange') return CircleSlash;
  return toneIcons[tone];
}

/** The word after the check command. It reports what ran, nothing more. */
function checkWord(m: AppModel, state: SheetState, f: SheetFacts) {
  const recorded = f.sample ? ' (recorded)' : '';
  if (state === 'Applied' || state === 'Partial') {
    const later = m.review && reviewCheckStatus(m.review, checkBusy(m));
    if (later)
      return later.state === 'running'
        ? 'running…'
        : later.stale
          ? 'out of date'
          : later.state === 'passed'
            ? 'passed after applying'
            : later.state === 'failed'
              ? 'failed after applying'
              : 'no result';
    if (!f.checked) return 'not run';
    if (f.stale) return 'out of date';
    return (f.verified ? 'passed' : 'failed') + ' before applying' + recorded;
  }
  if (!f.checked) return 'not run';
  if (f.stale) return 'out of date';
  return (f.verified ? 'passed' : 'failed') + recorded;
}

function facts(h: H, m: AppModel, state: SheetState, f: SheetFacts) {
  const fact = (label: string, ...values: Kid[]) =>
    h.div.children(h.dt(label), h.dd.children(...values));
  const later = m.review?.check?.command;
  const command = (state === 'Applied' && later) || f.command;
  return h.dl
    .class('rw-facts')
    .children(
      fact(
        'Changed',
        h.span(plural(f.changed, 'file')),
        h.span
          .class('rw-mono')
          .children('+' + f.addedLines + ' -' + f.removedLines)
      ),
      fact(
        'Check',
        !!command && h.span.class('rw-mono').children(command),
        h.span(checkWord(m, state, f))
      ),
      f.tries > 0 &&
        fact('Tries', h.span(f.tries + ' of ' + Math.max(f.tries, f.maxTries)))
    );
}

function outcome(h: H, m: AppModel, state: SheetState) {
  const f = sheetFacts(m),
    tone = sheetTone(state, f),
    review = m.review,
    checking = checkBusy(m),
    busy = m.reviewBusy || checking,
    viewDiff = M.SetView({ view: 'review' }),
    accept = f.sample ? 'Simulate accept' : 'Accept',
    undo = f.sample ? 'Simulate undo' : 'Undo',
    hasCommand = !!((m.verifyCmd ?? '').trim() || f.command);
  const failedFiles =
    review?.changes
      .filter(c => c.status === 'error')
      .map(c => getOperationTargetPath(c.operation)) ?? [];
  const reason = review?.error || m.reviewError || '';
  const lines = f.diagnostic.split('\n'),
    head = lines.slice(0, 8).join('\n');
  const details = [m.harness?.diagnostic ?? '', m.single.rawMarkdown]
    .map(text => text.trim())
    .filter(Boolean)
    .join('\n\n');
  const blocker = state === 'Failed' ? holdingThread(m) : undefined;
  const staged = !!review && f.applied === 0;
  const discard = button(
    h,
    'Discard',
    M.FinishReview(),
    undefined,
    state === 'Ready' ? 'outline' : 'ghost',
    busy
  );
  const actions: Partial<Record<SheetState, () => Kid[]>> = {
    Ready: () => [
      primary(h, accept, M.ApplyAllChanges(), undefined, busy),
      discard,
      link(h, 'View diff', viewDiff),
    ],
    Unchecked: () => [
      primary(h, 'View diff', viewDiff),
      button(
        h,
        f.sample ? 'Simulate accept' : 'Accept without a check',
        M.ApplyAllChanges(),
        undefined,
        'outline',
        busy
      ),
      discard,
      hasCommand
        ? link(h, 'Check now', M.CheckAgain(), busy)
        : changeMenu(h, m, 'Set a check', 'check'),
    ],
    Stale: () => [
      primary(h, 'Check again', M.CheckAgain(), undefined, busy),
      button(h, 'View diff', viewDiff, undefined, 'outline'),
      discard,
    ],
    CheckFailed: () => [
      primary(h, 'View diff', viewDiff),
      button(h, 'Run again', M.RunAgain(), undefined, 'outline', busy),
      discard,
    ],
    Applied: () => [
      primary(h, 'Done', M.FinishReview(), undefined, busy),
      button(h, undo, M.ResetAllChanges(), undefined, 'outline', busy),
      button(h, 'Check again', M.CheckAgain(), undefined, 'ghost', busy),
      link(h, 'View diff', viewDiff),
    ],
    Partial: () => [
      primary(h, undo, M.ResetAllChanges(), undefined, busy),
      button(h, 'View diff', viewDiff, undefined, 'outline'),
    ],
    NoChange: () => [primary(h, 'Edit goal', M.EditGoal())],
    // A folder another task holds cannot take a second run. Point at it.
    Failed: () =>
      blocker
        ? [
            primary(h, 'Open that task', M.SelectThread({ id: blocker.id })),
            button(h, 'Edit goal', M.EditGoal(), undefined, 'outline'),
          ]
        : [primary(h, 'Run again', M.RunAgain()), changeMenu(h, m)],
  };
  return [
    goalText(h, m),
    !!review && steps(h, pipeline(m, state), 'row'),
    h.article
      .class('rw-card')
      .attrs({ 'data-tone': tone, 'aria-labelledby': 'outcome-title' })
      .children(
        h.div.class('rw-card-title').children(
          h.span
            .class('rw-card-icon')
            .attr('aria-hidden', 'true')
            .children(icon(h, cardIcon(state, tone), 16)),
          h.h2.id('outcome-title').children(sheetTitle(state, f))
        ),
        state === 'Unchecked' &&
          h.p.class('rw-card-sub').children(uncheckedReason(m)),
        // A failed Accept is rolled back. The card says why it is still here.
        staged &&
          !!reason &&
          h.p.class('rw-card-sub').attr('role', 'alert').children(reason),
        state === 'Partial' && [
          !!reason && h.p.class('rw-card-sub').children(reason),
          !!failedFiles.length &&
            h.ul
              .class('rw-card-files')
              .children(failedFiles.map(path => h.li.key(path).children(path))),
        ],
        !!review && facts(h, m, state, f),
        state === 'CheckFailed' &&
          !!f.diagnostic &&
          (lines.length > 8
            ? h.details
                .class('rw-diagnostic')
                .children(
                  h.summary.children(
                    h.pre(head),
                    h.span.class('rw-closed').children('Show all'),
                    h.span.class('rw-open').children('Show less')
                  ),
                  h.pre(f.diagnostic)
                )
            : h.div.class('rw-diagnostic').children(h.pre(f.diagnostic))),
        (state === 'NoChange' || state === 'Failed') &&
          !!details &&
          h.details
            .class('rw-more')
            .children(h.summary('Details'), h.pre(details)),
        checking &&
          h.p
            .class('rw-checking')
            .attr('role', 'status')
            .children(
              h.span('Running '),
              h.span.class('rw-mono').children(m.checkRun?.command ?? 'check'),
              h.span('… '),
              link(h, 'Stop', M.StopCheck()),
              link(h, 'Output', M.SetTerminalTab({ tab: 'check' }))
            ),
        !!review &&
          h.p
            .class('rw-note')
            .children(
              f.sample
                ? 'Sample: nothing is written. The buttons show the next step.'
                : staged
                  ? 'Your files are unchanged. Accept writes the change.'
                  : state === 'Applied'
                    ? 'Try it. Undo puts your files back exactly as they were. Done removes the undo copy.'
                    : 'Undo puts the written files back exactly as they were.'
            ),
        h.div.class('rw-card-actions').children(...(actions[state]?.() ?? []))
      ),
  ];
}

function answer(h: H, m: AppModel) {
  return [
    goalText(h, m),
    h.div
      .class('rw-answer')
      .attr('aria-label', 'Answer')
      .children(m.single.rawMarkdown.trim()),
    h.div
      .class('rw-task-actions')
      .children(
        primary(h, 'New task', M.NewThread()),
        button(h, 'Copy', M.CopyAnswer(), Clipboard, 'outline'),
        link(h, 'Edit question', M.EditGoal())
      ),
  ];
}

function history(h: H, m: AppModel) {
  const thread = activeThread(m);
  return [
    h.div
      .class('rw-task-actions')
      .children(
        button(
          h,
          'Back to task',
          M.Panel({ panel: 'compose' }),
          undefined,
          'outline'
        ),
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
              h.p(r.instructions || 'No goal yet'),
              r.touchedFiles.length > 0 &&
                h.small(
                  '+' +
                    r.addedLines +
                    ' -' +
                    r.removedLines +
                    ' · ' +
                    r.touchedFiles.join(', ')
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
            h.p(entry.instructions)
          )
      )
    ),
  ];
}

/** The task, as one sheet: goal, progress, outcome. */
export function TaskSheet(h: H, m: AppModel) {
  const state = sheetState(m),
    thread = activeThread(m),
    round = thread && activeRound(thread),
    clipboard = m.legacyClipboardEnabled && m.taskMode === 'clipboard',
    qa =
      typeof location !== 'undefined' &&
      isDemoPath(m.rootPath) &&
      new URLSearchParams(location.search).get('qa') === '1' &&
      state === 'Running';
  const body: Kid[] =
    m.panel === 'history'
      ? history(h, m)
      : state === 'Running'
        ? running(h, m)
        : state === 'Answer'
          ? answer(h, m)
          : state === 'Draft' || state === 'Held'
            ? clipboard
              ? legacy(h, m)
              : draft(h, m, state)
            : outcome(h, m, state);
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
            h.span.class('rw-round').children('Round ' + round!.number),
          qa && h.span.class('rw-round rw-qa').children('QA fixture')
        ),
        ...body
      )
  );
}
