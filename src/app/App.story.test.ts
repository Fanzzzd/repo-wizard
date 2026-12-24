import { readdirSync, readFileSync } from 'node:fs';
import { assert, describe, it } from '@effect/vitest';
import { Effect, Schema, Stream } from 'effect';
import { HtmlPlay, HtmlLocator, HtmlScene } from 'effect/ui/html/testing';
import { Locator, TestHost } from 'effect/ui/testing';
import { afterEach, expect, vi } from 'vitest';
import {
  galleryStates,
  SAMPLE_RUN,
  SAMPLE_TASKS,
  verdictFixture,
} from '#lib/demo_workspace';
import * as api from '../services/tauriApi';
import { App, Observatory, reviewShortcut } from './App';
import { M, type AppModel, type Run } from './types';
import {
  idle,
  initialModel,
  isNativeFastAgent,
  pickDefaultModelId,
  project,
} from './state/domain';
import { localTree } from './state/threads';
import { projectData, transition } from './state/AppStore';
import { trialIdle } from './state/acp';
import { sheetState } from './state/sheet';
import { verdictIds, verdictSentence } from './state/trial';
import { paletteChoice, paletteItems } from './components/CommandPalette';
import {
  RestoreSheet,
  TrackReview,
  TRUST_NOTICE,
} from './components/TaskSheet';
import { ResizePane } from './components/Splitter';
import { FocusCurrent, focusCurrent } from './components/ChangeNavigator';
import { sampleModel, stoppedTask, unchangedAttempt } from './testing';
import type {
  AcpDiscoveredAgent,
  AcpProbeResult,
  TrialFile,
  TrialReceipt,
  VerdictId,
} from '../types';

const probe: AcpProbeResult = {
  ok: true,
  agentName: 'OpenCode',
  protocolVersion: 1,
  currentModel: 'mlx-local/default',
  models: [
    { id: 'mlx-local/default', name: 'Local' },
    { id: 'hosted/other', name: 'Other' },
    { id: 'hosted/flash', name: 'DeepSeek V4.1 Flash' },
    { id: 'hosted/pickle', name: 'Big Pickle' },
  ],
};
const native: AcpDiscoveredAgent = {
  id: 'native',
  name: 'OpenCode',
  source: 'builtin',
  command: '/bin/opencode',
  args: ['acp'],
  note: '',
  available: true,
};

/**
 * One rendered model. These scenes assert what is on screen, so the editor,
 * splitter and focus mounts stay unacknowledged.
 */
const show = (model: AppModel) => HtmlScene.start(Observatory, {}).given(model);
const primary = Locator.attr('data-primary', 'true');
const card = Locator.className('rw-card');
const sheet = Locator.className('rw-task-sheet');
const title = Locator.attr('id', 'outcome-title');
const [HERO, SHIPPING, DECIMALS, EMPTY_CART] = SAMPLE_TASKS;
const button = (name: string) => HtmlLocator.role('button', { name });
const action = (id: string) =>
  Locator.and(Locator.tag('button'), Locator.attr('data-action', id));
type Shown = {
  tag?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  children?: readonly Shown[];
};
/** The text a reader sees under one element. */
const textOf = (node: Shown): string =>
  node.tag ? (node.children ?? []).map(textOf).join('') : (node.text ?? '');
const screenText = (scene: ReturnType<typeof show>) =>
  textOf(scene.get(Locator.className('rw-shell')) as Shown);
const tick = (ms = 25) =>
  Effect.promise(() => new Promise<void>(resolve => setTimeout(resolve, ms)));
const step = (state: AppModel, ...messages: (typeof M.Type)[]) =>
  messages.reduce((m, msg) => transition(m, msg).model, state);

/** A connected desktop folder with a goal typed in and its trust notice acknowledged. */
function armed(): AppModel {
  return {
    ...initialModel(),
    rootPath: '/repo',
    instructions: 'fix the flaky cache',
    verifyCmd: 'pnpm test',
    agents: [native],
    probes: [[native.id, probe]],
    selectedAgentId: native.id,
    selectedModelId: pickDefaultModelId(probe),
    trusted: ['/repo'],
  };
}
/** The same folder with a run in flight. */
function running(m: AppModel = armed()) {
  const model = step(m, M.RunAcpSingle());
  assert.strictEqual(model.runs.length, 1);
  return { model, run: model.runs[0] as Run };
}
/** A receipt as the engine returns it: the sample's facts under a real run id. */
const receipt = (
  id: VerdictId,
  facts: Partial<TrialReceipt> = {}
): TrialReceipt => ({
  ...verdictFixture(id).receipt,
  run_id: 'trial-1',
  ...facts,
});
const files = (id: VerdictId): TrialFile[] => [...verdictFixture(id).files];
/** A finished desktop run with this verdict on the card. */
function withVerdict(
  id: VerdictId,
  facts: Partial<TrialReceipt> = {},
  changed: TrialFile[] = files(id)
) {
  const { model, run } = running();
  return step(
    model,
    M.TrialDone({
      id: run.id,
      frame: { ...idle, rawMarkdown: 'Added the discount.' },
      receipt: receipt(id, facts),
      files: changed,
      error: null,
    })
  );
}
/** The gallery state a deterministic URL opens. */
const gallery = (state: (typeof galleryStates)[number]) =>
  sampleModel({ state });

const reset = () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
};

describe('State gallery', () => {
  afterEach(reset);
  type Gallery = (typeof galleryStates)[number];
  /** Gallery state, sheet state, and the one primary button it shows. */
  const rows: [Gallery, string, string | RegExp][] = [
    ['draft', 'Draft', /^Run/],
    ['running', 'Running', 'Stop'],
    ['passed', 'Result', 'Accept 2 files'],
    ['passed_protected', 'Result', 'View diff'],
    ['no_tests_ran', 'Result', 'View diff'],
    ['non_test_check', 'Result', 'View diff'],
    ['not_checked', 'Result', 'View diff'],
    ['check_failed', 'Result', 'View diff'],
    ['check_not_run', 'Result', 'View diff'],
    ['stale', 'Result', 'Run again'],
    ['no_change', 'Result', 'Run'],
    ['run_stopped', 'Result', 'Run again'],
    ['refused', 'Result', 'Run'],
    ['applied', 'Result', 'View written files'],
    ['diff', 'Result', 'Accept 4 files'],
    ['steps3', 'Result', 'Accept 4 files'],
    ['followup_running', 'Running', 'Stop'],
    ['viewing_earlier', 'Result', 'Back to step 3'],
    ['set_aside', 'Result', 'Accept 3 files'],
    ['applied_continue', 'Result', 'View written files'],
    ['draft_pending', 'Result', 'Run'],
    ['partial', 'Result', 'View written files'],
    ['steering', 'Running', 'Stop and retry'],
  ];
  const live = Locator.attr('id', 'verdict-live');
  const off = (scene: ReturnType<typeof show>, locator: Locator.Locator) =>
    scene.all(locator).filter(node => 'disabled' in (node.attrs ?? {}));

  it('covers every gallery state and every verdict the engine can return', () => {
    expect(rows.map(([state]) => state)).toEqual([...galleryStates]);
    expect(
      galleryStates.filter(s => verdictIds.includes(s as VerdictId))
    ).toEqual([...verdictIds]);
    expect(verdictIds).toHaveLength(12);
  });

  it.each(rows)(
    'shows exactly one primary button in %s',
    (state, name, label) => {
      const model = gallery(state);
      assert.strictEqual(sheetState(model), name);
      const scene = show(model);
      scene.expect(primary).toHaveCount(1);
      scene.expect(primary).toHaveText(label);
      // The primary action is never a dead end.
      expect(off(scene, primary)).toEqual([]);
      if (state !== 'diff')
        scene.expect(sheet).toHaveAttribute('data-state', name);
    }
  );

  it.each([...verdictIds])(
    'words %s with the engine sentence and announces it politely',
    id => {
      const model = gallery(id);
      const r = model.review!.receipt;
      const scene = show(model);
      scene.expect(title).toHaveText(r.verdict_sentence);
      scene.expect(card).toHaveAttributes({
        'data-verdict': id,
        'aria-labelledby': 'outcome-title',
      });
      scene.expect(live).toHaveAttributes({
        role: 'status',
        'aria-live': 'polite',
        'aria-atomic': 'true',
      });
      scene.expect(live).toHaveText(r.verdict_sentence);
    }
  );

  it('uses the exact sentences of the engine for all twelve verdicts', () => {
    const shown = Object.fromEntries(
      verdictIds.map(id => [id, gallery(id).review!.receipt.verdict_sentence])
    );
    expect(shown).toEqual({
      passed: 'The check passed in a fresh copy.',
      passed_protected:
        'The check passed with protected edits to package.json.',
      no_tests_ran: 'The check finished without running any tests.',
      non_test_check:
        'The type check finished without confirming any tests ran.',
      not_checked: 'No check ran.',
      check_failed: 'The check failed.',
      check_not_run:
        'The check could not run. The check command was not found.',
      stale: 'The folder changed. Review src/cart.js and run again.',
      no_change: 'The agent made no changes.',
      run_stopped: 'Run stopped. You stopped the run.',
      refused:
        'Cannot import this change. It replaces src/cart.js with a symlink.',
      applied: 'Applied 2 files. Undo is available.',
    });
    expect(verdictSentence('applied', { count: 1 })).toBe(
      'Applied 1 file. Undo is available.'
    );
    expect(verdictSentence('applied', { count: 1, partial: true })).toBe(
      'Applied 1 file without checking this subset. Undo is available.'
    );
  });

  it('keeps emerald for a passed check and for an applied change that passed', () => {
    for (const id of verdictIds) {
      const scene = show(gallery(id));
      const green = id === 'passed' || id === 'applied';
      scene
        .expect(Locator.and(card, Locator.attr('data-tone', 'success')))
        .toHaveCount(green ? 1 : 0);
      expect(gallery(id).review!.receipt.green, id).toBe(green);
    }
    // One file of two was never checked by itself: applied, without green.
    const partial = step(
      gallery('diff'),
      M.AcceptFile({ path: 'src/cart.js' }),
      M.Confirm()
    );
    const scene = show(partial);
    scene.expect(card).toHaveAttributes({
      'data-verdict': 'applied',
      'data-tone': 'warning',
    });
    scene
      .expect(title)
      .toHaveText(
        'Applied 1 file without checking this subset. Undo is available.'
      );
    scene.expect(card).toHaveText(/Before Accept: No check ran\./);
    // A change accepted although its check failed keeps saying so.
    const forced = step(gallery('check_failed'), M.AcceptTrial(), M.Confirm());
    const kept = show(forced);
    kept.expect(card).toHaveAttribute('data-tone', 'warning');
    kept.expect(card).toHaveText(/Before Accept: The check failed\./);
    // The diff shows the same tone as the card.
    show(gallery('diff'))
      .expect(Locator.className('rw-verified'))
      .toHaveCount(1);
    show({ ...gallery('check_failed'), view: 'review' })
      .expect(Locator.className('rw-verified'))
      .toHaveCount(0);
  });

  it('names what each non-green verdict rests on', () => {
    const protectedEdit = show(gallery('passed_protected'));
    protectedEdit
      .expect(Locator.className('rw-paths'))
      .toHaveText('Protected pathspackage.json');
    const stale = show(gallery('stale'));
    stale
      .expect(Locator.className('rw-paths'))
      .toHaveText('Changed in your foldersrc/cart.js');
    expect(textOf(stale.get(card) as Shown)).not.toContain('unchanged');
    stale.expect(primary).toHaveText('Run again');
    expect(screenText(stale)).toContain('Accept is disabled');
    expect(screenText(show(gallery('non_test_check')))).toContain('type check');
    const refused = show(gallery('refused'));
    refused
      .expect(Locator.className('rw-card'))
      .toHaveText(
        /Accept is disabled. It replaces src\/cart\.js with a symlink\./
      );
    refused.expect(primary).toHaveText('Run');
    // A failed check shows its first lines and keeps the full output one click away.
    const failed = show(gallery('check_failed'));
    failed
      .expect(Locator.className('rw-excerpt'))
      .toHaveText(/^not ok 2 - cartTotal applies the discount/);
    failed.expect(Locator.text('Check output', { exact: true })).toHaveCount(1);
    show(gallery('check_not_run'))
      .expect(Locator.className('rw-excerpt'))
      .toHaveText('sh: npm: command not found');
    // No change and a stopped run offer nothing to accept or view.
    for (const id of ['no_change', 'run_stopped'] as const) {
      const scene = show(gallery(id));
      scene.expect(action('accept')).toHaveCount(0);
      scene.expect(action('view')).toHaveCount(0);
    }
  });

  it('gives every disabled control on a result a stated reason', () => {
    for (const state of galleryStates) {
      const scene = show(gallery(state));
      for (const node of off(scene, Locator.tag('button'))) {
        const why = node.attrs?.['aria-describedby'],
          tip = node.attrs?.title;
        expect(
          why || tip,
          state + ' ' + JSON.stringify(node.attrs)
        ).toBeTruthy();
        if (why)
          expect(
            textOf(scene.get(Locator.attr('id', String(why))) as Shown),
            state + ' #' + why
          ).toMatch(/\w+ is off\. \w/);
      }
    }
  });

  it('labels the recorded run and the example states apart, and never as a real run', () => {
    expect(screenText(show(gallery('steps3')))).toContain('in-memory replay');
    for (const id of verdictIds.filter(v => v !== 'passed' && v !== 'applied'))
      expect(screenText(show(gallery(id)))).toContain('Example state');
    for (const state of galleryStates) {
      const scene = show(gallery(state));
      scene
        .expect(Locator.className('rw-sample'))
        .toHaveText('Sample · nothing runs here');
      // No control pretends: the labels are the real ones.
      expect(screenText(scene), state).not.toContain('Simulate');
    }
    expect(screenText(show(gallery('steps3')))).toContain('9 tests · exit 0');
    show(gallery('diff'))
      .expect(Locator.className('rw-check-line'))
      .toHaveText('Sample · recorded: The check passed in a fresh copy.');
  });

  it('keeps the receipt behind a disclosure with the diff hash and file hashes', () => {
    const model = gallery('passed'),
      r = model.review!.receipt;
    const scene = show(model);
    const details = Locator.className('rw-receipt');
    scene.expect(details).toHaveCount(1);
    expect(scene.get(details).tag).toBe('details');
    expect(scene.get(details).attrs?.open).toBeUndefined();
    scene
      .expect(details)
      .toHaveText(
        new RegExp(
          '^Receipt.*Run' +
            r.run_id +
            '.*Diffsha256 ' +
            r.diff_sha256 +
            '.*Env' +
            r.env +
            '.*Check' +
            SAMPLE_RUN.check.command +
            '.*Sourcedetected.*Classtests'
        )
      );
    scene
      .expect(Locator.inside(details, Locator.tag('li')))
      .toHaveCount(SAMPLE_RUN.files_changed);
    expect(r.diff_sha256).toBe(SAMPLE_RUN.diff_sha256);
  });

  it('shows the pinned check and tries before Run, and the same plan while it runs', () => {
    const draft = show(gallery('draft'));
    draft
      .expect(Locator.className('rw-pinned'))
      .toHaveText(/Checknpm testtests, in a second fresh copy.*Triesup to 2/);
    draft
      .expect(Locator.className('rw-plan'))
      .toHaveText(
        /works in a private copy of this folder\. Then npm test runs in a second fresh copy\./
      );
    draft.expect(Locator.className('rw-steps')).toHaveCount(0);
    const busy = show(gallery('running'));
    busy
      .expect(Locator.className('rw-working'))
      .toHaveText('Check in a fresh copy.');
    // No result is announced before there is one.
    busy.expect(live).toHaveText('');
    draft.expect(live).toHaveText('');
  });
});

describe('Trial run on the desktop', () => {
  afterEach(reset);

  it('asks for the folder before its first agent run and says what a trial copy is not', () => {
    const untrusted = { ...armed(), trusted: [], setupCommand: 'pnpm install' };
    const pressed = transition(untrusted, M.RunAcpSingle());
    assert.deepEqual(
      pressed.jobs.map(job => job.name),
      ['CheckTrust']
    );
    const asked = step(
      pressed.model,
      M.TrustChecked({
        rootPath: '/repo',
        trusted: false,
        notice: TRUST_NOTICE,
        run: true,
      })
    );
    assert.isEmpty(asked.runs);
    const scene = show(asked);
    scene.expect(sheet).toHaveAttribute('data-state', 'Trust');
    scene
      .expect(Locator.attr('id', 'trust-title'))
      .toHaveText('Run an agent in this folder?');
    scene.expect(Locator.attr('id', 'trust-notice')).toHaveText(TRUST_NOTICE);
    expect(TRUST_NOTICE).toBe(
      'A trial copy is not a sandbox. Agent, setup and check commands run with your OS permissions. They can affect things outside this folder. Undo cannot reverse those effects.'
    );
    // The folder and every command that will run are named before the answer.
    scene
      .expect(Locator.className('rw-trust'))
      .toHaveText(/Folder\/repoRunsyour agentpnpm installpnpm test/);
    scene
      .expect(Locator.className('rw-trust'))
      .toHaveText(
        /You are asked once per folder\. Nothing has started and your folder is unchanged\./
      );
    scene.expect(primary).toHaveCount(1);
    scene.expect(primary).toHaveText('Trust this folder and run');
    scene.expect(primary).toHaveAttribute('aria-describedby', 'trust-notice');
    scene.expect(button('Not now')).toHaveCount(1);
    // Not now starts nothing and returns to the goal.
    const declined = step(asked, M.DeclineTrust());
    assert.isEmpty(declined.runs);
    show(declined).expect(sheet).toHaveAttribute('data-state', 'Draft');
    // The answer is kept: a trusted folder runs without asking.
    assert.strictEqual(running().model.trustPrompt ?? null, null);
  });

  it('shows both timeout fields, the edited plan and the limits saved on the receipt', () => {
    const task = { ...armed(), agentTimeoutSecs: 18, checkTimeoutSecs: 27 };
    const settings = show({ ...task, menu: 'change' });
    for (const label of ['Agent timeout (s)', 'Check timeout (s)']) {
      settings
        .expect(Locator.attr('aria-label', label))
        .toHaveAttributes({ type: 'number', min: '1', max: '86400' });
    }
    show(task)
      .expect(Locator.className('rw-pinned'))
      .toHaveText(/Agent 18 s · Setup and check 27 s each/);
    show(
      withVerdict('passed', { agent_timeout_secs: 13, check_timeout_secs: 25 })
    )
      .expect(Locator.className('rw-receipt'))
      .toHaveText(/Agent 13 s · Setup and check 25 s each/);
  });

  it('shows the pinned check, the setup command and the copy steps before Run', () => {
    const scene = show({
      ...armed(),
      setupCommand: 'pnpm install',
      detected: { command: 'cargo test', class: 'tests' },
    });
    scene.expect(Locator.className('rw-pinned')).toHaveText(
      // A typed command passes or fails by its exit code, and the plan says so.
      'Checkpnpm testexit code only, in a second fresh copySetuppnpm installbefore the checkTimeoutsAgent 900 s · Setup and check 600 s eachTriesup to 2'
    );
    // With the check off the plan says so and nothing is pinned.
    const offScene = show(step(armed(), M.ToggleAutoVerify()));
    offScene
      .expect(Locator.className('rw-plan'))
      .toHaveText(/The check is off, so the result will say no check ran\./);
    offScene.expect(Locator.className('rw-pinned')).toHaveText(/Checkoff/);
    // Without a typed command the detected one is shown.
    show({
      ...armed(),
      verifyCmd: '',
      detected: { command: 'cargo test', class: 'tests' },
    })
      .expect(Locator.className('rw-pinned'))
      .toHaveText(/Checkcargo test/);
  });

  it('shows live progress, one permission prompt at a time, and a Stop that waits for the engine', () => {
    const { model, run } = running();
    const progressing = step(
      model,
      M.TrialProgressed({
        id: run.id,
        progress: {
          ...trialIdle(),
          pinned: { command: 'pnpm test', class: 'tests' },
          steps: ['Preparing a private copy.', 'Agent attempt 1.'],
        },
      }),
      M.AcpChunk({
        id: run.id,
        frame: {
          ...idle,
          rawMarkdown: 'Reading cart.js',
          streamStatus: 'Agent attempt 1.',
          elapsed: 4,
        },
      })
    );
    const scene = show(progressing);
    scene.expect(sheet).toHaveAttribute('data-state', 'Running');
    scene
      .expect(Locator.className('rw-working'))
      .toHaveText('Agent attempt 1.');
    scene
      .expect(Locator.className('rw-agent-says'))
      .toHaveText(/Agent says.*Reading cart.js/);
    scene.expect(primary).toHaveCount(1);
    scene.expect(primary).toHaveText('Stop');
    scene.expect(Locator.className('rw-permission')).toHaveCount(0);

    const asked = step(
      progressing,
      M.PermissionAsked({
        id: run.id,
        requestId: 'p1',
        title: 'Write src/cart.js',
      }),
      M.PermissionAsked({ id: run.id, requestId: 'p2', title: 'Run pnpm test' })
    );
    const prompt = show(asked);
    const panel = Locator.className('rw-permission');
    prompt.expect(panel).toHaveCount(1);
    prompt
      .expect(Locator.attr('id', 'permission-title'))
      .toHaveText('The agent asks to use a tool');
    prompt
      .expect(Locator.attr('id', 'permission-what'))
      .toHaveText('Write src/cart.js');
    prompt
      .expect(panel)
      .toHaveText(
        /It names no path outside the trial copy\. The tool still runs with your OS permissions\. 1 more request waiting\./
      );
    for (const label of ['Allow once', 'Deny'])
      prompt
        .expect(Locator.inside(panel, button(label)))
        .toHaveAttribute('aria-describedby', 'permission-what');
    // Stop stays the one primary action while a prompt waits.
    prompt.expect(primary).toHaveCount(1);
    prompt.expect(primary).toHaveText('Stop');
    const allowed = transition(asked, M.AnswerPermission({ allow: true }));
    assert.deepEqual(
      allowed.jobs.map(job => job.name),
      ['AnswerPermission']
    );
    show(allowed.model)
      .expect(Locator.attr('id', 'permission-what'))
      .toHaveText('Run pnpm test');

    const stopping = transition(asked, M.CancelAcpRun({ id: run.id }));
    assert.deepEqual(
      stopping.jobs.map(job => job.name),
      ['AnswerPermission', 'AnswerPermission', 'CancelAcpRun']
    );
    const waiting = show(stopping.model);
    waiting.expect(panel).toHaveCount(0);
    waiting.expect(primary).toHaveText('Stopping…');
    waiting.expect(primary).toBeDisabled();
    waiting
      .expect(primary)
      .toHaveAttribute('title', 'Waiting for the engine to remove the copies.');
    waiting.expect(Locator.className('rw-working')).toHaveText('Stopping…');
    // The engine's receipt ends the run. The folder was never touched.
    const stopped = step(
      stopping.model,
      M.TrialDone({
        id: run.id,
        frame: idle,
        receipt: receipt('run_stopped'),
        files: [],
        error: null,
      })
    );
    const done = show(stopped);
    done.expect(title).toHaveText('Run stopped. You stopped the run.');
    done.expect(primary).toHaveText('Run again');
    expect(screenText(done)).toContain('Run again');
  });
  it('keeps agent text inside Agent says throughout a run and on its receipt', () => {
    const nonce = 'stubNonce_3a7b4';
    const { model, run } = running();
    const live = step(
      model,
      M.AcpChunk({ id: run.id, frame: { ...idle, rawMarkdown: nonce } })
    );
    const finished = step(
      live,
      M.TrialDone({
        id: run.id,
        frame: { ...idle, rawMarkdown: nonce },
        receipt: receipt('passed'),
        files: files('passed'),
        error: null,
      })
    );
    for (const m of [live, finished]) {
      const scene = show(m);
      const output = scene.get(Locator.className('rw-agent-says')) as Shown;
      expect(textOf(output)).toContain(nonce);
      expect(screenText(scene).split(nonce)).toHaveLength(2);
      expect(output.attrs?.['aria-label']).toBe('Agent says');
      expect(screenText(scene)).toContain('unverified agent output');
      scene.expect(Locator.attr('id', 'instructions')).toHaveCount(1);
    }
    show(finished).expect(title).toHaveText(verdictSentence('passed'));
  });
  it('tells the user what to run after Accept when a setup command was pinned', () => {
    const before = show(
      withVerdict('passed', { setup_command: 'pnpm install' })
    );
    before
      .expect(Locator.className('rw-setup'))
      .toHaveText(
        'After Accept run pnpm install in your folder. Repo Wizard ran it only in the copy.'
      );
    const after = show(
      withVerdict('applied', { setup_command: 'pnpm install' })
    );
    after
      .expect(Locator.className('rw-setup'))
      .toHaveText(
        'Now run pnpm install in your folder. Repo Wizard ran it only in the copy.'
      );
    after.expect(primary).toHaveText('View written files');
    show(withVerdict('passed'))
      .expect(Locator.className('rw-setup'))
      .toHaveCount(0);
  });

  it('reports failed starts and keeps the instruction editable', () => {
    const { model, run } = running();
    const error = 'Another session holds this folder: rw tui (pid 4242).';
    const failed = step(
      model,
      M.TrialDone({ id: run.id, frame: idle, receipt: null, files: [], error })
    );
    const scene = show(failed);
    scene.expect(sheet).toHaveAttribute('data-state', 'Failed');
    scene.expect(Locator.attr('role', 'alert')).toHaveText(error);
    scene.expect(Locator.attr('id', 'instructions')).toHaveValue(run.prompt);
    scene.expect(primary).toHaveText('Run');
  });
  it.each([
    ['check', ['alpha line', 'perm beta line']],
    ['retry', ['alpha line', 'perm beta line']],
    ['replay', ['1. alpha line', '2. perm beta line', 'final line']],
    ['follow-up', ['alpha line', 'perm beta line', 'final line']],
    ['missing', ['alpha line', 'perm beta line', 'final line']],
  ] as const)(
    'shows the submitted requests after a stopped %s attempt',
    (kind, expected) => {
      const task = stoppedTask(kind);
      const scene = show({
        ...withVerdict('run_stopped', { run_id: 'stopped-run' }),
        activeThreadId: task.id,
        task,
      });
      scene.expect(primary).toHaveText('Run again');
      const requested = scene.get(Locator.className('rw-requests')) as Shown;
      expect(
        requested.children?.filter(n => n.tag === 'p').map(textOf)
      ).toEqual(expected);
    }
  );

  it.each([
    ['retry', ['alpha line', 'perm beta line']],
    ['replay', ['1. alpha line', '2. perm beta line', 'final line']],
  ] as const)(
    'shows the original request once after an unchanged %s',
    (kind, expected) => {
      const task = unchangedAttempt(kind);
      const scene = show({
        ...withVerdict('no_change'),
        instructions: '',
        activeThreadId: task.id,
        task,
      });
      scene.expect(primary).toHaveText('Run again');
      const requested = scene.get(Locator.className('rw-requests')) as Shown;
      expect(
        requested.children?.filter(n => n.tag === 'p').map(textOf)
      ).toEqual(expected);
    }
  );

  it('shows the checked step once even when the session ended before a receipt was saved', () => {
    const task = stoppedTask('check');
    const model = {
      ...withVerdict('run_stopped'),
      task,
      activeThreadId: task.id,
      review: null,
    };
    const scene = show(model);
    scene.expect(primary).toHaveText('Run again');
    scene
      .expect(Locator.className('rw-run-hint'))
      .toHaveText('Run the check again on step 2.');
    const requested = scene.get(Locator.className('rw-requests')) as Shown;
    expect(requested.children?.filter(n => n.tag === 'p').map(textOf)).toEqual([
      'alpha line',
      'perm beta line',
    ]);
    expect(step(model, M.RunAgain()).runs[0]).toMatchObject({
      operation: 'check',
      source: '2',
    });
  });

  it('names the pending steps and the starting point of a stopped follow-up', () => {
    const task = stoppedTask('follow-up');
    const scene = show({
      ...withVerdict('run_stopped'),
      task,
      activeThreadId: task.id,
    });
    expect(screenText(scene)).toContain('2 steps pending');
    expect(screenText(scene)).not.toContain('0 files pending');
    scene
      .expect(Locator.className('rw-run-hint'))
      .toHaveText('Run again from step 2.');
  });

  it('replays the earlier requests before sending a draft after a second stop', () => {
    const draft = 'delta line';
    const task = { ...gallery('steps3').task!, root: '/repo' };
    const [alpha, beta, source] = task.steps;
    alpha.ask = 'alpha';
    beta.ask = 'beta';
    source.ask = 'gamma';
    const follow = running({
      ...armed(),
      activeThreadId: task.id,
      task,
      instructions: draft,
    });
    const stop = (model: AppModel, failed: typeof task) => {
      const id = model.runs[0].id;
      return step(
        model,
        M.CancelAcpRun({ id }),
        M.TrialDone({
          id,
          task: failed,
          receipt: receipt('run_stopped', { run_id: id }),
          frame: idle,
          files: [],
          error: null,
        })
      );
    };
    const attempt = {
      run_id: follow.run.id,
      verdict_id: 'run_stopped' as const,
      reason: 'Cancelled.',
      ask: draft,
      parent: source.id,
    };
    const stopped = stop(follow.model, { ...task, last_attempt: attempt });
    const stale = step(
      stopped,
      M.TaskLoaded({
        owner: task.id,
        task: stopped.task!,
        review: withVerdict('stale').review,
        viewing: null,
        marks: {},
        refresh: true,
      })
    );
    const replay = step(stale, M.RunAgain());
    expect(replay.instructions).toBe(draft);
    expect(replay.runs[0]).toMatchObject({
      operation: 'replay',
      source: source.id,
    });
    const failed = {
      ...source,
      id: '5',
      ordinal: 5,
      epoch: 1,
      parent: null,
      replay_of: source.id,
      replayed: ['1. alpha', '2. beta'],
      run_id: replay.runs[0].id,
      state: 'failed' as const,
    };
    const pending = stop(replay, {
      ...task,
      pointer: null,
      folder_line: { ...task.folder_line, epoch: 1 },
      steps: [...task.steps, failed],
      last_attempt: {
        ...attempt,
        parent: null,
        ask: source.ask,
        run_id: failed.run_id,
        replay_of: source.id,
      },
    });
    const goal = Locator.attr('id', 'instructions');
    const requests = (model: AppModel) => {
      const block = show(model).get(Locator.className('rw-requests')) as Shown;
      return block.children?.filter(n => n.tag === 'p').map(textOf);
    };
    expect(requests(pending)).toEqual(['1. alpha', '2. beta', 'gamma']);
    const dock = () =>
      show(pending)
        .expectMount(ResizePane({ part: 'threads' }))
        .expectMount(RestoreSheet({}))
        .expectMount(TrackReview({}))
        .expectMount(FocusCurrent({ writeId: '', trusting: false }));
    const scene = dock();
    scene.expect(goal).toHaveValue(draft);
    scene.expect(primary).toHaveText('Run again');
    scene
      .expect(Locator.className('rw-run-hint'))
      .toHaveText('Replay step 3 first. Your draft stays here.');
    scene
      .keydown(goal, 'Enter')
      .expectIgnored()
      .expect(primary)
      .toHaveText('Run again');
    for (const started of [
      scene.click(primary),
      dock().keydown(goal, 'Enter', { meta: true }),
    ]) {
      started.expect(Locator.className('rw-activity-ask')).toHaveText('gamma');
      started.expect(goal).toHaveValue(draft);
    }
    const cleared = dock().type(goal, '');
    cleared.expect(primary).toHaveText('Run again');
    cleared.click(primary).expect(goal).toHaveValue('');

    const again = step(pending, M.RunAcpSingle());
    expect(again.runs[0]).toMatchObject({
      operation: 'replay',
      source: source.id,
      prompt: 'gamma',
    });
    expect(again.instructions).toBe(draft);
    const published = {
      ...failed,
      id: '6',
      ordinal: 6,
      state: 'published' as const,
      run_id: again.runs[0].id,
    };
    const done = step(
      again,
      M.TrialDone({
        id: published.run_id,
        task: {
          ...pending.task!,
          pointer: published.id,
          steps: [...pending.task!.steps, published],
          last_attempt: null,
        },
        receipt: receipt('passed', { run_id: published.run_id }),
        frame: idle,
        files: files('passed'),
        error: null,
      })
    );
    expect(requests(done)).toEqual(requests(pending));
    show(done)
      .expect(goal)
      .toHaveValue(draft)
      .expect(primary)
      .toHaveText('Run');
    expect(step(done, M.RunAcpSingle()).runs[0]).toMatchObject({
      operation: 'run',
      source: null,
      prompt: draft,
    });
  });

  it('hides Retry differently while viewing an earlier step', () => {
    const task = stoppedTask('missing');
    task.last_attempt = null;
    const model = { ...withVerdict('passed'), task, activeThreadId: task.id };
    expect(screenText(show(model))).toContain('Retry differently');
    show({ ...model, viewing: task.steps[0].id })
      .expect(button('Retry differently'))
      .toHaveCount(0);
  });

  it('keeps accepted history above the folder and out of replayed requests', () => {
    const sample = gallery('steps3');
    const task = sample.task!;
    const [accepted, pending, source] = task.steps;
    const replay = {
      ...source,
      id: '4',
      ordinal: 4,
      parent: accepted.id,
      epoch: 2,
      replayed: ['2. ' + pending.ask],
    };
    const scene = show({
      ...sample,
      task: {
        ...task,
        pointer: replay.id,
        folder_line: {
          ...task.folder_line,
          epoch: 2,
          context_head: accepted.id,
        },
        steps: [...task.steps, replay],
      },
    });
    const requested = textOf(
      scene.get(Locator.className('rw-requests')) as Shown
    );
    expect(requested).toContain(pending.ask);
    expect(requested).toContain(source.ask);
    expect(requested).not.toContain(accepted.ask);
    scene.expect(Locator.attr('data-place', 'folder')).toHaveCount(1);
  });

  it('points a held folder at the task that holds it', () => {
    const opened = transition(
      initialModel(),
      M.LoadedWorkspace({
        version: 0,
        rootPath: '/repo',
        tree: { name: 'repo', path: '/repo', isDirectory: true, children: [] },
        project,
        worktrees: [localTree('/repo')],
      })
    ).model;
    const { model: owner } = running({
      ...armed(),
      threads: opened.threads,
      activeThreadId: opened.activeThreadId,
      worktrees: opened.worktrees,
    });
    const second = step(owner, M.NewThread());
    assert.strictEqual(second.threads.length, 2);
    assert.strictEqual(sheetState(second), 'Held');
    const scene = show(second);
    const holder = second.threads.find(s => s.id !== second.activeThreadId)!;
    const message = holder.title + ' is working in this folder.';
    scene.expect(Locator.attr('id', 'prompt-status')).toHaveText(message);
    scene.expect(sheet).toHaveAttribute('data-state', 'Held');
    scene.expect(Locator.className('rw-held')).toHaveText(message);
    scene.expect(primary).toHaveCount(1);
    scene.expect(primary).toHaveText('Open that task');
    const run = transition(
      { ...second, instructions: 'second change' },
      M.RunAcpSingle()
    );
    assert.isEmpty(run.jobs);
    assert.strictEqual(run.toasts[0].title, message);
    const back = step(second, M.SelectThread({ id: holder.id }));
    assert.strictEqual(back.activeThreadId, holder.id);
    show(back).expect(sheet).toHaveAttribute('data-state', 'Running');
  });

  it('shows only the opened project after a switch: its steps, its controls and its name in the terminal', () => {
    const load = (
      from: AppModel,
      rootPath: string,
      saved: Parameters<typeof M.LoadedWorkspace>[0]['project'] = project,
      worktrees = [localTree(rootPath)]
    ) => {
      const opening = transition(from, M.OpenProject({ rootPath })).model;
      return transition(
        opening,
        M.LoadedWorkspace({
          version: opening.loadVersion,
          rootPath,
          tree: {
            name: 'repo',
            path: rootPath,
            isDirectory: true,
            children: [],
          },
          project: saved,
          worktrees,
        })
      ).model;
    };
    const rows = Locator.inside(
      Locator.className('rw-ladder-wide'),
      Locator.className('rw-step-row')
    );
    const view = (n: number) => Locator.attr('aria-label', 'View step ' + n);
    const where = Locator.className('rw-term-where');
    const current = Locator.and(
      Locator.className('rw-thread'),
      Locator.attr('aria-current', 'true')
    );
    // The first project is seventeen generations into a three-step task.
    const recorded = gallery('steps3');
    const first = load(initialModel(), '/h1');
    const deep = step(
      {
        ...first,
        terminalOpen: true,
        review: recorded.review,
        task: {
          ...recorded.task!,
          id: first.activeThreadId!,
          root: '/h1',
          generation: 17,
        },
      },
      M.ThreadClockTick()
    );
    const before = show(deep);
    before.expect(rows).toHaveCount(3);
    before
      .expect(Locator.inside(Locator.className('rw-ladder-wide'), view(1)))
      .toHaveCount(1);
    before.expect(button('Back one')).toHaveCount(1);
    before.expect(where).toHaveText('h1 · main');

    // A project that was never opened has no steps, and nothing to go back to.
    const second = load(deep, '/m2');
    const after = show(second);
    after.expect(Locator.className('rw-step-row')).toHaveCount(0);
    after.expect(button('Back one')).toHaveCount(0);
    after.expect(button('Redo')).toHaveCount(0);
    for (const n of [1, 2, 3]) after.expect(view(n)).toHaveCount(0);
    after.expect(sheet).toHaveAttribute('data-state', 'Draft');
    after.expect(where).toHaveText('m2 · main');
    assert.notInclude(screenText(after), recorded.task!.steps[0].ask);

    // Its own task arrives at generation 1 and takes the ladder.
    const own = gallery('passed');
    const loaded = step(
      second,
      M.TaskLoaded({
        owner: second.activeThreadId!,
        task: {
          ...own.task!,
          id: second.activeThreadId!,
          root: '/m2',
          generation: 1,
        },
        review: own.review,
        viewing: null,
        marks: {},
      })
    );
    assert.deepInclude(loaded.task, { root: '/m2', generation: 1 });
    const mine = show(loaded);
    mine.expect(rows).toHaveCount(1);
    mine.expect(button('Back one')).toHaveCount(1);
    mine.expect(where).toHaveText('m2 · main');

    // A task settled in a worktree that stays on disk was selected when the
    // project closed. The project reopens on the task the rail lists, and the
    // rail and the terminal name that one.
    const side = { ...localTree('/m2-side', 'dirty-worktree', true) };
    const trees = [localTree('/m2'), side];
    const home = second.activeThreadId!;
    const settled = step(
      { ...second, worktrees: trees },
      M.RenameThread({ id: home, title: 'one' }),
      M.NewThreadInWorktree({ worktreePath: side.path })
    );
    const away = settled.activeThreadId!;
    const closed = step(
      { ...settled, loading: false },
      M.SettleThread({ id: away, settled: true })
    );
    assert.strictEqual(closed.activeThreadId, away);
    const reopened = load(
      load(closed, '/h1'),
      '/m2',
      projectData(closed),
      trees
    );
    assert.strictEqual(reopened.activeThreadId, home);
    const again = show(reopened);
    again.expect(current).toHaveCount(1);
    again.expect(current).toHaveAttribute('aria-label', 'one');
    again.expect(where).toHaveText('m2 · main');
    again.expect(button('Settled (1)')).toHaveCount(1);
  });

  for (const archived of [false, true])
    it(`shows the same ladder and Undo after Cancel on an ${archived ? 'archived' : 'active'} task`, () => {
      const rootPath = '/shop',
        side = localTree('/shop-side', 'feature', true);
      const home = step(
        initialModel(),
        M.LoadedWorkspace({
          version: 0,
          rootPath,
          project,
          worktrees: [localTree(rootPath), side],
          tree: {
            name: 'shop',
            path: rootPath,
            isDirectory: true,
            children: [],
          },
        })
      );
      const checkout = step(
        home,
        M.NewThreadInWorktree({ worktreePath: side.path })
      );
      const id = checkout.activeThreadId!;
      const applied = sampleModel({ state: 'applied' });
      const task = { ...applied.task!, root: side.path, id };
      const written = step(
        { ...checkout, loading: false },
        M.TaskLoaded({
          owner: id,
          task,
          review: applied.review,
          viewing: null,
          marks: {},
        })
      );
      const before = show(written);
      const boundary = Locator.inside(
        Locator.className('rw-ladder-wide'),
        Locator.className('rw-folder-label')
      );
      const label = textOf(before.get(boundary) as Shown);
      expect(label).toContain('accepted');
      const start = archived
        ? step(
            written,
            M.SelectThread({ id: home.activeThreadId! }),
            M.ArchiveThread({ id, archived: true })
          )
        : written;
      for (const kind of ['dirty_worktree', 'standalone_pending'] as const) {
        const message =
          kind === 'dirty_worktree'
            ? 'Changed files would be lost.'
            : 'rw run abc is waiting for review.';
        const refused = step(
          { ...start, loading: false },
          M.DeleteThread({ id }),
          M.DeleteThread({ id, removeWorktree: true }),
          M.TaskDeletionResult({
            id,
            outcome: {
              status: 'refused',
              kind,
              message,
              can_force: true,
              reload_task: false,
            },
          })
        );
        const modal = show(refused);
        modal.expect(Locator.text(message)).toHaveCount(1);
        for (const name of ['Keep files on disk', 'Force remove', 'Cancel'])
          modal.expect(button(name)).toHaveCount(1);
        const cancel = step(refused, M.CloseModal());
        const ready = archived
          ? step(
              cancel,
              M.ArchiveThread({ id, archived: false }),
              M.SelectThread({ id })
            )
          : cancel;
        const after = show(ready);
        after.expect(boundary).toHaveText(label);
        for (const layout of ['rw-ladder-wide', 'rw-ladder-small'])
          after
            .expect(
              Locator.inside(Locator.className(layout), button('Undo write'))
            )
            .toHaveCount(1);
        expect(ready.task?.steps).toEqual(task.steps);
        expect(ready.review?.receipt.verdict_id).toBe('applied');
      }
    });

  /** One task on main in front and one alone in a managed checkout. */
  function sideTask() {
    const rootPath = '/shop',
      side = localTree('/shop-side', 'feature', true);
    const home = step(
      initialModel(),
      M.LoadedWorkspace({
        version: 0,
        rootPath,
        project,
        worktrees: [localTree(rootPath), side],
        tree: { name: 'shop', path: rootPath, isDirectory: true, children: [] },
      })
    );
    const checkout = step(
      home,
      M.NewThreadInWorktree({ worktreePath: side.path })
    );
    const id = checkout.activeThreadId!;
    const filed = step(
      { ...checkout, loading: false },
      M.SelectThread({ id: home.activeThreadId! }),
      M.ArchiveThread({ id, archived: true })
    );
    return { id, side, start: { ...filed, loading: false } };
  }

  it('wraps a refusal in the delete dialog between words and says it once', () => {
    const { id, start } = sideTask();
    const message =
      'Changed files would be lost in /shop-side/packages/storefront/src/checkout. Finish the review of this task.';
    const refusing = transition(
      step(
        start,
        M.DeleteThread({ id }),
        M.DeleteThread({ id, removeWorktree: true })
      ),
      M.TaskDeletionResult({
        id,
        outcome: {
          status: 'refused',
          kind: 'dirty_worktree',
          message,
          can_force: true,
          reload_task: false,
        },
      })
    );
    // The dialog carries the sentence, so no toast repeats it beside a later result.
    expect(refusing.toasts).toEqual([]);
    const modal = show(refusing.model);
    const warning = Locator.and(
      Locator.className('rw-warning'),
      Locator.attr('role', 'alert')
    );
    modal.expect(warning).toHaveCount(1);
    modal.expect(warning).toHaveText(message);
    const classes = (node: unknown) =>
      String((node as Shown).attrs?.class).split(' ');
    expect(classes(modal.get(warning))).toEqual(['rw-warning']);
    // The warning style breaks a long path anywhere and leaves words whole.
    const rule = /\.rw-warning \{([^}]*)\}/.exec(
      readFileSync('src/styles/changes.css', 'utf8')
    )![1];
    expect(rule).toContain('overflow-wrap: anywhere;');
    expect(rule).not.toContain('word-break');
    // The path under the title is one token and still breaks anywhere.
    const where = Locator.and(
      Locator.tag('small'),
      Locator.text('feature · /shop-side', { exact: true })
    );
    expect(classes(modal.get(where))).toContain('break-all');
  });

  it('opens a refused task on History with its set-aside step in view', () => {
    const { id, side, start } = sideTask();
    const refused = transition(
      step(
        start,
        M.DeleteThread({ id }),
        M.DeleteThread({ id, removeWorktree: false })
      ),
      M.TaskDeletionResult({
        id,
        outcome: {
          status: 'refused',
          kind: 'unseen_pending',
          message:
            'Finish the run or settle the change before deleting this task.',
          can_force: false,
          reload_task: true,
        },
      })
    );
    const sample = sampleModel({ state: 'passed' }).task!;
    const waiting = { ...sample.steps[0], ask: 'Round the cart total' };
    const task = {
      ...sample,
      id,
      root: side.path,
      generation: 8,
      pointer: null,
      displaced: waiting.id,
      steps: [waiting],
    };
    const opened = transition(
      refused.model,
      M.TaskLoaded({ owner: id, task, review: null, viewing: null, marks: {} })
    );
    expect(opened.toasts).toEqual([
      {
        title:
          'Review set-aside step "Round the cart total" in History, then delete again.',
        type: 'warning',
      },
    ]);
    const scene = show(opened.model);
    // No dialog is left to answer a second time.
    for (const name of ['Keep files on disk', 'Remove worktree'])
      scene.expect(button(name)).toHaveCount(0);
    const current = Locator.className('rw-current-sheet');
    for (const heading of ['History', 'Set aside'])
      scene
        .expect(Locator.inside(current, Locator.text(heading, { exact: true })))
        .toHaveCount(1);
    scene
      .expect(Locator.inside(current, Locator.className('rw-ask')))
      .toHaveText('Round the cart total');
    scene
      .expect(Locator.inside(current, button('View step ' + waiting.ordinal)))
      .toHaveCount(1);

    // From here the dialog deletes the task, with either choice.
    const asking = step(
      { ...opened.model, loading: false },
      M.DeleteThread({ id })
    );
    const dialog = show(asking);
    for (const name of ['Keep files on disk', 'Remove worktree'])
      dialog.expect(button(name)).toHaveCount(1);
    for (const removeWorktree of [false, true])
      expect(
        transition(asking, M.DeleteThread({ id, removeWorktree })).jobs.find(
          job => job.name === 'DeleteTask'
        )
      ).toMatchObject({ args: { generation: 8, removeWorktree } });
  });

  it('keeps removed history on main and explains why it cannot be resumed', () => {
    const rootPath = '/shop';
    const side = localTree('/shop-side', 'feature', true);
    const home = step(
      initialModel(),
      M.LoadedWorkspace({
        version: 0,
        rootPath,
        project,
        worktrees: [localTree(rootPath), side],
        tree: { name: 'shop', path: rootPath, isDirectory: true, children: [] },
      })
    );
    const checkout = step(
      home,
      M.NewThreadInWorktree({ worktreePath: side.path })
    );
    const id = checkout.activeThreadId!;
    const kept = step(
      { ...checkout, loading: false, terminalOpen: true },
      M.RenameThread({ id, title: 'Shipping' }),
      M.SettleThread({ id, settled: true }),
      M.WorktreeChecked({ id, worktreePath: side.path, clean: true }),
      M.CleanupWorktree({ id }),
      M.WorktreeRemoved({ id, keepTask: true })
    );
    const draft = step(
      { ...kept, loading: false },
      M.DeleteThread({ id: home.activeThreadId! }),
      M.TaskDeletionResult({
        id: home.activeThreadId!,
        outcome: { status: 'deleted', worktreeRemoved: false },
      }),
      M.ToggleSettled()
    );
    const rail = show(draft);
    const where = Locator.className('rw-term-where');
    rail.expect(where).toHaveText('shop · main');
    rail.expect(sheet).toHaveAttribute('data-state', 'Draft');
    rail
      .expect(
        Locator.inside(Locator.className('rw-side-head'), button('New task'))
      )
      .toHaveCount(1);
    const next = step(draft, M.NewThread());
    expect(next.activeThreadId).not.toBe(draft.activeThreadId);
    show(next).expect(where).toHaveText('shop · main');
    const manage = M.EditThread({ id });
    const menu = show(step(draft, manage));
    const archive = show(
      step(draft, M.ArchiveThread({ id, archived: true }), manage)
    );
    for (const [scene, label] of [
      [rail, 'Unsettle Shipping'],
      [menu, 'Unsettle task'],
      [archive, 'Unarchive task'],
    ] as const) {
      const attrs = scene.get(button(label)).attrs!;
      expect(attrs).toHaveProperty('disabled');
      expect(attrs.title).toMatch(/worktree was removed/);
      expect(attrs['aria-description']).toBe(attrs.title);
    }
  });

  it('says why an open task is out of reach once its worktree is gone, and still lets it go', () => {
    const rootPath = '/shop';
    const side = localTree('/shop-side', 'feature', true);
    const home = step(
      initialModel(),
      M.LoadedWorkspace({
        version: 0,
        rootPath,
        project,
        worktrees: [localTree(rootPath), side],
        tree: { name: 'shop', path: rootPath, isDirectory: true, children: [] },
      })
    );
    const checkout = step(
      home,
      M.NewThreadInWorktree({ worktreePath: side.path })
    );
    const id = checkout.activeThreadId!;
    // The checkout disappears outside the app with a result still unwritten.
    const pending = step(
      {
        ...checkout,
        loading: false,
        terminalOpen: true,
        review: withVerdict('passed').review,
      },
      M.RenameThread({ id, title: 'Shipping' })
    );
    const gone = step(
      pending,
      M.LoadedWorkspace({
        version: pending.loadVersion,
        rootPath: side.path,
        project: null,
        missing: true,
        worktrees: [localTree(rootPath)],
        tree: { name: '', path: side.path, isDirectory: true },
      })
    );
    expect(gone.activeThreadId).toBe(home.activeThreadId);
    const kept = gone.threads.find(s => s.id === id)!;
    expect(kept).toMatchObject({ settled: false, archived: false });
    expect(kept.review).not.toBeNull();
    show(gone)
      .expect(Locator.className('rw-term-where'))
      .toHaveText('shop · main');

    const open = { ...gone, loading: false };
    const menu = show(step(open, M.EditThread({ id })));
    menu
      .expect(
        Locator.text(
          'This worktree was removed. Restore it to resume the task.',
          { exact: true }
        )
      )
      .toHaveCount(1);
    expect(menu.get(button('Delete task')).attrs).not.toHaveProperty(
      'disabled'
    );
    const deleting = transition(open, M.DeleteThread({ id }));
    expect(deleting.toasts).toEqual([]);
    expect(deleting.jobs.map(job => job.name)).toEqual(['DeleteTask']);
    expect(deleting.model.threads).toContain(kept);
    const deleted = step(
      deleting.model,
      M.TaskDeletionResult({
        id,
        outcome: { status: 'deleted', worktreeRemoved: false },
      })
    );
    expect(deleted.threads.map(s => s.id)).toEqual([home.activeThreadId]);
    // A task whose folder is in place carries no such line.
    show(step({ ...checkout, loading: false }, M.EditThread({ id })))
      .expect(Locator.text('worktree was removed'))
      .toHaveCount(0);
  });

  it('offers the run settings behind Change and one extra way to run', () => {
    const settings = show({ ...armed(), menu: 'change' });
    settings
      .expect(Locator.className('rw-set'))
      .toHaveText(
        /Agent.*Model.*Check command.*Setup command \(optional\).*Run the check.*Try again once if the check fails.*Ask me before the agent uses a tool.*A request that names a path outside the trial copy is always denied\./
      );
    settings
      .expect(
        Locator.inside(
          Locator.className('rw-set'),
          Locator.attr('role', 'switch')
        )
      )
      .toHaveCount(3);
    settings
      .expect(Locator.attr('aria-label', 'Check command'))
      .toHaveValue('pnpm test');
    settings
      .expect(Locator.className('rw-set'))
      .toHaveText(
        /Setup runs before the check, in the fresh copy\. It needs a check\. After Accept you run it yourself in your folder\./
      );
    const more = show({ ...armed(), menu: 'run' });
    more.expect(Locator.text('Ask a question (no check)')).toHaveCount(1);
    more.expect(Locator.text('Legacy prompt copy')).toHaveCount(0);
    // No removed control comes back in any state.
    const banned = ['Compare', 'Patch Arena', 'Attach', 'Simulate', 'Tarot'];
    for (const model of [
      ...galleryStates.map(gallery),
      { ...gallery('passed'), rightRailOpen: true },
      { ...gallery('draft'), menu: 'change' as const },
      { ...gallery('draft'), menu: 'run' as const },
      armed(),
      withVerdict('passed'),
    ]) {
      const scene = show(model);
      for (const word of banned) expect(screenText(scene)).not.toContain(word);
      // A task is a sheet, not a chat.
      scene.expect(Locator.attr('role', 'log')).toHaveCount(0);
    }
  });
});

describe('Hostile text', () => {
  afterEach(reset);
  // Markup, links, bidi overrides and terminal control sequences from an
  // agent, a check or a file name. Every surface shows them as plain text
  // or drops them.
  const S = {
    script: '<script>alert(1)</script>',
    img: '<img src=x onerror=alert(1)>',
    link: '[click](javascript:alert(1)) ![pic](http://evil.test/x.png)',
    csi: '\x1b[2J\x1b[1;1H\x1b[?1049hGONE',
    osc: '\x1b]0;owned\x07\x1b]2;owned\x07\x1b]8;;http://evil.test\x07here\x1b]8;;\x07\x1b]52;c;aGk=\x07',
    strings: '\x1bPdcs\x1b\\\x1b_apc\x1b\\\x1b^pm\x1b\\\x1bXsos\x1b\\',
    c1: '\u009b31m\u0090q\u009c\u0085',
    overwrite: 'safe\rEVIL\b\b\x07',
  };
  const name = 'src/\u202Egpj.\u2066exe\u2069.js';
  const hostile = Object.values(S).join(' ');
  const facts: Partial<TrialReceipt> = {
    verdict_sentence: 'The check failed. ' + hostile,
    reason: hostile,
    refused_reason: hostile,
    check_command: 'npm test ' + S.osc + S.script,
    check_output: hostile + '\n\x1b[31mnot ok 1\x1b[0m ' + S.img,
    setup_command: 'npm ci ' + S.csi,
    stale_paths: [name, S.script],
    protected_edits: [name, S.link],
    agent_id: 'agent ' + S.osc,
    operations: [
      {
        ...verdictFixture('passed').receipt.operations[0],
        path: name,
      },
      verdictFixture('passed').receipt.operations[1],
    ],
  };
  const changed: TrialFile[] = [
    { path: name, before: 'old', after: S.script + S.img },
    files('passed')[1],
  ];
  const dirty = (base: AppModel): AppModel => ({
    ...base,
    instructions: 'Goal ' + hostile,

    review: base.review && {
      ...base.review,
      answer: 'Answer ' + hostile,
      error: 'Refused ' + hostile,
    },
  });
  const model = () => dirty(withVerdict('check_failed', facts, changed));

  type Node = Shown;
  /** Every string a screen holds: text nodes and attribute values. */
  function strings(node: Node, out: string[] = [], tags: string[] = []) {
    if (node.tag) tags.push(node.tag);
    else if (node.text) out.push(node.text);
    for (const value of Object.values(node.attrs ?? {}))
      if (typeof value === 'string') out.push(value);
    for (const child of node.children ?? []) strings(child, out, tags);
    return { out, tags };
  }
  // ESC, BEL, backspace, CR, C1 controls and the bidi controls.
  const control =
    /[\x00-\x08\x0b-\x1f\x7f\u0080-\u009f\u202a-\u202e\u2066-\u2069]/;
  function inertScreen(m: AppModel, where: string) {
    const scene = show(m);
    const root = scene.get(Locator.className('rw-shell')) as Node;
    const { out, tags } = strings(root);
    for (const text of out)
      expect(control.test(text), where + ': ' + JSON.stringify(text)).toBe(
        false
      );
    // No markup from the text became an element.
    expect(tags, where).not.toContain('script');
    expect(tags, where).not.toContain('iframe');
    for (const node of scene.all(Locator.tag('img')) as Node[])
      expect(Object.keys(node.attrs ?? {}), where).not.toContain('onerror');
    for (const node of scene.all(Locator.tag('a')) as Node[])
      expect(String(node.attrs?.href ?? ''), where).not.toMatch(
        /javascript:|evil\.test/
      );
    expect(JSON.stringify(out), where).not.toMatch(/owned|aGk=/);
    return { scene, text: out.join('\n') };
  }

  it('shows markup, links and control sequences as text on the result card', () => {
    const { scene, text } = inertScreen(model(), 'card');
    // Markup stays visible as the characters that were sent.
    expect(text).toContain(S.script);
    expect(text).toContain(S.img);
    expect(text).toContain(S.link);
    scene
      .expect(title)
      .toHaveText(/^The check failed\. <script>alert\(1\)<\/script>/);
    // The file name loses its direction overrides and keeps its letters.
    scene.expect(card).toHaveText(/src\/gpj\.exe\.js/);
    scene.expect(Locator.attr('role', 'alert')).toHaveText(/^Refused <script>/);
    scene.expect(Locator.className('rw-excerpt')).toHaveText(/<script>/);
    scene.expect(Locator.className('rw-setup')).toHaveText(/npm ci GONE/);
    scene
      .expect(
        Locator.inside(Locator.className('rw-receipt'), Locator.tag('li'))
      )
      .toHaveCount(2);
  });

  it('keeps the same text inert in every other state that shows it', () => {
    inertScreen({ ...model(), rightRailOpen: true }, 'files');
    inertScreen({ ...model(), view: 'review' }, 'diff');
    inertScreen({ ...model(), view: 'review', drawer: 'file' }, 'details');
    inertScreen(dirty(withVerdict('refused', facts, changed)), 'refused');
    inertScreen(dirty(withVerdict('stale', facts, changed)), 'stale');
    inertScreen(
      dirty(withVerdict('passed_protected', facts, changed)),
      'protected'
    );
    inertScreen(
      dirty(withVerdict('applied', { ...facts, partial: true }, changed)),
      'applied'
    );
    // A run in flight: the status line, the agent's words and a tool title.
    const { model: live, run } = running({
      ...armed(),
      instructions: 'Goal ' + hostile,
    });
    const busy = step(
      live,
      M.AcpChunk({
        id: run.id,
        frame: {
          rawMarkdown: 'Says ' + hostile,
          thought: 'Thinks ' + hostile,
          streamStatus: 'Status ' + hostile,
          elapsed: 1,
        },
      }),
      M.PermissionAsked({
        id: run.id,
        requestId: 'p1',
        title: 'Tool ' + hostile,
      })
    );
    const { scene } = inertScreen(busy, 'running');
    scene
      .expect(Locator.attr('id', 'permission-what'))
      .toHaveText(/^Tool <script>alert\(1\)<\/script>/);
    scene
      .expect(Locator.className('rw-working'))
      .toHaveText(/^Status <script>/);
    // A run that could not start, and the trust notice.
    inertScreen(
      { ...armed(), reviewError: 'Failed ' + hostile + '\nmore' },
      'failed'
    );
    inertScreen(
      {
        ...armed(),
        trusted: [],
        trustPrompt: '/repo',
        trustNotice: 'Notice ' + hostile,
        setupCommand: 'npm ci ' + S.osc,
        verifyCmd: 'npm test ' + S.csi,
      },
      'trust'
    );
  });

  it('keeps engine sentences inert in toasts', () => {
    const { model: live, run } = running();
    const failed = transition(
      live,
      M.TrialDone({
        id: run.id,
        frame: idle,
        receipt: null,
        files: [],
        error: 'Failed ' + hostile,
      })
    );
    const verdictRun = transition(
      live,
      M.TrialDone({
        id: run.id,
        frame: idle,
        receipt: receipt('check_failed', facts),
        files: changed,
        error: null,
      })
    );
    const refusedWrite = transition(
      withVerdict('passed'),
      M.Failed({ scope: 'trial', error: 'Refused ' + hostile })
    );
    const blocked = transition(
      withVerdict('refused', facts, changed),
      M.AcceptTrial()
    );
    for (const t of [failed, verdictRun, refusedWrite, blocked]) {
      expect(t.toasts.length).toBeGreaterThan(0);
      for (const toast of t.toasts)
        expect(control.test(toast.title), JSON.stringify(toast.title)).toBe(
          false
        );
    }
  });

  it.each(['', '  \n\t'])(
    'retains the command and exit status of a silent check (%j)',
    check_output => {
      const m = withVerdict('passed', {
        check_command: 'make test',
        check_output,
        exit_code: 0,
      });
      show({ ...m, terminalOpen: true, terminalTab: 'check' })
        .expect(Locator.className('rw-term-plain'))
        .toHaveText('$ make test No output produced. exit 0');
    }
  );

  it('shows recorded check output in the Check tab as plain text', () => {
    const m = { ...model(), terminalOpen: true, terminalTab: 'check' as const };
    const { scene } = inertScreen(m, 'check tab');
    const plain = Locator.className('rw-term-plain');
    scene.expect(plain).toHaveCount(1);
    expect(scene.get(plain).tag).toBe('pre');
    scene.expect(plain).toHaveAttribute('aria-label', 'Check output');
    scene
      .expect(plain)
      .toHaveText(/^\$ npm test here<script>alert\(1\)<\/script> /);
    // A carriage return cannot overwrite what was printed before it.
    scene.expect(plain).toHaveText(/ safeEVIL /);
    scene
      .expect(plain)
      .toHaveText(/not ok 1 <img src=x onerror=alert\(1\)> exit 1$/);
    // The plain transcript has no terminal to escape from and no child markup.
    expect(
      (scene.get(plain) as Node).children?.every(child => !child.tag)
    ).toBe(true);
    // Without a recorded check the tab says so.
    show({ ...armed(), terminalOpen: true, terminalTab: 'check' })
      .expect(Locator.className('rw-term-note'))
      .toHaveText('Check output appears here when a check runs.');
  });
});

describe('Sample honesty', () => {
  afterEach(reset);
  it('replays only recorded instructions, including exact deltas and receipts', () => {
    const run = vi.spyOn(api, 'taskRunStep'),
      write = vi.spyOn(api, 'taskAccept');
    let m = gallery('draft');
    for (const [i, r] of m.recordings!.entries()) {
      m = step({ ...m, instructions: r.ask! }, M.RunAcpSingle());
      expect(m.review?.receipt).toEqual(r.receipt);
      expect(m.review?.receipt.tests_run).toBe(5 + i * 2);
      expect(m.instructions).toBe('');
    }
    const scene = show(m);
    expect(screenText(scene)).toContain(
      '4 files · +34 -1this step 2 files · +18 -1'
    );
    for (const text of ['steps 1 3', 'steps 1 2', 'step 2', 'step 3'])
      expect(screenText(scene)).toContain(text);
    const other = transition(
      { ...m, instructions: 'invent' },
      M.RunAcpSingle()
    );
    expect(other.toasts[0].title).toContain('desktop app');
    expect(other.model.instructions).toBe('invent');
    const written = step(m, M.AcceptTrial());
    expect(written.task?.folder_line.file_count).toBe(4);
    expect(step(written, M.UndoTrial()).review).toBeNull();
    expect(run).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });
  it('names what was sent while a step ran in that step of the ladder', () => {
    const m = gallery('viewing_earlier');
    const task = m.task!;
    const steered = task.steps[1];
    const label = steered.ask + ' + round the totals + keep the tax line';
    expect(screenText(show(m))).not.toContain(steered.ask + ' + ');
    const scene = show({
      ...m,
      task: {
        ...task,
        steps: task.steps.map(s =>
          s.id === steered.id
            ? { ...s, amendments: ['round the totals', 'keep the tax line'] }
            : s
        ),
      },
    });
    // The wide ladder and its folded form both carry the whole line.
    expect(screenText(scene).split(label).length - 1).toBeGreaterThanOrEqual(2);
    expect(screenText(scene)).not.toContain(steered.ask + 'round');
  });
  it.each(['trust', 'undo'] as const)(
    'returns focus to the composer after %s',
    async action => {
      const before =
        action === 'undo'
          ? gallery('applied')
          : {
              ...armed(),
              trustPrompt: '/repo',
              pendingProbe: native.id,
              trusted: [],
            };
      const after =
        action === 'undo'
          ? step(before, M.UndoTrial())
          : step(
              before,
              M.TrustFolder(),
              M.TrustChecked({
                rootPath: '/repo',
                trusted: true,
                notice: '',
                run: true,
              })
            );
      const prompt = Locator.attr('id', 'instructions');
      const initial = {
        writeId: before.task?.folder_line.write_id ?? '',
        trusting: action === 'trust',
      };
      const settled = { writeId: '', trusting: false };
      const mount = FocusCurrent(initial);
      show(before).expectMount(prompt, mount);
      show(after).expectMount(prompt, FocusCurrent(settled));
      const focus = vi.fn();
      const field = {
        focus,
        scrollIntoView: vi.fn(),
      };
      vi.stubGlobal('document', { querySelector: () => null });
      await Effect.runPromise(
        focusCurrent(field, initial, Stream.make(initial, settled, settled))
      );
      expect(focus).toHaveBeenCalledTimes(2);
    }
  );

  it('keeps one focusable prompt through history, draft and diff states', () => {
    for (const state of galleryStates) {
      const scene = show(gallery(state));
      const prompt = Locator.attr('id', 'instructions');
      scene.expect(prompt).toHaveCount(1);
      expect(scene.get(prompt).attrs?.disabled).toBeUndefined();
      for (const forbidden of ['Done', 'Discard', 'Refine', 'Send follow-up'])
        scene.expect(button(forbidden)).toHaveCount(0);
    }
  });
});
describe('Diff keys', () => {
  afterEach(reset);

  it('limits letter keys to moving and switching, and never writes from a key', () => {
    const model = gallery('diff');
    const focus = { closest: (s: string) => s === '.rw-review' };
    const press = {
      key: 'd',
      repeat: false,
      composing: false,
      ctrl: false,
      shift: false,
      alt: false,
      meta: false,
      editable: false,
      defaultPrevented: false,
      modal: false,
    };
    expect(reviewShortcut(model, press, focus)).toEqual(M.ToggleDiff());
    for (const key of ['j', 'k'])
      expect(
        reviewShortcut(model, { ...press, key, repeat: true }, focus)
      ).toEqual(M.StepReviewChange({ delta: key === 'j' ? 1 : -1 }));
    // No key accepts, applies, undoes or discards. That takes a button.
    for (const key of ['a', 'r', 'u', 'y', 'x', 'Enter', ' ', 'Delete'])
      expect(reviewShortcut(model, { ...press, key }, focus)).toBeUndefined();
    for (const event of [
      { repeat: true },
      { composing: true },
      { editable: true },
      { defaultPrevented: true },
      { modal: true },
      { ctrl: true },
      { shift: true },
      { alt: true },
      { meta: true },
    ])
      expect(
        reviewShortcut(model, { ...press, ...event }, focus)
      ).toBeUndefined();
    for (const patch of [
      { reviewBusy: true },
      { letterShortcutsEnabled: false },
      { modal: 'palette' },
      { menu: 'actions' },
      { drawer: 'file' },
      { confirmation: { _tag: 'Discard' } },
      { view: 'workspace' },
    ] as const)
      expect(
        reviewShortcut({ ...model, ...patch }, press, focus)
      ).toBeUndefined();
    for (const selector of [
      '.find-widget',
      'input',
      'textarea',
      'select',
      '.monaco-editor',
      '[role=dialog]',
    ])
      expect(
        reviewShortcut(model, press, {
          closest: s => s === '.rw-review' || s.includes(selector),
        })
      ).toBeUndefined();
    expect(reviewShortcut(model, press, null)).toBeUndefined();
  });

  it('allows writing only on the current whole change with an empty draft', () => {
    const m = gallery('diff'),
      latest = step(m, M.ShowDiff({ step: true }));
    expect(latest.review!.files).toHaveLength(2);
    const whole = step(latest, M.ShowDiff({ step: false }));
    expect(whole.review!.files).toHaveLength(4);
    show(whole).expect(primary).toHaveText('Accept 4 files');
    for (const model of [
      latest,
      { ...whole, instructions: 'Continue' },
      step(gallery('viewing_earlier'), M.ShowDiff({ step: false })),
    ]) {
      const scene = show(model);
      scene.expect(primary).toHaveText('Back to task');
      scene.expect(button('Accept only this file')).toBeDisabled();
      expect(step(model, M.AcceptTrial()).review?.receipt.verdict_id).toBe(
        'passed'
      );
    }
  });
});

describe('Disabled controls', () => {
  afterEach(reset);
  const modals = [
    'palette',
    'acp',
    'settings',
    'deps',
    'meta',
    'preview',
    'worktree',
    'thread',
    'deleteThread',
    'cleanupWorktree',
    'context',
  ] as const;
  const menus = [
    'studio',
    'spells',
    'recent',
    'actions',
    'threads',
    'change',
    'run',
  ] as const;

  it('state a reason on every screen, in a title or a described line', () => {
    const cold = step(
      { ...initialModel(), rootPath: '/repo' },
      M.Discovered({ agents: [] })
    );
    const writing = step(withVerdict('passed'), M.AcceptTrial());
    const { model: live } = running();
    const bases: [string, AppModel][] = [
      ...galleryStates.map(s => [s, gallery(s)] as [string, AppModel]),
      ['launch', initialModel()],
      ['cold', cold],
      ['loading', { ...cold, loading: true }],
      ['no goal', { ...armed(), instructions: '' }],
      ['armed', armed()],
      ['check off', step(armed(), M.ToggleAutoVerify())],
      ['running', live],
      ['writing', writing],
      ['writing diff', { ...writing, view: 'review' }],
      ['result', withVerdict('check_failed')],
      ['stale', withVerdict('stale')],
      ['applied', withVerdict('applied')],
      ['failed', { ...armed(), reviewError: 'The agent exited.' }],
      [
        'legacy',
        { ...armed(), taskMode: 'clipboard', legacyClipboardEnabled: true },
      ],
      ['worktree busy', { ...armed(), worktreeBusy: true }],
    ];
    const screens: [string, AppModel][] = [];
    for (const [name, base] of bases) {
      screens.push([name, base]);
      for (const modal of modals)
        screens.push([name + ' + ' + modal, { ...base, modal }]);
      for (const menu of menus)
        screens.push([name + ' ~ ' + menu, { ...base, menu }]);
      screens.push([name + ' + files', { ...base, rightRailOpen: true }]);
      screens.push([name + ' + terminal', { ...base, terminalOpen: true }]);
      screens.push([
        name + ' + check tab',
        { ...base, terminalOpen: true, terminalTab: 'check' },
      ]);
      screens.push([name + ' + history', { ...base, panel: 'history' }]);
    }
    const silent: string[] = [];
    let found = 0;
    for (const [name, model] of screens) {
      const scene = show(model);
      for (const tag of ['button', 'input', 'textarea', 'select'])
        for (const node of scene.all(Locator.tag(tag)) as Shown[]) {
          const attrs = node.attrs ?? {};
          if (!('disabled' in attrs) && attrs['aria-disabled'] !== 'true')
            continue;
          found++;
          const described = attrs['aria-describedby']
            ? scene
                .all(Locator.attr('id', String(attrs['aria-describedby'])))
                .map(n => textOf(n as Shown))
                .join('')
            : '';
          const reason = [String(attrs.title ?? ''), described].find(text =>
            // A reason is a sentence, not a repeat of the label.
            /\w+ \w+.*[.…]$/.test(text.trim())
          );
          if (!reason)
            silent.push(
              name +
                ': ' +
                tag +
                ' "' +
                (textOf(node) || String(attrs['aria-label'] ?? '')) +
                '" says "' +
                String(attrs.title ?? '') +
                '" and "' +
                described +
                '"'
            );
        }
    }
    expect(silent).toEqual([]);
    expect(found).toBeGreaterThan(40);
  }, 20_000);

  it('fade a disabled icon so it cannot pass for a live one', () => {
    const rootPath = '/shop';
    const side = localTree('/shop-side', 'feature', true);
    const checkout = step(
      initialModel(),
      M.LoadedWorkspace({
        version: 0,
        rootPath,
        project,
        worktrees: [localTree(rootPath), side],
        tree: { name: 'shop', path: rootPath, isDirectory: true, children: [] },
      }),
      M.NewThreadInWorktree({ worktreePath: side.path })
    );
    const id = checkout.activeThreadId!;
    const history = step(
      { ...checkout, loading: false },
      M.RenameThread({ id, title: 'Shipping' }),
      M.SettleThread({ id, settled: true }),
      M.WorktreeChecked({ id, worktreePath: side.path, clean: true }),
      M.CleanupWorktree({ id }),
      M.WorktreeRemoved({ id, keepTask: true }),
      M.SetThreadFilterMode({ mode: 'settled' })
    );
    const rail = show(history);
    const off = rail.get(button('Unsettle Shipping')).attrs!;
    const on = rail.get(button('Manage Shipping')).attrs!;
    expect(off).toHaveProperty('disabled');
    expect(on).not.toHaveProperty('disabled');
    // Both carry the hook the stylesheet fades by. Only one is disabled.
    for (const attrs of [off, on])
      expect(String(attrs.class).split(' ')).toContain('rw-icon-button');

    const css = readFileSync('src/styles/observatory.css', 'utf8');
    const rule = (selector: string) =>
      css.slice(css.indexOf(selector + ' {')).split('}')[0];
    const faded = rule('button.rw-icon-button:disabled');
    expect(Number(/opacity: (0\.\d+);/.exec(faded)?.[1])).toBeLessThan(0.5);
    // No box is left that could read as a hover or pressed state.
    expect(faded).toMatch(/background-color: transparent;/);
    expect(rule('button:disabled,\nselect:disabled')).toMatch(
      /cursor: not-allowed;/
    );
    // A toolbar that mutes its icons must not undo the fade.
    for (const name of readdirSync('src/styles'))
      for (const [, selector, body] of readFileSync(
        'src/styles/' + name,
        'utf8'
      ).matchAll(/([^{}]+)\{([^{}]*)\}/g))
        if (/button[^,]*:disabled/.test(selector!))
          expect(body, name + ': ' + selector!.trim()).not.toMatch(
            /opacity:\s*1\b/
          );
  });
});

describe('Workbench', () => {
  afterEach(reset);

  it.effect(
    'opens the real palette from a focused field and dismisses with Escape',
    () =>
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(App, {});
        const palette = HtmlLocator.role('combobox', {
          name: 'Search commands, files and agents…',
        });
        yield* play.click(button('Try the sample project'));
        yield* tick();
        // The draft task has the goal field.
        yield* play.click(button(SHIPPING.title));
        yield* play.focus(HtmlLocator.label('Goal'));
        yield* play.press('k', { meta: true });
        yield* play.expect(palette).toExist();
        yield* play.press('Escape');
        yield* play.expect(palette).toBeAbsent();
      }).pipe(Effect.provide(TestHost.layer()))
  );

  it('never auto-probes package launchers or defaults to an MLX model', () => {
    for (const command of ['npx', '/bin/bunx', 'C:\\node\\npx.CMD', 'bunx.exe'])
      assert.isFalse(isNativeFastAgent({ ...native, command }));
    assert.isTrue(isNativeFastAgent(native));
    assert.strictEqual(pickDefaultModelId(probe), 'hosted/other');
  });

  it('keeps the latest file and context when older requests resolve late', () => {
    const a = transition(initialModel(), M.ReadFile({ path: '/a' })).model;
    const b = transition(a, M.ReadFile({ path: '/b' })).model;
    const late = transition(
      b,
      M.FileLoaded({ version: a.fileVersion, content: 'stale', media: null })
    ).model;
    assert.strictEqual(late.content, '');
    const cleared = transition(late, M.ClearSelection()).model;
    assert.deepEqual(
      transition(
        cleared,
        M.AutoCastResult({
          version: a.fileVersion,
          full: ['/a'],
          skeleton: [],
          terms: [],
        })
      ).model.selectedFilePaths,
      []
    );
  });

  it('offers both opening and selecting a fuzzy file match', () => {
    const items = paletteItems({
      ...initialModel(),
      rootPath: '/repo',
      files: ['/repo/src/SomeService.ts'],
      paletteQuery: '/smsvc',
    });
    assert.deepEqual(
      items.map(x => x.action._tag),
      ['ReadFile', 'ToggleFile']
    );
  });

  it('preserves unchanged context entries on ToggleFile and skips ReadContext on unselect', () => {
    const base: AppModel = {
      ...initialModel(),
      rootPath: '/repo',
      files: ['/repo/a.ts', '/repo/b.ts'],
      selectedFilePaths: ['/repo/a.ts'],
      context: [
        {
          path: 'a.ts',
          content: 'const a = 1;',
          isSkeleton: false,
          tokens: 12,
          originalTokens: 12,
        },
      ],
    };
    const added = transition(base, M.ToggleFile({ path: '/repo/b.ts' }));
    assert.strictEqual(added.model.context.length, 1);
    assert.strictEqual(added.model.context[0].path, 'a.ts');
    assert.isTrue(added.model.contextPending);
    assert.include(
      added.jobs.map(j => j.name),
      'ReadContext'
    );

    const loaded: AppModel = {
      ...added.model,
      contextPending: false,
      context: [
        ...base.context,
        {
          path: 'b.ts',
          content: 'const b = 2;',
          isSkeleton: false,
          tokens: 14,
          originalTokens: 14,
        },
      ],
    };
    const removed = transition(loaded, M.ToggleFile({ path: '/repo/b.ts' }));
    assert.strictEqual(removed.model.context.length, 1);
    assert.strictEqual(removed.model.context[0].path, 'a.ts');
    assert.isFalse(removed.model.contextPending);
    assert.notInclude(
      removed.jobs.map(j => j.name),
      'ReadContext'
    );
  });

  it('keeps workspaceVersion and probing stable when OpenProject fails', () => {
    const base: AppModel = {
      ...initialModel(),
      rootPath: '/repo-a',
      workspaceVersion: 7,
      probing: ['native'],
    };
    const opening = transition(
      base,
      M.OpenProject({ rootPath: '/repo-b' })
    ).model;
    assert.strictEqual(opening.workspaceVersion, 7);
    assert.deepEqual(opening.probing, ['native']);
    const failed = transition(
      opening,
      M.Failed({
        scope: 'workspace',
        error: 'Permission denied',
        version: opening.loadVersion,
      })
    ).model;
    assert.isFalse(failed.loading);
    assert.strictEqual(failed.rootPath, '/repo-a');
    assert.strictEqual(failed.workspaceVersion, 7);
    assert.deepEqual(failed.probing, ['native']);
  });

  it.effect(
    'guards Escape from closing the file viewer when focus is inside a field',
    () =>
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(App, {});
        yield* play.click(button('Try the sample project'));
        yield* tick();
        // The file tree lives in the Files inspector, closed by default.
        yield* play.expect(HtmlLocator.label('Filter files…')).toBeAbsent();
        yield* play.click(button('Files'));
        const pkgBtn = button('package.json');
        yield* play.expect(pkgBtn).toExist();
        yield* play.click(pkgBtn);
        yield* tick();
        const closeBtn = button('Back to task');
        yield* play.expect(closeBtn).toExist();
        // Escape in the filter field must not close the file.
        yield* play.focus(HtmlLocator.label('Filter files…'));
        yield* play.press('Escape');
        yield* play.expectIgnored();
        yield* play.expect(closeBtn).toExist();
        // Escape on a plain button closes it and the task comes back.
        yield* play.focus(closeBtn);
        yield* play.press('Escape');
        yield* play.expect(closeBtn).toBeAbsent();
        yield* play.expect(button('Accept 2 files')).toExist();
      }).pipe(Effect.provide(TestHost.layer()))
  );

  it('preserves pending context refresh when deselecting a file mid-reload', () => {
    const base: AppModel = {
      ...initialModel(),
      rootPath: '/repo',
      selectedFilePaths: ['/repo/a.ts', '/repo/b.ts'],
      contextPending: true,
      context: [
        {
          path: 'a.ts',
          content: 'stale-a',
          isSkeleton: false,
          tokens: 4,
          originalTokens: 4,
        },
        {
          path: 'b.ts',
          content: 'stale-b',
          isSkeleton: false,
          tokens: 4,
          originalTokens: 4,
        },
      ],
    };
    const next = transition(base, M.ToggleFile({ path: '/repo/b.ts' }));
    assert.deepEqual(next.model.selectedFilePaths, ['/repo/a.ts']);
    assert.isTrue(next.model.contextPending);
    assert.strictEqual(next.jobs.length, 1);
  });
});

describe('Task interactions', () => {
  afterEach(reset);
  const sample = (state: (typeof galleryStates)[number] = 'passed') =>
    sampleModel({ state });
  async function complete(m: AppModel, message: typeof M.Type) {
    const next = transition(m, message);
    const job = next.jobs[0];
    if (job?._tag !== 'Effect')
      throw Error('Expected an effect for ' + message._tag);
    const result = await Effect.runPromise(job.effect);
    if (!Schema.is(M)(result)) throw Error('Expected an application message');
    return transition(next.model, result);
  }

  it('opens a standalone browser launch screen and shows the failed repository with Retry', () => {
    show(initialModel())
      .expect(Locator.text('Try the sample project'))
      .toHaveCount(1)
      .expect(Locator.text('A new kind of coding harness.'))
      .toHaveCount(1)
      .expect(Locator.text('A recorded run. Nothing executes in the browser.'))
      .toHaveCount(1)
      .expect(sheet)
      .toHaveCount(0)
      .expect(Locator.className('rw-explorer'))
      .toHaveCount(0)
      .expect(Locator.text('Open repository'))
      .toHaveCount(0);
    // The launch card walks the same four steps the task shows.
    show(initialModel())
      .expect(Locator.className('rw-flow'))
      .toHaveText(/Copy.*Agent.*Check.*Result/);
    show({ ...initialModel(), openingPath: '/tmp/example', loading: true })
      .expect(Locator.text('Opening example…'))
      .toHaveCount(1);
    show({ ...initialModel(), openError: 'Permission denied' })
      .expect(Locator.text('Permission denied'))
      .toHaveCount(1)
      .expect(Locator.text('Retry'))
      .toHaveCount(1);
  });

  it.effect(
    'filters the task rail, expands settled work and manages a background task',
    () =>
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(App, {});
        yield* play.click(button('Try the sample project'));
        yield* tick(30);
        const done = DECIMALS.title,
          old = EMPTY_CART.title,
          draft = SHIPPING.title;
        const clear = button('Clear task filter');
        // Status and search sit behind one header icon. Picking a status
        // closes the menu and leaves a single chip that resets the list.
        const pick = (status: string) =>
          Effect.gen(function* () {
            yield* play.click(button('Filter tasks'));
            yield* play.click(button(status));
            yield* play.expect(button(status)).toBeAbsent();
          });
        yield* play.expect(button(old)).toBeAbsent();
        yield* play.expect(button('Working')).toBeAbsent();
        yield* play.expect(clear).toBeAbsent();
        yield* play.expect(button('New task in a worktree')).toExist();
        yield* play.click(button('Settled (1)'));
        yield* play.expect(button(old)).toExist();
        yield* pick('Working');
        yield* play.expect(button(draft)).toBeAbsent();
        yield* play.expect(clear).toExist();
        yield* pick('Done');
        yield* play.expect(button(done)).toExist();
        yield* play.click(button('Settle ' + done));
        yield* play.expect(button(done)).toBeAbsent();
        yield* pick('Settled');
        yield* play.expect(button(old)).toExist();
        yield* play.click(button('Unsettle ' + done));
        yield* play.click(clear);
        yield* play.expect(clear).toBeAbsent();
        yield* play.expect(button(done)).toExist();
        yield* play.click(button('Manage ' + draft));
        yield* play.click(button('Archive task'));
        yield* play.expect(button(draft)).toBeAbsent();
        yield* pick('Archived');
        yield* play.expect(button(draft)).toExist();
        yield* play.click(button('Manage ' + draft));
        yield* play.click(button('Unarchive task'));
        yield* pick('Active');
        yield* play.expect(clear).toBeAbsent();
        yield* play.expect(button(draft)).toExist();
        // Search narrows the same list and reports itself in the chip.
        yield* play.click(button('Filter tasks'));
        yield* play.type(HtmlLocator.label('Search tasks…'), 'shipping');
        yield* play.expect(button(draft)).toExist();
        yield* play.expect(button(done)).toBeAbsent();
        yield* play.expect(clear).toExist();
        yield* play.click(clear);
        yield* play.expect(button(done)).toExist();
      }).pipe(Effect.provide(TestHost.layer()))
  );

  it.effect(
    'opens Files on demand, starts a new task and returns to the first one from the rail',
    () =>
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(App, {});
        yield* play.click(button('Try the sample project'));
        yield* tick(30);
        // The sample opens on the task with its outcome. Files stay closed.
        yield* play.expect(button('Accept 2 files')).toExist();
        yield* play.expect(HtmlLocator.label('Filter files…')).toBeAbsent();
        yield* play.click(button('Files'));
        yield* play.expect(HtmlLocator.label('Filter files…')).toExist();
        yield* play.expect(Locator.text('Changed', { exact: true })).toExist();
        yield* play.click(button('Files'));
        yield* play.expect(HtmlLocator.label('Filter files…')).toBeAbsent();
        // A draft task shows the goal field and no outcome.
        yield* play.click(button(SHIPPING.title));
        yield* play.expect(HtmlLocator.label('Goal')).toExist();
        yield* play.expect(button('Accept 2 files')).toBeAbsent();
        yield* play.click(button('New task'));
        yield* play.expect(HtmlLocator.label('Goal')).toExist();
        yield* play.click(button(HERO.title));
        yield* play.expect(button('Accept 2 files')).toExist();
        yield* play.click(button('Tasks'));
        yield* play.expect(button(SHIPPING.title)).toBeAbsent();
      }).pipe(Effect.provide(TestHost.layer()))
  );

  it.effect(
    'keeps legacy copy out of sight until the Settings switch is on, and hides it again on opt-out',
    () =>
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(App, {});
        const toggle = HtmlLocator.role('switch', {
          name: 'Enable legacy prompt copy',
        });
        const more = button('More ways to run');
        const legacyRow = button('Legacy prompt copy');
        const openSettings = Effect.gen(function* () {
          yield* play.click(button('More'));
          yield* play.click(button('Settings'));
        });
        yield* play.click(button('Try the sample project'));
        yield* tick();
        yield* play.click(button(SHIPPING.title));
        yield* play.click(more);
        yield* play.expect(button('Ask a question (no check)')).toExist();
        yield* play.expect(legacyRow).toBeAbsent();
        yield* play.press('Escape');
        for (const label of ['Generate & Copy Prompt', 'Preview'])
          yield* play.expect(button(label)).toBeAbsent();
        yield* play.expect(toggle).toBeAbsent();
        yield* openSettings;
        yield* play.click(toggle);
        yield* play.click(button('Save settings'));
        yield* play.click(more);
        yield* play.expect(legacyRow).toExist();
        yield* play.click(legacyRow);
        yield* play.expect(button('Generate & Copy Prompt')).toExist();
        yield* play.expect(button('Preview')).toExist();
        // The copy states what it is: nothing runs and nothing is checked.
        yield* play
          .expect(Locator.className('rw-plan'))
          .toHaveText(/Nothing runs and nothing is checked\./);
        yield* openSettings;
        yield* play.click(toggle);
        yield* play.click(button('Save settings'));
        yield* play.expect(button('Generate & Copy Prompt')).toBeAbsent();
        yield* play.expect(button('Preview')).toBeAbsent();
        yield* play.expect(HtmlLocator.label('Goal')).toExist();
        yield* play.click(more);
        yield* play.expect(legacyRow).toBeAbsent();
      }).pipe(Effect.provide(TestHost.layer()))
  );

  it('keeps legacy copy off by default and off the sheet unless Settings allows it', () => {
    assert.isFalse(initialModel().legacyClipboardEnabled);
    assert.isFalse(sampleModel().legacyClipboardEnabled);
    for (const legacyClipboardEnabled of [false, true]) {
      // A saved clipboard task opens as a normal task while the switch is off.
      const scene = show({
        ...armed(),
        taskMode: 'clipboard',
        legacyClipboardEnabled,
      });
      scene
        .expect(Locator.className('rw-legacy-mode'))
        .toHaveCount(legacyClipboardEnabled ? 1 : 0)
        .expect(Locator.text('Generate & Copy Prompt'))
        .toHaveCount(legacyClipboardEnabled ? 1 : 0)
        .expect(primary)
        .toHaveCount(1);
    }
    // The switch alone changes nothing on an edit task.
    show({ ...armed(), legacyClipboardEnabled: true })
      .expect(Locator.className('rw-legacy-mode'))
      .toHaveCount(0)
      .expect(Locator.text('Generate & Copy Prompt'))
      .toHaveCount(0);
  });

  it('dispatches only the current labeled task action from the palette', () => {
    const m: AppModel = {
      ...armed(),
      context: [
        {
          path: 'source.ts',
          tokens: 1,
          originalTokens: 1,
          isSkeleton: false,
          content: 'manual source',
        },
      ],
    };
    const run = (model: AppModel) =>
      paletteItems(model).filter(x => x.action._tag.startsWith('RunAcp'));
    expect(run(m).map(i => i.title)).toEqual(['Run']);
    const choice = paletteChoice(
      m,
      paletteItems(m).findIndex(i => i.title === 'Run')
    );
    const chosen = transition({ ...m, modal: 'palette' }, choice);
    expect(chosen.model.runs).toHaveLength(1);
    expect(chosen.model.runs[0]).toMatchObject({ mode: 'edit', maxTries: 2 });
    // Files picked by hand play no part: the agent reads the folder itself.
    expect(chosen.model.context).toBe(m.context);
    // Asking is the same goal run once, with nothing to check.
    const asked = transition(m, M.AskQuestion());
    expect(asked.model).toMatchObject({ taskMode: 'ask', composerMode: 'qa' });
    expect(asked.model.runs[0]).toMatchObject({
      mode: 'qa',
      autoVerify: false,
      maxTries: 1,
    });
    const ask: AppModel = { ...m, taskMode: 'ask', composerMode: 'qa' };
    expect(run(ask).map(i => i.title)).toEqual(['Ask']);
    // A stale palette choice from the edit task cannot run the question.
    expect(transition({ ...ask, modal: 'palette' }, choice).jobs).toHaveLength(
      0
    );
    expect(run({ ...m, view: 'review' })).toEqual([]);
    expect(run({ ...m, probes: [] })).toEqual([]);
    expect(run({ ...m, instructions: '  ' })).toEqual([]);
    expect(
      paletteItems({ ...m, paletteQuery: 'spellbook' }).filter(
        x => x.section === 'Templates'
      )
    ).toHaveLength(6);
  });

  it('does not call Git when previewing saved prompt rules in the sample', async () => {
    const model = sample('draft');
    const git = vi.spyOn(api, 'getGitDiff');
    const preview = await complete(
      {
        ...model,
        enabledMetaPromptIds: ['git'],
        metaPrompts: [
          {
            id: 'git',
            name: 'Git diff',
            mode: 'edit',
            promptType: 'magic',
            magicType: 'git-diff',
            gitDiffConfig: { type: 'staged', hash: null },
            content: '{GIT_DIFF_CONTENT}',
          },
        ],
      },
      M.PreviewPrompt()
    );
    expect(preview.model.modal).toBe('preview');
    expect(preview.model.preview).toContain(model.instructions);
    expect(git).not.toHaveBeenCalled();
  });

  it('shows file checkboxes, with a mixed folder on Windows separators, only for the legacy prompt copy', () => {
    const a = {
      path: 'C:\\repo\\src\\a.ts',
      name: 'a.ts',
      isDirectory: false,
    };
    const b = { ...a, path: 'C:\\repo\\src\\b.ts', name: 'b.ts' };
    const folder = {
      path: 'C:\\repo\\src',
      name: 'src',
      isDirectory: true,
      children: [a, b],
    };
    const root = {
      path: 'C:\\repo',
      name: 'repo',
      isDirectory: true,
      children: [folder],
    };
    const base: AppModel = {
      ...initialModel(),
      rootPath: root.path,
      fileTree: root,
      files: [a.path, b.path],
      expanded: [folder.path],
      selectedFilePaths: [a.path],
      rightRailOpen: true,
    };
    const mixed = Locator.attr('aria-checked', 'mixed');
    const boxes = Locator.attr('type', 'checkbox');
    // Only the legacy prompt copy packs files picked by hand.
    show({ ...base, taskMode: 'clipboard', legacyClipboardEnabled: true })
      .expect(mixed)
      .toHaveCount(1);
    // An agent reads the folder with its own tools: the tree has no checkboxes.
    for (const mode of [
      { taskMode: 'single', composerMode: 'edit' },
      { taskMode: 'ask', composerMode: 'qa' },
    ] as const) {
      const scene = show({ ...base, ...mode });
      scene.expect(mixed).toHaveCount(0);
      scene.expect(boxes).toHaveCount(0);
      scene.expect(Locator.className('rw-runfiles')).toHaveCount(1);
    }
  });

  it('does not read remote or desktop tools from the browser palette', () => {
    const m = sample('draft');
    const actions = paletteItems(m)
      .map(x => x.title)
      .join(' ');
    expect(actions).not.toMatch(
      /launcher|Probe|Connect |Run check|Set up agents|Open repository|Grimoire|Cauldron|Spellbook|Tarot|Wizard Duel|Patch Arena|Compare|Repository signals|Dependency map/
    );
    // The removed view is not reachable by any of its old names.
    // The removed views are not reachable by any of their old names.
    for (const paletteQuery of ['arena', 'compare', 'duel', 'tarot', 'signals'])
      expect(
        paletteItems({ ...m, paletteQuery }).map(x => x.title)
      ).not.toEqual(
        expect.arrayContaining([
          expect.stringMatching(/Patch Arena|Repository signals|Tarot/),
        ])
      );
    expect(paletteItems({ ...m, paletteQuery: 'terminal' })[0].title).toBe(
      'Terminal'
    );
  });

  it('offers Connect in place of a disabled run button on a cold start', () => {
    const claude = { ...native, id: 'claude', name: 'Claude Code' };
    const cold = transition(
      { ...initialModel(), rootPath: '/repo' },
      M.Discovered({ agents: [claude] })
    ).model;
    const scene = show(cold);
    scene.expect(primary).toHaveCount(1);
    scene.expect(primary).toHaveText('Connect Claude Code');
    scene
      .expect(Locator.className('rw-run-hint'))
      .toHaveText(/Starts Claude Code locally to list models\./);

    const asked = step(
      cold,
      M.ConnectAgents(),
      M.TrustChecked({
        rootPath: '/repo',
        trusted: false,
        notice: TRUST_NOTICE,
        run: true,
      })
    );
    const trust = show(asked);
    trust.expect(Locator.attr('id', 'trust-notice')).toHaveText(TRUST_NOTICE);
    trust.expect(primary).toHaveText('Trust this folder and connect');
    trust
      .expect(Locator.className('rw-trust'))
      .toHaveText(/Claude Code in an empty private folder to list models/);
    const pressed = step(
      asked,
      M.TrustFolder(),
      M.TrustChecked({
        rootPath: '/repo',
        trusted: true,
        notice: '',
        run: true,
      })
    );
    const bound = transition(
      pressed,
      M.Probed({ id: 'claude', version: pressed.workspaceVersion, probe })
    ).model;
    const connected = show(bound);
    connected.expect(Locator.text('Connect Claude Code')).toHaveCount(0);
    connected.expect(primary).toHaveCount(1);
    connected.expect(primary).toHaveText(/^Run/);
    connected.expect(primary).toBeDisabled();
    connected
      .expect(Locator.className('rw-run-hint'))
      .toHaveText(/Describe the change\./);

    const none = show(
      transition(
        { ...initialModel(), rootPath: '/repo' },
        M.Discovered({ agents: [{ ...claude, available: false }] })
      ).model
    );
    none.expect(primary).toHaveCount(1);
    none.expect(primary).toHaveText('Set up an agent');
    none
      .expect(Locator.className('rw-run-hint'))
      .toHaveText(/No ACP agent found on this machine\./);
  });

  it('opens the terminal frame without a shell in the browser', () => {
    const ready = sample();
    const scene = show({ ...ready, terminalOpen: true });
    const panel = Locator.className('rw-term');
    scene.expect(panel).toHaveCount(1);
    scene
      .expect(Locator.className('rw-term-note'))
      .toHaveText('The shell runs in the desktop app.');
    scene.expect(Locator.className('rw-term-host')).toHaveCount(0);
    scene
      .expect(Locator.inside(panel, Locator.attr('role', 'separator')))
      .toHaveAttributes({
        'aria-orientation': 'horizontal',
        'aria-valuemin': '140',
        'aria-valuenow': '260',
        tabindex: '0',
      });
    scene
      .expect(Locator.inside(panel, Locator.attr('role', 'tab')))
      .toHaveCount(2);
    scene
      .expect(Locator.className('rw-term-where'))
      .toHaveText('shop-app · main');
    for (const label of ['Clear', 'Restart', 'Stop'])
      scene
        .expect(Locator.inside(panel, Locator.text(label, { exact: true })))
        .toHaveCount(0);
    // Closed by default, and the header button reports its state.
    show(ready).expect(panel).toHaveCount(0);
    show(ready)
      .expect(Locator.className('rw-term-toggle'))
      .toHaveAttribute('aria-pressed', 'false');
    scene
      .expect(Locator.className('rw-term-toggle'))
      .toHaveAttribute('aria-pressed', 'true');
  });
});
