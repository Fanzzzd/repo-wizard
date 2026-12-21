import { readdirSync, readFileSync } from 'node:fs';
import { Channel } from '@tauri-apps/api/core';
import { mockIPC } from '@tauri-apps/api/mocks';
import { Effect, Fiber, Schema, Stream } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { verdictFixture } from '#lib/demo_workspace';
import type {
  AcpDiscoveredAgent,
  AcpProbeResult,
  TrialEvent,
  TrialFile,
  TrialReceipt,
  VerdictId,
} from '../../types';
import { M, type AppModel, type AppMessage } from '../types';
import { paletteItems } from '../components/CommandPalette';
import { TRUST_NOTICE } from '../components/TaskSheet';
import { sampleModel } from '../testing';
import * as check from '../terminal/check';
import { transition } from './AppStore';
import { liveTurn, trialRequest } from './acp';
import { collectChanges, type Job } from './commands';
import { canRunTask, initialModel, project, runReadiness } from './domain';
import { reclaimTargets } from './results';
import { sheetState } from './sheet';
import { localTree } from './threads';
import { verdictIds } from './trial';

const step = (m: AppModel, ...messages: AppMessage[]) =>
  messages.reduce((m, msg) => transition(m, msg).model, m);
const sample = (
  state: Parameters<typeof sampleModel>[0] = { state: 'draft' }
) => sampleModel(state);
const agent = (id: string, name: string, available = true) =>
  ({
    id,
    name,
    available,
    source: 'builtin',
    command: '/bin/' + id,
    args: ['acp'],
    note: '',
  }) satisfies AcpDiscoveredAgent;
const probe = (name: string, models: string[]): AcpProbeResult => ({
  ok: true,
  agentName: name,
  protocolVersion: 1,
  currentModel: models[0],
  models: models.map(id => ({ id, name: id })),
});
const desktop = (
  agents = [agent('claude', 'Claude Code'), agent('codex', 'Codex CLI')]
) => step({ ...initialModel(), rootPath: '/repo' }, M.Discovered({ agents }));
const acknowledged = () => ({ ...desktop(), trusted: ['/repo'] });
const probed = (m: AppModel, id: string, result: AcpProbeResult) =>
  step(m, M.Probed({ id, version: m.workspaceVersion, probe: result }));

/** A connected folder with a goal typed in. Its trust notice is not yet acknowledged. */
const armed = (): AppModel => ({
  ...probed(
    transition(acknowledged(), M.ConnectAgents()).model,
    'claude',
    probe('Claude Code', ['opus'])
  ),
  trusted: [],
  instructions: '  Give 10% off over $100.  ',
  detected: { command: 'npm test', class: 'tests' },
});
const trusted = (): AppModel => ({ ...armed(), trusted: ['/repo'] });
/** The same folder with a run in flight. */
const running = (m: AppModel = trusted()) => {
  const model = step(m, M.RunAcpSingle());
  expect(model.runs).toHaveLength(1);
  return { model, run: model.runs[0] };
};
const frame = (text = '', streamStatus = 'done') => ({
  rawMarkdown: text,
  thought: '',
  elapsed: 3,
  streamStatus,
});
/** A receipt as the engine returns it: the sample's facts under a real run id. */
const receipt = (
  id: VerdictId,
  runId = 'trial-1',
  facts: Partial<TrialReceipt> = {}
): TrialReceipt => ({ ...verdictFixture(id).receipt, run_id: runId, ...facts });
const files = (id: VerdictId): TrialFile[] => [...verdictFixture(id).files];
/** A finished run with this verdict on the card. */
const withVerdict = (
  id: VerdictId,
  runId = 'trial-1',
  m: AppModel = trusted()
) => {
  const { model, run } = running(m);
  return step(
    model,
    M.TrialDone({
      id: run.id,
      frame: frame('Added the discount.'),
      receipt: receipt(id, runId),
      files: files(id),
      error: null,
    })
  );
};
const names = (jobs: readonly Job[]) => jobs.map(job => job.name);
const args = (jobs: readonly Job[], name: string) =>
  (jobs.find(job => job.name === name) as { args?: unknown } | undefined)?.args;
async function settle(job: Job | undefined) {
  if (job?._tag !== 'Effect') throw Error('Expected an effect job');
  const result = await Effect.runPromise(job.effect);
  return Schema.is(M)(result) ? result : null;
}
const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Cold start: the run button connects instead of sitting disabled', () => {
  it('waits for recorded folder trust before Connect, provider selection or a direct probe', () => {
    for (const action of [
      M.ConnectAgents(),
      M.SelectAgent({ id: 'claude' }),
      M.ProbeAcp({ id: 'claude' }),
    ]) {
      const pressed = transition(desktop(), action);
      expect(names(pressed.jobs)).toEqual(['CheckTrust']);
      expect(pressed.model.probing).toEqual([]);
      const asked = transition(pressed.model, unknown);
      expect(sheetState(asked.model)).toBe('Trust');
      expect(asked.jobs).toEqual([]);
      expect(transition(asked.model, M.DeclineTrust()).jobs).toEqual([]);
      const agreed = transition(asked.model, M.TrustFolder());
      expect(names(agreed.jobs)).toEqual(['AcknowledgeTrust']);
      const launch = transition(
        agreed.model,
        M.TrustChecked({
          rootPath: '/repo',
          trusted: true,
          notice: '',
          run: true,
        })
      );
      expect(names(launch.jobs)).toEqual(['ProbeAcp']);
      expect(launch.model.probing).toEqual(['claude']);
      expect(launch.model.runs).toEqual([]);
      expect(launch.model.trustPrompt).toBeNull();
    }
  });

  it('names the agent it will start and binds its model after one press', () => {
    const cold = acknowledged();
    expect(canRunTask({ ...cold, instructions: 'Fix it' })).toBe(false);
    expect(runReadiness(cold)).toMatchObject({
      kind: 'connect',
      label: 'Connect Claude Code',
      hint: 'Starts Claude Code locally to list models.',
      targets: ['claude'],
    });
    // Discovery alone never launched anything.
    expect(cold.probing).toEqual([]);

    const pressed = transition(cold, M.ConnectAgents());
    expect(pressed.jobs.map(job => job.name)).toEqual(['ProbeAcp']);
    expect(pressed.model.selectedAgentId).toBe('claude');
    expect(runReadiness(pressed.model)).toMatchObject({
      kind: 'connecting',
      label: 'Connecting…',
    });
    // A second press while connecting does not start the agent twice.
    expect(transition(pressed.model, M.ConnectAgents()).jobs).toEqual([]);

    const bound = probed(
      pressed.model,
      'claude',
      probe('Claude Code', ['opus', 'sonnet'])
    );
    expect(bound.selectedModelId).toBe('opus');
    expect(runReadiness(bound)).toMatchObject({
      kind: 'instructions',
      hint: 'Write a goal to run.',
    });
    // An edit needs a goal and nothing else: the harness picks the files.
    const ready = { ...bound, instructions: 'Retry once on 504' };
    expect(ready.selectedFilePaths).toEqual([]);
    expect(runReadiness(ready).kind).toBe('ready');
    expect(canRunTask(ready)).toBe(true);
  });

  it('connects the agent again after a mode switch', () => {
    const cold = step(acknowledged(), M.SetTaskMode({ mode: 'single' }));
    const pressed = transition(cold, M.ConnectAgents());
    expect(pressed.jobs.map(job => job.name)).toEqual(['ProbeAcp']);
    const bound = probed(
      pressed.model,
      'claude',
      probe('Claude Code', ['opus'])
    );
    expect(bound.selectedModelId).toBe('opus');
    expect(runReadiness({ ...bound, instructions: 'Fix it' }).kind).toBe(
      'ready'
    );
  });

  it('routes to agent setup when no agent is installed, and says so', () => {
    const none = desktop([agent('claude', 'Claude Code', false)]);
    expect(runReadiness(none)).toMatchObject({
      kind: 'none',
      label: 'Set up an agent',
      hint: 'No ACP agent found on this machine.',
    });
    const pressed = transition(none, M.ConnectAgents());
    expect(pressed.jobs).toEqual([]);
    expect(pressed.model.modal).toBe('acp');
  });

  it('offers Retry with the agent error after a failed connection', () => {
    const pressed = transition(acknowledged(), M.ConnectAgents()).model;
    const failed = probed(pressed, 'claude', {
      ok: false,
      agentName: 'Claude Code',
      protocolVersion: 1,
      models: [],
      error: 'Sign in first.',
    });
    expect(runReadiness(failed)).toMatchObject({
      kind: 'failed',
      label: 'Retry Claude Code',
      hint: 'Sign in first.',
    });
    expect(
      transition(failed, M.ConnectAgents()).jobs.map(job => job.name)
    ).toEqual(['ProbeAcp']);
  });

  it('never starts an agent from the in-memory sample', () => {
    const m = sample();
    const pressed = transition(m, M.ConnectAgents());
    expect(pressed.jobs).toEqual([]);
    expect(pressed.model.probing).toEqual([]);
    expect(pressed.model.selectedAgentId).toBe(m.selectedAgentId);
    expect(pressed.model.modal).toBeNull();
    expect(paletteItems(m).map(item => item.action._tag)).not.toContain(
      'ConnectAgents'
    );
  });
});

const NOTICE =
  'A trial copy is not a sandbox. Agent, setup and check commands run with your OS permissions. They can affect things outside this folder. Undo cannot reverse those effects.';
const unknown = M.TrustChecked({
  rootPath: '/repo',
  trusted: false,
  notice: NOTICE,
  run: true,
});

describe('Trust: the first agent run in a folder waits for the notice', () => {
  it('asks the engine first and starts no agent without the acknowledgment', () => {
    const pressed = transition(armed(), M.RunAcpSingle());
    expect(names(pressed.jobs)).toEqual(['CheckTrust']);
    expect(args(pressed.jobs, 'CheckTrust')).toEqual({
      rootPath: '/repo',
      run: true,
    });
    expect(pressed.model.runs).toEqual([]);
    expect(pressed.model.preparing).toBe('single');

    const asked = transition(pressed.model, unknown);
    expect(asked.jobs).toEqual([]);
    expect(asked.model).toMatchObject({
      runs: [],
      preparing: null,
      trustPrompt: '/repo',
      trustNotice: NOTICE,
      trusted: [],
    });
    expect(sheetState(asked.model)).toBe('Trust');

    // Not now: nothing started and nothing is remembered.
    const declined = transition(asked.model, M.DeclineTrust());
    expect(declined.jobs).toEqual([]);
    expect(declined.model.runs).toEqual([]);
    expect(declined.model.trusted).toEqual([]);
    expect(sheetState(declined.model)).toBe('Draft');
    expect(names(transition(declined.model, M.RunAcpSingle()).jobs)).toEqual([
      'CheckTrust',
    ]);
  });

  it('records the acknowledgment in the engine, then starts the run it was asked for', async () => {
    const asked = step(armed(), M.RunAcpSingle(), unknown);
    const agreed = transition(asked, M.TrustFolder());
    expect(names(agreed.jobs)).toEqual(['AcknowledgeTrust']);
    // No agent starts until the engine holds the record.
    expect(agreed.model.runs).toEqual([]);

    const invoke = vi.fn(async () => null);
    vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke } });
    const answer = await settle(agreed.jobs[0]);
    expect(invoke.mock.calls.map(call => call.slice(0, 2))).toEqual([
      ['acknowledge_folder_trust', { rootPath: '/repo' }],
    ]);
    expect(answer).toEqual(
      M.TrustChecked({
        rootPath: '/repo',
        trusted: true,
        notice: '',
        run: true,
      })
    );
    const started = transition(agreed.model, answer!).model;
    expect(started.runs).toHaveLength(1);
    expect(started).toMatchObject({ trusted: ['/repo'], trustPrompt: null });
    // The notice text stays for the next folder.
    expect(started.trustNotice).toBe(NOTICE);
    expect(sheetState(started)).toBe('Running');

    // The folder is asked once: the next run starts directly.
    const next = transition(
      { ...started, runs: [], single: { ...started.single } },
      M.RunAcpSingle()
    );
    expect(names(next.jobs)).not.toContain('CheckTrust');
    expect(next.model.runs).toHaveLength(1);
  });

  it('reads the record and the notice text from the engine', async () => {
    const invoke = vi.fn(async (command: string, _payload?: unknown) =>
      command === 'get_folder_trust' ? false : NOTICE
    );
    vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke } });
    const pressed = transition(armed(), M.RunAcpSingle());
    expect(await settle(pressed.jobs[0])).toEqual(unknown);
    expect(invoke.mock.calls.map(call => call[0]).sort()).toEqual([
      'get_folder_trust',
      'trial_trust_notice',
    ]);
    expect(
      invoke.mock.calls.find(c => c[0] === 'get_folder_trust')?.[1]
    ).toEqual({ rootPath: '/repo' });
  });

  it('starts nothing when the engine cannot record the acknowledgment', async () => {
    const agreed = transition(
      step(armed(), M.RunAcpSingle(), unknown),
      M.TrustFolder()
    );
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: {
        invoke: async () => {
          throw 'The trust record could not be written.';
        },
      },
    });
    const failed = await settle(agreed.jobs[0]);
    expect(failed).toEqual(
      M.Failed({
        scope: 'trust',
        error: 'The trust record could not be written.',
      })
    );
    const after = transition(agreed.model, failed!);
    expect(after.model.runs).toEqual([]);
    expect(after.model.preparing).toBeNull();
    expect(after.model.trusted).toEqual([]);
    expect(after.toasts).toEqual([
      { title: 'The trust record could not be written.', type: 'error' },
    ]);
    // The notice is still on screen, so the user can try again.
    expect(sheetState(after.model)).toBe('Trust');
  });

  it('ignores an answer for another folder and never asks in the sample', () => {
    const pressed = transition(armed(), M.RunAcpSingle()).model;
    const other = transition(
      pressed,
      M.TrustChecked({
        rootPath: '/elsewhere',
        trusted: true,
        notice: '',
        run: true,
      })
    ).model;
    expect(other.runs).toEqual([]);
    expect(other.trusted).toEqual(['/elsewhere']);
    // A press with nothing to answer does nothing.
    expect(transition(armed(), M.TrustFolder()).jobs).toEqual([]);
    expect(names(transition(sample(), M.RunAcpSingle()).jobs)).toEqual([
      'SampleRun',
    ]);
  });
});

const rust = () =>
  readFileSync('src-tauri/src/services/trial_engine.rs', 'utf8');
const fieldsOf = (source: string, name: string) =>
  Array.from(
    new RegExp('pub struct ' + name + ' \\{([^}]*)\\}')
      .exec(source)![1]
      .matchAll(/pub (\w+):/g),
    m => m[1]
  );
const camel = (name: string) =>
  name.replace(/_(\w)/g, (_, c: string) => c.toUpperCase());

describe('Run', () => {
  it('pins the request before the agent starts, in the shape the engine reads', () => {
    const m = {
      ...trusted(),
      verifyCmd: ' make test ',
      setupCommand: ' npm ci ',
    };
    const { run, model } = running(m);
    expect(run).toMatchObject({
      rootPath: '/repo',
      prompt: 'Give 10% off over $100.',
      mode: 'edit',
      verifyCmd: 'make test',
      setupCommand: 'npm ci',
      autoVerify: true,
      maxTries: 2,
      promptPermissions: true,
      refineOf: null,
    });
    expect(model.promptHistory[0].instructions).toBe(m.instructions);
    expect(trialRequest(run)).toEqual({
      runId: run.id,
      rootPath: '/repo',
      config: {
        id: 'claude',
        name: 'Claude Code',
        command: '/bin/claude',
        args: ['acp'],
      },
      prompt: 'Give 10% off over $100.',
      modelId: 'opus',
      verifyCmd: 'make test',
      setupCommand: 'npm ci',
      autoVerify: true,
      promptPermissions: true,
      maxTries: 2,
      agentTimeoutSecs: 900,
      checkTimeoutSecs: 600,
    });
    const fields = fieldsOf(rust(), 'TrialRequest').map(camel);
    expect(Object.keys(trialRequest(run)).sort()).toEqual(fields.sort());
    expect(rust()).toMatch(
      /#\[serde\(rename_all = "camelCase", default\)\]\s*pub struct TrialRequest/
    );
  });

  it('keeps an empty timeout editable and pins valid input before blur', () => {
    const edit = (value: string) =>
      M.SetTimeoutSecs({ field: 'agentTimeoutSecs', value, editing: true });
    const cleared = step({ ...trusted(), menu: 'change' }, edit(''));
    expect(cleared.timeoutDraft?.value).toBe('');
    const typed = step(cleared, edit('1'), edit('17'));
    expect(typed.timeoutDraft).toBeNull();
    expect(trialRequest(running(typed).run).agentTimeoutSecs).toBe(17);
  });

  it('pins valid timeouts for runs and refinements and rejects invalid edits', () => {
    const limits = { agentTimeoutSecs: 1, checkTimeoutSecs: 86400 };
    const m = step(
      trusted(),
      M.SetTimeoutSecs({ field: 'agentTimeoutSecs', value: '1' }),
      M.SetTimeoutSecs({ field: 'checkTimeoutSecs', value: '86400' })
    );
    for (const value of ['0', '-1', '', '1.5', '86401', 'abc']) {
      const invalid = transition(
        m,
        M.SetTimeoutSecs({ field: 'agentTimeoutSecs', value })
      );
      expect(invalid.model).toMatchObject(limits);
      expect(invalid.toasts).toHaveLength(1);
    }
    const { model, run } = running(m);
    expect(trialRequest(run)).toMatchObject(limits);
    expect(
      step(model, M.SetTimeoutSecs({ field: 'checkTimeoutSecs', value: '9' }))
    ).toMatchObject(limits);
    const review = withVerdict('passed', 'prior', m);
    const refined = step({ ...review, refine: 'Add a test' }, M.RefineTrial());
    expect(trialRequest(refined.runs[0])).toMatchObject(limits);
  });

  it('sends no command when none was typed or the check is off', () => {
    // With nothing typed the engine detects and pins the check itself.
    expect(trialRequest(running().run)).toMatchObject({
      verifyCmd: null,
      setupCommand: null,
      autoVerify: true,
    });
    const typed = {
      ...trusted(),
      verifyCmd: 'make test',
      setupCommand: 'npm ci',
    };
    expect(
      trialRequest(running(step(typed, M.ToggleAutoVerify())).run)
    ).toMatchObject({ verifyCmd: null, setupCommand: null, autoVerify: false });
    const quiet = running(
      step(trusted(), M.SetMaxTurns({ value: 1 }), M.TogglePermissionPrompts())
    ).run;
    expect(trialRequest(quiet)).toMatchObject({
      maxTries: 1,
      promptPermissions: false,
    });
    // A question changes nothing, so it runs once with nothing to check.
    const asked = running(step(typed, M.AskQuestion())).run;
    expect(asked.mode).toBe('qa');
    expect(trialRequest(asked)).toMatchObject({
      verifyCmd: null,
      setupCommand: null,
      autoVerify: false,
      maxTries: 1,
    });
  });

  it('locks the settings while a run is in flight', () => {
    const { model } = running();
    const tried = step(
      model,
      M.SetVerifyCmd({ value: 'true' }),
      M.ToggleAutoVerify(),
      M.SetMaxTurns({ value: 1 }),
      M.TogglePermissionPrompts(),
      M.SelectModel({ id: 'other' })
    );
    expect(tried.verifyCmd).toBe(model.verifyCmd);
    expect(tried.selectedModelId).toBe(model.selectedModelId);
    expect(tried.autoVerify ?? true).toBe(true);
    expect(tried.maxTurns ?? 2).toBe(2);
    expect(tried.promptPermissions ?? true).toBe(true);
    expect(transition(model, M.RunAcpSingle()).toasts).toEqual([
      { title: 'A run is already in progress.', type: 'warning' },
    ]);
  });

  it('follows the engine step by step and keeps its own queue of permission prompts', () => {
    const { model, run } = running();
    expect(model.single.streamStatus).toBe('Preparing a private copy.');
    expect(model.harness).toEqual({
      steps: [],
      pinned: null,
      permissions: [],
      checking: false,
    });
    const progress = {
      steps: ['Preparing a private copy.', 'Agent attempt 1.'],
      pinned: { command: 'npm test', class: 'tests' as const },
      permissions: [],
      checking: false,
    };
    const first = { requestId: 'p1', title: 'Write src/cart.js' },
      second = { requestId: 'p2', title: 'Run npm test' };
    const asked = step(
      model,
      M.TrialProgressed({ id: run.id, progress }),
      M.PermissionAsked({ id: run.id, ...first }),
      M.PermissionAsked({ id: run.id, ...second }),
      // Engine progress knows nothing of the queue and must not empty it.
      M.TrialProgressed({
        id: run.id,
        progress: {
          ...progress,
          steps: [...progress.steps, 'Check in a fresh copy.'],
        },
      })
    );
    expect(asked.harness?.permissions).toEqual([first, second]);
    expect(asked.harness?.steps).toHaveLength(3);

    const allowed = transition(asked, M.AnswerPermission({ allow: true }));
    expect(args(allowed.jobs, 'AnswerPermission')).toEqual({
      requestId: 'p1',
      allow: true,
    });
    expect(allowed.model.harness?.permissions).toEqual([second]);
    const denied = transition(
      allowed.model,
      M.AnswerPermission({ allow: false })
    );
    expect(args(denied.jobs, 'AnswerPermission')).toEqual({
      requestId: 'p2',
      allow: false,
    });
    expect(denied.model.harness?.permissions).toEqual([]);
    expect(
      transition(denied.model, M.AnswerPermission({ allow: true })).jobs
    ).toEqual([]);

    // Events of a run this task does not own are dropped.
    const stray = step(
      model,
      M.PermissionAsked({ id: 'other-run', ...first }),
      M.TrialProgressed({ id: 'other-run', progress })
    );
    expect(stray.harness).toEqual(model.harness);
  });

  it('stops through the engine: waiting prompts are denied and the run stays until its receipt arrives', () => {
    const { model, run } = running();
    const asked = step(
      model,
      M.PermissionAsked({ id: run.id, requestId: 'p1', title: 'Write a' }),
      M.PermissionAsked({ id: run.id, requestId: 'p2', title: 'Write b' })
    );
    const stopping = transition(asked, M.CancelAcpRun({ id: run.id }));
    expect(
      stopping.jobs.map(job => [job.name, (job as { args?: unknown }).args])
    ).toEqual([
      ['AnswerPermission', { requestId: 'p1', allow: false }],
      ['AnswerPermission', { requestId: 'p2', allow: false }],
      ['CancelAcpRun', { id: run.id }],
    ]);
    // The engine still owns the copies, so the run is not over yet.
    expect(stopping.model.runs).toHaveLength(1);
    expect(stopping.model.single.streamStatus).toBe('Stopping…');
    expect(stopping.model.harness?.permissions).toEqual([]);
    expect(sheetState(stopping.model)).toBe('Running');
    const late = step(
      stopping.model,
      M.AcpChunk({ id: run.id, frame: frame('partial', 'Agent attempt 1.') })
    );
    expect(late.single).toMatchObject({
      rawMarkdown: 'partial',
      streamStatus: 'Stopping…',
    });
    const stopped = transition(
      late,
      M.TrialDone({
        id: run.id,
        frame: frame('', 'Run stopped. You stopped the run.'),
        receipt: receipt('run_stopped', run.id),
        files: [],
        error: null,
      })
    );
    expect(stopped.model.runs).toEqual([]);
    expect(stopped.model.review?.receipt.verdict_id).toBe('run_stopped');
    expect(stopped.toasts).toEqual([
      { title: 'Run stopped. You stopped the run.', type: 'error' },
    ]);
    expect(sheetState(stopped.model)).toBe('Result');
    expect(transition(model, M.CancelAcpRun({ id: 'other-run' })).jobs).toEqual(
      []
    );
  });

  it('puts the receipt on the card and words the toast by its verdict', () => {
    const { model, run } = running();
    const done = (id: VerdictId, base = model) =>
      transition(
        base,
        M.TrialDone({
          id: run.id,
          frame: frame(' Added the discount. '),
          receipt: receipt(id),
          files: files(id),
          error: null,
        })
      );
    const passed = done('passed');
    expect(passed.model).toMatchObject({
      runs: [],
      harness: null,
      view: 'workspace',
      reviewError: '',
    });
    expect(passed.model.review).toMatchObject({
      receipt: { verdict_id: 'passed', run_id: 'trial-1', green: true },
      answer: 'Added the discount.',
      error: null,
      activeId: 'src/cart.js',
    });
    // A result of the engine is never marked as a sample.
    expect(passed.model.review).not.toHaveProperty('sample');
    expect(passed.toasts).toEqual([
      { title: 'The check passed in a fresh copy.', type: 'success' },
    ]);
    expect(done('check_failed').toasts).toEqual([
      { title: 'The check failed.', type: 'error' },
    ]);
    expect(done('not_checked').toasts).toEqual([
      { title: 'No check ran.', type: 'warning' },
    ]);
    expect(done('passed_protected').toasts[0].type).toBe('warning');
    expect(done('no_change').model.review?.files).toEqual([]);
    const loud = { ...model, sfxEnabled: true };
    expect(names(done('passed', loud).jobs)).toEqual(['PlaySound']);
    expect(done('check_failed', loud).jobs).toEqual([]);
    expect(done('passed_protected', loud).jobs).toEqual([]);
  });

  it('shows the engine sentence when a run ends without a receipt, and Run again starts over', () => {
    const { model, run } = running();
    const error = 'Another session holds this folder: rw tui (pid 4242).';
    const failed = transition(
      model,
      M.TrialDone({
        id: run.id,
        frame: frame('', error),
        receipt: null,
        files: [],
        error,
      })
    );
    expect(failed.model).toMatchObject({
      runs: [],
      review: null,
      reviewError: error,
    });
    expect(sheetState(failed.model)).toBe('Failed');
    expect(failed.toasts).toEqual([{ title: error, type: 'error' }]);
    const again = transition(failed.model, M.RunAgain()).model;
    expect(again.runs).toHaveLength(1);
    expect(again.reviewError).toBe('');
    expect(again.runs[0].id).not.toBe(run.id);
    expect(sheetState(step(failed.model, M.EditGoal()))).toBe('Draft');
  });
});

describe('Live run', () => {
  const collect = (run: AppModel['runs'][number]) =>
    Effect.runPromise(Stream.runCollect(liveTurn(run).stream)).then(chunk =>
      Array.from(chunk)
    );

  it('sends the request to run_trial and turns engine events into progress, a prompt and one receipt', async () => {
    const { run } = running({ ...trusted(), setupCommand: 'npm ci' });
    vi.stubGlobal('window', { crypto: globalThis.crypto });
    const calls: [string, Record<string, unknown>][] = [];
    mockIPC((command, payload) => {
      calls.push([command, payload as Record<string, unknown>]);
      if (command === 'trial_files') return files('passed');
      if (command !== 'run_trial') throw Error('Unexpected ' + command);
      const channel = (payload as { onEvent: Channel<TrialEvent> }).onEvent;
      expect(channel).toBeInstanceOf(Channel);
      const events: TrialEvent[] = [
        { type: 'pinned', data: { command: 'npm test', class: 'tests' } },
        { type: 'step', data: 'Preparing a private copy.' },
        { type: 'step', data: 'Agent attempt 1.' },
        { type: 'agent', data: { type: 'thoughtDelta', data: 'Reading.' } },
        { type: 'agent', data: { type: 'textDelta', data: 'Adding it.' } },
        {
          type: 'permission',
          data: { request_id: 'p1', title: 'Write src/cart.js' },
        },
        { type: 'step', data: 'Setup in a fresh copy.' },
        { type: 'check', data: 'added 3 packages\n' },
        { type: 'step', data: 'Check in a fresh copy.' },
        { type: 'check', data: '\x1b[32mok 1\x1b[0m\x1b]0;owned\x07\n' },
      ];
      for (const event of events) channel.onmessage(event);
      return receipt('passed', run.id);
    });
    const messages = await collect(run);
    expect(calls.map(([command]) => command)).toEqual([
      'run_trial',
      'trial_files',
    ]);
    expect(calls[0][1].req).toEqual(trialRequest(run));
    expect(calls[1][1]).toEqual({ rootPath: '/repo', trialId: run.id });

    const tags = messages.map(m => m._tag);
    expect(tags.filter(t => t === 'TrialDone')).toHaveLength(1);
    expect(tags.at(-1)).toBe('TrialDone');
    expect(messages.find(m => m._tag === 'PermissionAsked')).toEqual(
      M.PermissionAsked({
        id: run.id,
        requestId: 'p1',
        title: 'Write src/cart.js',
      })
    );
    const progress = messages.filter(m => m._tag === 'TrialProgressed');
    expect(progress.at(-1)).toMatchObject({
      id: run.id,
      progress: {
        pinned: { command: 'npm test', class: 'tests' },
        steps: [
          'Preparing a private copy.',
          'Agent attempt 1.',
          'Setup in a fresh copy.',
          'Check in a fresh copy.',
        ],
        checking: true,
      },
    });
    const done = messages.at(-1)!;
    if (done._tag !== 'TrialDone') throw Error('Expected the receipt');
    expect(done).toMatchObject({
      id: run.id,
      error: null,
      receipt: { run_id: run.id, verdict_id: 'passed' },
      frame: {
        rawMarkdown: 'Adding it.',
        thought: 'Reading.',
        streamStatus: 'The check passed in a fresh copy.',
      },
    });
    expect(done.files).toEqual(files('passed'));

    // The transcript belongs to this run. The check replaces the setup output.
    expect(check.owner()).toBe(run.id);
    let text = '';
    check.subscribe(bytes => {
      if (bytes) text += new TextDecoder().decode(bytes);
    })();
    expect(text).toContain('$ npm test');
    expect(text).not.toContain('added 3 packages');
    expect(text).toContain('\x1b[32mok 1\x1b[0m');
    expect(text).not.toContain('\x1b]0;');
    expect(text).toMatch(/exit 0\x1b\[0m\r\n$/);
  });

  it('continues a result through refine_trial with the trial it refines', async () => {
    const base = {
      ...withVerdict('check_failed', 'trial-1'),
      refine: ' Keep the old rate under $100. ',
    };
    const refining = step(base, M.RefineTrial());
    const [run] = refining.runs;
    expect(run).toMatchObject({
      refineOf: 'trial-1',
      prompt: 'Keep the old rate under $100.',
      mode: 'edit',
    });
    vi.stubGlobal('window', { crypto: globalThis.crypto });
    const calls: [string, Record<string, unknown>][] = [];
    mockIPC((command, payload) => {
      calls.push([command, payload as Record<string, unknown>]);
      return command === 'trial_files'
        ? files('passed')
        : receipt('passed', 'trial-2');
    });
    const messages = await collect(run);
    expect(calls.map(([command]) => command)).toEqual([
      'refine_trial',
      'trial_files',
    ]);
    expect(calls[0][1]).toMatchObject({
      req: trialRequest(run),
      trialId: 'trial-1',
    });
    expect(calls[0][1].onEvent).toBeInstanceOf(Channel);
    // The files come from the new trial, not the one it replaced.
    expect(calls[1][1]).toEqual({ rootPath: '/repo', trialId: 'trial-2' });
    expect(messages.at(-1)).toMatchObject({
      _tag: 'TrialDone',
      receipt: { run_id: 'trial-2' },
    });
  });

  it('reports the engine error as the result of a run that could not start', async () => {
    const { run } = running();
    vi.stubGlobal('window', { crypto: globalThis.crypto });
    mockIPC(() => {
      throw 'This folder is not trusted yet.\x1b[2J';
    });
    const messages = await collect(run);
    expect(messages.at(-1)).toMatchObject({
      _tag: 'TrialDone',
      receipt: null,
      files: [],
      error: 'This folder is not trusted yet.',
    });
  });

  it('asks the engine to stop the trial when the run leaves the model', async () => {
    const { run } = running();
    vi.stubGlobal('window', { crypto: globalThis.crypto });
    const calls: [string, unknown][] = [];
    let release = (_: TrialReceipt) => {};
    mockIPC((command, payload) => {
      calls.push([command, payload]);
      if (command === 'cancel_trial') {
        // The engine ends the run it was asked to stop.
        release(receipt('run_stopped', run.id));
        return true;
      }
      const channel = (payload as { onEvent: Channel<TrialEvent> }).onEvent;
      channel.onmessage({ type: 'step', data: 'Agent attempt 1.' });
      return new Promise<TrialReceipt>(resolve => (release = resolve));
    });
    const fiber = Effect.runFork(Stream.runCollect(liveTurn(run).stream));
    await tick(20);
    await Effect.runPromise(Fiber.interrupt(fiber));
    await tick();
    expect(calls.map(([command]) => command)).toEqual([
      'run_trial',
      'cancel_trial',
    ]);
    expect(calls[1][1]).toEqual({ runId: run.id });
  });

  it('runs nothing outside the desktop app and says so', async () => {
    const { run } = running();
    vi.stubGlobal('window', {});
    const messages = await collect(run);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      _tag: 'TrialDone',
      receipt: null,
      error: 'Open Repo Wizard on desktop to run an agent.',
    });
  });
});

describe('Refine', () => {
  const follow = (m: AppModel, text = 'Round to cents.') =>
    step(m, M.SetField({ field: 'refine', value: text }));

  it('continues from the result on the card and replaces its verdict', () => {
    const before = follow(withVerdict('check_failed', 'trial-1'));
    const refining = transition(before, M.RefineTrial());
    expect(refining.jobs).toEqual([]);
    const [run] = refining.model.runs;
    expect(run).toMatchObject({
      refineOf: 'trial-1',
      prompt: 'Round to cents.',
    });
    // The goal of the task is unchanged and the earlier result is still held.
    expect(refining.model.instructions).toBe(before.instructions);
    expect(refining.model.review?.receipt.run_id).toBe('trial-1');
    expect(sheetState(refining.model)).toBe('Running');

    const done = transition(
      refining.model,
      M.TrialDone({
        id: run.id,
        frame: frame('Rounded.'),
        receipt: receipt('passed', 'trial-2'),
        files: files('passed'),
        error: null,
      })
    );
    expect(done.model.review).toMatchObject({
      receipt: { run_id: 'trial-2', verdict_id: 'passed' },
      answer: 'Rounded.',
      error: null,
    });
    expect(done.model.refine).toBe('');
    // The replaced trial is removed from the engine's store.
    expect(args(done.jobs, 'ForgetTrial')).toEqual({
      rootPath: '/repo',
      trialId: 'trial-1',
    });
    expect(done.toasts).toEqual([
      { title: 'The check passed in a fresh copy.', type: 'success' },
    ]);
  });

  it('keeps the earlier result when the follow-up is stopped or fails', () => {
    const refining = step(
      follow(withVerdict('passed', 'trial-1')),
      M.RefineTrial()
    );
    const [run] = refining.runs;
    const stopped = transition(
      refining,
      M.TrialDone({
        id: run.id,
        frame: frame(),
        receipt: receipt('run_stopped', 'trial-2'),
        files: [],
        error: null,
      })
    );
    expect(stopped.model.review).toMatchObject({
      receipt: { run_id: 'trial-1', verdict_id: 'passed', green: true },
      error:
        'Run stopped. You stopped the run. The earlier result is unchanged.',
    });
    // The stopped attempt is the one that is removed.
    expect(args(stopped.jobs, 'ForgetTrial')).toEqual({
      rootPath: '/repo',
      trialId: 'trial-2',
    });
    expect(stopped.model.refine).toBe('Round to cents.');
    expect(stopped.toasts).toEqual([
      {
        title: 'Refine stopped. The earlier result is unchanged.',
        type: 'warning',
      },
    ]);

    const failed = transition(
      refining,
      M.TrialDone({
        id: run.id,
        frame: frame(),
        receipt: null,
        files: [],
        error: 'The agent exited with code 3.',
      })
    );
    expect(failed.model.review).toMatchObject({
      receipt: { run_id: 'trial-1' },
      error: 'The agent exited with code 3.',
    });
    // The engine is asked whether the earlier result still stands.
    expect(names(failed.jobs)).toEqual(['RecheckTrial']);
    expect(sheetState(failed.model)).toBe('Result');
  });

  it('refuses with a reason when there is nothing to continue from', () => {
    const warn = (m: AppModel) => transition(m, M.RefineTrial());
    const empty = warn(withVerdict('passed'));
    expect(empty.model.runs).toEqual([]);
    expect(empty.toasts).toEqual([
      { title: 'Write a follow-up first.', type: 'warning' },
    ]);
    for (const id of [
      'stale',
      'refused',
      'no_change',
      'run_stopped',
    ] as const) {
      const off = warn(follow(withVerdict(id)));
      expect(off.model.runs, id).toEqual([]);
      expect(off.toasts, id).toEqual([
        {
          title: 'Only a change that is not yet accepted can be refined.',
          type: 'warning',
        },
      ]);
    }
    const sampled = warn(follow(sample({ state: 'passed' })));
    expect(sampled.model.runs).toEqual([]);
    expect(sampled.toasts).toEqual([
      {
        title: 'The sample has no agent.',
        type: 'warning',
      },
    ]);
    // Without a connected agent the press opens agent setup.
    const cold = { ...follow(withVerdict('passed')), probes: [] };
    expect(warn(cold).model).toMatchObject({ runs: [], modal: 'acp' });
    // A second run cannot start over an open result.
    expect(transition(withVerdict('passed'), M.RunAcpSingle()).toasts).toEqual([
      { title: 'Accept or discard the current change first.', type: 'warning' },
    ]);
  });
});

describe('Accept, Undo, Done and Discard', () => {
  const target = { owner: '', rootPath: '/repo', trialId: 'trial-1' };

  it('accepts a green result as it is and anything else only with explicit approval', () => {
    const green = transition(withVerdict('passed'), M.AcceptTrial());
    expect(names(green.jobs)).toEqual(['AcceptTrial']);
    expect(args(green.jobs, 'AcceptTrial')).toEqual({
      ...target,
      allowNonGreen: false,
      subset: null,
    });
    expect(green.model.reviewBusy).toBe(true);
    // A second press while the engine writes does nothing.
    expect(transition(green.model, M.AcceptTrial()).jobs).toEqual([]);
    for (const id of [
      'passed_protected',
      'no_tests_ran',
      'non_test_check',
      'not_checked',
      'check_failed',
      'check_not_run',
    ] as const)
      expect(
        args(transition(withVerdict(id), M.AcceptTrial()).jobs, 'AcceptTrial'),
        id
      ).toEqual({ ...target, allowNonGreen: true, subset: null });
  });

  it('never sends Accept for a result that is out of date, refused or empty', () => {
    const reasons: [VerdictId, string][] = [
      [
        'stale',
        'The folder changed after this result. Run again to check the current files.',
      ],
      ['refused', 'It replaces src/cart.js with a symlink.'],
      ['no_change', 'This result cannot be accepted.'],
      ['run_stopped', 'This result cannot be accepted.'],
    ];
    for (const [id, title] of reasons)
      for (const msg of [
        M.AcceptTrial(),
        M.AcceptFile({ path: 'src/cart.js' }),
      ]) {
        const tried = transition(withVerdict(id), msg);
        expect(tried.jobs, id).toEqual([]);
        expect(tried.toasts, id).toEqual([{ title, type: 'warning' }]);
        expect(tried.model.reviewBusy).toBe(false);
      }
  });

  it('applies one file by its recorded path and marks it as approved without a check', () => {
    const hostile = 'src/\u202Etrac.js';
    const base = withVerdict('passed');
    const named: AppModel = {
      ...base,
      review: {
        ...base.review!,
        receipt: {
          ...base.review!.receipt,
          operations: base.review!.receipt.operations.map((op, i) =>
            i === 0 ? { ...op, path: hostile } : op
          ),
        },
        // The engine lists the sanitized name.
        files: base.review!.files.map((f, i) =>
          i === 0 ? { ...f, path: 'src/trac.js' } : f
        ),
      },
    };
    const one = transition(named, M.AcceptFile({ path: 'src/trac.js' }));
    expect(args(one.jobs, 'AcceptTrial')).toEqual({
      ...target,
      allowNonGreen: true,
      subset: [hostile],
    });
    expect(
      transition(named, M.AcceptFile({ path: 'src/nope.js' })).jobs
    ).toEqual([]);
    // A change of one file has no subset to pick.
    const single: AppModel = {
      ...base,
      review: {
        ...base.review!,
        receipt: {
          ...base.review!.receipt,
          operations: base.review!.receipt.operations.slice(0, 1),
        },
      },
    };
    const refused = transition(single, M.AcceptFile({ path: 'src/cart.js' }));
    expect(refused.jobs).toEqual([]);
    expect(refused.toasts[0].title).toBe(
      'This is the only changed file. Use Accept.'
    );
  });

  it('shows the applied receipt, and keeps green only when the whole checked change was written', () => {
    const asking = transition(withVerdict('passed'), M.AcceptTrial()).model;
    const applied = receipt('applied');
    const done = transition(
      { ...asking, view: 'review' },
      M.TrialUpdated({ owner: '', receipt: applied })
    );
    expect(done.model).toMatchObject({ reviewBusy: false, view: 'workspace' });
    expect(done.model.review?.receipt).toMatchObject({
      verdict_id: 'applied',
      green: true,
    });
    expect(done.toasts).toEqual([
      { title: 'Applied 2 files. Undo is available.', type: 'success' },
    ]);
    // A subset comes back partial, with only its own file.
    const partial = receipt('applied', 'trial-1', {
      partial: true,
      green: false,
      operations: applied.operations.slice(0, 1),
      verdict_sentence:
        'Applied 1 files without checking this subset. Undo is available.',
    });
    const part = transition(
      asking,
      M.TrialUpdated({
        owner: '',
        receipt: partial,
        files: files('passed').slice(0, 1),
      })
    );
    expect(part.model.review?.files).toHaveLength(1);
    expect(part.toasts).toEqual([
      {
        title:
          'Applied 1 files without checking this subset. Undo is available.',
        type: 'info',
      },
    ]);
    // An answer for a result that is no longer on the card changes nothing.
    const stray = transition(
      asking,
      M.TrialUpdated({ owner: '', receipt: receipt('applied', 'trial-9') })
    );
    expect(stray.model.review?.receipt.verdict_id).toBe('passed');
    expect(stray.model.reviewBusy).toBe(false);
  });

  it('says why a write was refused and shows the state the engine reports', () => {
    const asking = transition(withVerdict('passed'), M.AcceptTrial()).model;
    const error = 'src/cart.js is read-only. Nothing was written.';
    const refused = transition(
      asking,
      M.TrialUpdated({ owner: '', receipt: receipt('passed'), error })
    );
    expect(refused.model.review).toMatchObject({
      receipt: { verdict_id: 'passed' },
      error,
    });
    expect(refused.model.reviewBusy).toBe(false);
    expect(refused.toasts).toEqual([{ title: error, type: 'error' }]);
    // The reason stays while the verdict it explains stays.
    const same = transition(
      refused.model,
      M.TrialUpdated({ owner: '', receipt: receipt('passed') })
    ).model;
    expect(same.review?.error).toBe(error);
    const moved = transition(
      refused.model,
      M.TrialUpdated({ owner: '', receipt: receipt('stale') })
    );
    expect(moved.model.review?.error).toBeNull();
    expect(moved.toasts).toEqual([
      {
        title: 'The folder changed. Review src/cart.js and run again.',
        type: 'warning',
      },
    ]);
    // A call that fails outright lands on the card too.
    const broken = transition(
      asking,
      M.Failed({
        scope: 'trial',
        error: 'The engine did not answer.',
        owner: '',
      })
    ).model;
    expect(broken.review?.error).toBe('The engine did not answer.');
    expect(broken.reviewBusy).toBe(false);
  });

  it('undoes only an applied change and reloads the folder', () => {
    const applied = step(
      withVerdict('passed'),
      M.AcceptTrial(),
      M.TrialUpdated({ owner: '', receipt: receipt('applied') })
    );
    const undoing = transition(applied, M.UndoTrial());
    expect(args(undoing.jobs, 'UndoTrial')).toEqual(target);
    const undone = transition(
      undoing.model,
      M.TrialUndone({ owner: '', restored: 2 })
    );
    expect(undone.model).toMatchObject({ review: null, reviewBusy: false });
    expect(undone.toasts).toEqual([
      { title: 'Undo restored 2 files.', type: 'success' },
    ]);
    expect(names(undone.jobs)).toContain('RefreshFiles');
    expect(sheetState(undone.model)).toBe('Draft');
    const nothing = transition(withVerdict('passed'), M.UndoTrial());
    expect(nothing.jobs).toEqual([]);
    expect(nothing.toasts[0].title).toBe(
      'Nothing was applied, so there is nothing to undo.'
    );
    // The folder moved past the applied change: the engine would refuse.
    const moved = step(
      applied,
      M.TrialUpdated({
        owner: '',
        receipt: receipt('stale', 'trial-1', { prior_verdict: 'applied' }),
      })
    );
    const refused = transition(moved, M.UndoTrial());
    expect(refused.jobs).toEqual([]);
    expect(refused.toasts[0].title).toBe(
      'The folder changed since Accept. Undo is refused.'
    );
  });

  it('keeps the undo journal on Done and deletes an unwritten change on Discard', () => {
    const applied = step(
      withVerdict('passed'),
      M.AcceptTrial(),
      M.TrialUpdated({ owner: '', receipt: receipt('applied') })
    );
    const done = transition(applied, M.FinishReview());
    expect(args(done.jobs, 'DismissTrial')).toEqual({
      ...target,
      applied: true,
      rerun: false,
    });
    // Discard is for a change that was never written.
    expect(transition(applied, M.DiscardTrial()).jobs).toEqual([]);
    const discard = transition(withVerdict('check_failed'), M.DiscardTrial());
    expect(args(discard.jobs, 'DismissTrial')).toEqual({
      ...target,
      applied: false,
      rerun: false,
    });
    const closed = transition(discard.model, M.ReviewFinished({ owner: '' }));
    expect(closed.model).toMatchObject({ review: null, reviewBusy: false });
    expect(sheetState(closed.model)).toBe('Draft');
    expect(closed.model.instructions).toBe(discard.model.instructions);
    // The Discard button asks first.
    const asked = step(
      withVerdict('passed'),
      M.RequestConfirmation({ intent: { _tag: 'Discard' } })
    );
    expect(asked.confirmation).toEqual({ _tag: 'Discard' });
    expect(step(asked, M.CancelConfirmation()).review).not.toBeNull();
    expect(names(transition(asked, M.Confirm()).jobs)).toEqual([
      'DismissTrial',
    ]);
  });

  it('replaces a result on Run again and returns to the goal on Edit goal', () => {
    const stale = withVerdict('stale');
    const again = transition(stale, M.RunAgain());
    expect(args(again.jobs, 'DismissTrial')).toEqual({
      ...target,
      applied: false,
      rerun: true,
    });
    const rerun = transition(
      again.model,
      M.ReviewFinished({ owner: '', rerun: true })
    ).model;
    expect(rerun.review).toBeNull();
    expect(rerun.runs).toHaveLength(1);
    expect(rerun.runs[0].refineOf).toBeNull();
    expect(
      args(
        transition(withVerdict('refused'), M.EditGoal()).jobs,
        'DismissTrial'
      )
    ).toMatchObject({ applied: false, rerun: false });
    // Written files are settled with Undo or Done, not by running over them.
    const applied = step(
      withVerdict('passed'),
      M.AcceptTrial(),
      M.TrialUpdated({ owner: '', receipt: receipt('applied') })
    );
    const blocked = transition(applied, M.RunAgain());
    expect(blocked.jobs).toEqual([]);
    expect(blocked.toasts[0].title).toBe(
      'Undo or finish the applied change first.'
    );
    expect(transition(applied, M.EditGoal()).jobs).toEqual([]);
  });

  it('acts in memory in the sample and writes nothing', () => {
    const shown = sample({ state: 'passed' });
    const accepted = transition(shown, M.AcceptTrial());
    expect(accepted.jobs).toEqual([]);
    expect(accepted.model.review?.receipt).toMatchObject({
      verdict_id: 'applied',
      green: true,
    });
    expect(accepted.toasts).toEqual([
      {
        title: 'Sample: applied in memory. Your disk is untouched.',
        type: 'info',
      },
    ]);
    const undone = transition(accepted.model, M.UndoTrial());
    expect(undone.jobs).toEqual([]);
    expect(undone.model.review).toBeNull();
    for (const msg of [M.FinishReview(), M.RecheckTrial()])
      expect(transition(accepted.model, msg).jobs).toEqual([]);
    expect(transition(shown, M.DiscardTrial()).jobs).toEqual([]);
    expect(step(shown, M.DiscardTrial()).review).toBeNull();
  });
});

describe('Engine calls', () => {
  const stub = (answer: (command: string, payload: unknown) => unknown) => {
    const calls: [string, unknown][] = [];
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: {
        invoke: async (command: string, payload: unknown) => {
          calls.push([command, payload]);
          return answer(command, payload);
        },
      },
    });
    return calls;
  };
  const job = (m: AppModel, msg: AppMessage) => transition(m, msg).jobs[0];

  it('accepts by trial id, with the approval flag and the subset', async () => {
    const calls = stub(command =>
      command === 'accept_trial' ? receipt('applied') : files('passed')
    );
    expect(await settle(job(withVerdict('passed'), M.AcceptTrial()))).toEqual(
      M.TrialUpdated({ owner: '', receipt: receipt('applied') })
    );
    expect(calls).toEqual([
      [
        'accept_trial',
        { trialId: 'trial-1', allowNonGreen: false, subsetPaths: null },
      ],
    ]);
    calls.length = 0;
    const one = await settle(
      job(withVerdict('passed'), M.AcceptFile({ path: 'src/cart.js' }))
    );
    expect(calls).toEqual([
      [
        'accept_trial',
        {
          trialId: 'trial-1',
          allowNonGreen: true,
          subsetPaths: ['src/cart.js'],
        },
      ],
      ['trial_files', { rootPath: '/repo', trialId: 'trial-1' }],
    ]);
    expect(one).toMatchObject({ _tag: 'TrialUpdated', files: files('passed') });
  });

  it('asks the engine for the state of the change after a refused write', async () => {
    const calls = stub(command => {
      if (command === 'accept_trial')
        throw 'src/cart.js is read-only. Nothing was written.';
      return receipt('passed');
    });
    expect(await settle(job(withVerdict('passed'), M.AcceptTrial()))).toEqual(
      M.TrialUpdated({
        owner: '',
        receipt: receipt('passed'),
        error: 'src/cart.js is read-only. Nothing was written.',
      })
    );
    expect(calls.map(([command]) => command)).toEqual([
      'accept_trial',
      'get_trial',
    ]);
    expect(calls[1][1]).toEqual({ rootPath: '/repo', trialId: 'trial-1' });
    // When even that fails the first reason is the one reported.
    stub(() => {
      throw 'The engine is gone.';
    });
    expect(await settle(job(withVerdict('passed'), M.AcceptTrial()))).toEqual(
      M.Failed({ scope: 'trial', error: 'The engine is gone.', owner: '' })
    );
  });

  it('undoes, finishes and discards through their own commands', async () => {
    const applied = step(
      withVerdict('passed'),
      M.AcceptTrial(),
      M.TrialUpdated({ owner: '', receipt: receipt('applied') })
    );
    const calls = stub(command =>
      command === 'undo_trial' ? { run_id: 'trial-1', restored_files: 2 } : null
    );
    expect(await settle(job(applied, M.UndoTrial()))).toEqual(
      M.TrialUndone({ owner: '', restored: 2 })
    );
    expect(await settle(job(applied, M.FinishReview()))).toEqual(
      M.ReviewFinished({ owner: '', rerun: false })
    );
    expect(
      await settle(job(withVerdict('not_checked'), M.DiscardTrial()))
    ).toEqual(M.ReviewFinished({ owner: '', rerun: false }));
    expect(calls).toEqual([
      ['undo_trial', { trialId: 'trial-1' }],
      ['finish_trial', { rootPath: '/repo', trialId: 'trial-1' }],
      ['discard_trial', { rootPath: '/repo', trialId: 'trial-1' }],
    ]);
    // A result the engine no longer holds still closes.
    stub(() => {
      throw 'Unknown trial.';
    });
    expect(
      await settle(job(withVerdict('not_checked'), M.DiscardTrial()))
    ).toEqual(M.ReviewFinished({ owner: '', rerun: false }));
  });

  it('runs one engine call per folder at a time', async () => {
    let open = 0,
      most = 0;
    const order: string[] = [];
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: {
        invoke: async (command: string, payload: { rootPath?: string }) => {
          open++;
          most = Math.max(most, open);
          order.push(command + ':' + (payload.rootPath ?? ''));
          await tick(command === 'get_trial' ? 15 : 1);
          open--;
          return command === 'trial_files' ? [] : receipt('passed');
        },
      },
    });
    const api = await import('../../services/tauriApi');
    await Promise.all([
      api.getTrial('/repo', 'a'),
      api.trialFiles('/repo', 'a'),
      api.reclaimTrialState('/repo'),
    ]);
    // The engine refuses a second caller for a folder, so they queue.
    expect(most).toBe(1);
    expect(order).toEqual([
      'get_trial:/repo',
      'trial_files:/repo',
      'reclaim_trial_state:/repo',
    ]);
    // Another folder does not wait.
    open = most = 0;
    await Promise.all([
      api.getTrial('/repo', 'a'),
      api.getTrial('/other', 'b'),
    ]);
    expect(most).toBe(2);
  });

  it('asks which check the engine would pin', async () => {
    const calls = stub(() => ({ command: 'cargo test', class: 'tests' }));
    const loaded = transition(trusted(), M.ResetVerifyCmd());
    expect(names(loaded.jobs)).toEqual(['DetectCheck']);
    const detected = await settle(loaded.jobs[0]);
    expect(calls).toEqual([['detect_trial_check', { rootPath: '/repo' }]]);
    expect(step(loaded.model, detected!).detected).toEqual({
      command: 'cargo test',
      class: 'tests',
    });
    // An answer for a folder that is no longer open is dropped.
    expect(
      step(
        loaded.model,
        M.CheckDetected({
          rootPath: '/elsewhere',
          check: { command: 'make test', class: 'tests' },
        })
      ).detected
    ).toEqual(loaded.model.detected);
  });
});

describe('Folder changes', () => {
  const changed = M.FileChanged({ rootPath: '/repo', paths: ['src/cart.js'] });

  it('asks the engine whether the result still matches the folder, once per burst', () => {
    const first = transition(withVerdict('passed'), changed);
    expect(names(first.jobs)).toEqual(['RecheckTrial', 'RefreshFiles']);
    expect(args(first.jobs, 'RecheckTrial')).toEqual({
      owner: '',
      rootPath: '/repo',
      trialId: 'trial-1',
    });
    expect(first.model.recheck).toBe('busy');
    // A second edit while the first answer is out asks again afterwards.
    const second = transition(first.model, changed);
    expect(names(second.jobs)).not.toContain('RecheckTrial');
    expect(second.model.recheck).toBe('dirty');
    const answered = transition(
      second.model,
      M.TrialUpdated({ owner: '', receipt: receipt('passed') })
    );
    expect(names(answered.jobs)).toEqual(['RecheckTrial']);
    expect(answered.model.recheck).toBe('busy');
    expect(answered.model.review?.receipt.verdict_id).toBe('passed');
  });

  it('turns the card stale on the engine answer and takes Accept away', () => {
    const asked = transition(withVerdict('passed'), changed).model;
    const stale = transition(
      asked,
      M.TrialUpdated({ owner: '', receipt: receipt('stale') })
    );
    expect(stale.model.review?.receipt).toMatchObject({
      verdict_id: 'stale',
      green: false,
      stale_paths: ['src/cart.js'],
    });
    expect(stale.toasts).toEqual([
      {
        title: 'The folder changed. Review src/cart.js and run again.',
        type: 'warning',
      },
    ]);
    expect(transition(stale.model, M.AcceptTrial()).jobs).toEqual([]);
    // Nothing is asked without a result, for another folder, or in the sample.
    expect(names(transition(trusted(), changed).jobs)).toEqual([
      'RefreshFiles',
    ]);
    expect(
      transition(
        withVerdict('passed'),
        M.FileChanged({ rootPath: '/elsewhere', paths: ['a'] })
      ).jobs
    ).toEqual([]);
    expect(
      names(
        transition(
          sample({ state: 'passed' }),
          M.FileChanged({ rootPath: sample().rootPath, paths: ['a'] })
        ).jobs
      )
    ).not.toContain('RecheckTrial');
  });

  it('folds a burst of watcher events into one batch that drops no path', () => {
    vi.useFakeTimers();
    try {
      const batches: string[][] = [];
      const batch = collectChanges(paths => batches.push(paths), 450);
      batch.add(['src/cart.js']);
      vi.advanceTimersByTime(300);
      batch.add(['README.md', 'src/cart.js']);
      vi.advanceTimersByTime(449);
      expect(batches).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(batches).toEqual([['src/cart.js', 'README.md']]);
      batch.add(['docs/notes.md']);
      vi.advanceTimersByTime(450);
      expect(batches[1]).toEqual(['docs/notes.md']);
      // A stopped watcher reports nothing more.
      batch.add(['late.md']);
      batch.stop();
      vi.advanceTimersByTime(1000);
      expect(batches).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Opening a folder', () => {
  const tree = { name: 'repo', path: '/repo', isDirectory: true, children: [] };
  /** The task list of a folder that was opened from disk. */
  const threaded = () => {
    const { threads, activeThreadId, worktrees } = open(project).model;
    return { threads, activeThreadId, worktrees };
  };
  const open = (saved: Parameters<typeof M.LoadedWorkspace>[0]['project']) =>
    transition(
      { ...initialModel(), loading: true },
      M.LoadedWorkspace({
        rootPath: '/repo',
        version: 0,
        tree,
        project: saved,
        worktrees: [localTree('/repo')],
      })
    );

  it('recovers interrupted sessions and asks which check the engine would pin', () => {
    const opened = open(project);
    expect(names(opened.jobs)).toEqual(
      expect.arrayContaining(['ReclaimTrials', 'DetectCheck'])
    );
    expect(args(opened.jobs, 'ReclaimTrials')).toEqual({
      folders: [{ rootPath: '/repo', known: [] }],
    });
    expect(args(opened.jobs, 'DetectCheck')).toEqual({ rootPath: '/repo' });
    // No agent starts and no trust is asked by opening a folder.
    expect(names(opened.jobs)).not.toContain('CheckTrust');
    expect(names(opened.jobs)).not.toContain('ProbeAcp');
    expect(opened.model.runs).toEqual([]);
  });

  it('calls reclaim first, then reloads each saved result with its files', async () => {
    const calls: [string, unknown][] = [];
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: {
        invoke: async (command: string, payload: { trialId?: string }) => {
          calls.push([command, payload]);
          if (command === 'reclaim_trial_state')
            return receipt('applied', 'trial-last');
          if (command === 'get_trial') {
            if (payload.trialId === 'trial-gone') throw 'Unknown trial.';
            return receipt('stale', payload.trialId);
          }
          return files('passed');
        },
      },
    });
    const { Reclaim } = await import('./results');
    const found = await settle(
      Reclaim.make({
        folders: [{ rootPath: '/repo', known: ['trial-1', 'trial-gone'] }],
      })
    );
    expect(calls.map(([command, payload]) => [command, payload])).toEqual([
      ['reclaim_trial_state', { rootPath: '/repo' }],
      ['get_trial', { rootPath: '/repo', trialId: 'trial-1' }],
      ['trial_files', { rootPath: '/repo', trialId: 'trial-1' }],
      ['get_trial', { rootPath: '/repo', trialId: 'trial-gone' }],
      ['trial_files', { rootPath: '/repo', trialId: 'trial-last' }],
    ]);
    expect(found).toMatchObject({
      _tag: 'TrialsReclaimed',
      gone: ['trial-gone'],
      found: [
        {
          rootPath: '/repo',
          receipt: { run_id: 'trial-1', verdict_id: 'stale' },
        },
        { rootPath: '/repo', receipt: { run_id: 'trial-last' } },
      ],
    });
  });

  it('puts a recovered result back on a task of its folder and drops one the engine no longer holds', () => {
    const base = withVerdict('passed', 'trial-1', {
      ...trusted(),
      ...threaded(),
    });
    const m = step(base, M.NewThread());
    expect(m.threads).toHaveLength(2);
    const first = m.threads.find(s => s.review)!,
      second = m.threads.find(s => !s.review)!;
    expect(first.review?.receipt.run_id).toBe('trial-1');
    expect(m.activeThreadId).toBe(second.id);
    expect(reclaimTargets(m)).toEqual([
      { rootPath: '/repo', known: ['trial-1'] },
    ]);

    // The saved pointer is refreshed with the engine's current receipt and files.
    const refreshed = step(
      m,
      M.TrialsReclaimed({
        found: [
          {
            rootPath: '/repo',
            receipt: receipt('stale', 'trial-1'),
            files: files('passed'),
          },
          {
            rootPath: '/repo',
            receipt: receipt('applied', 'trial-crashed'),
            files: files('passed'),
          },
        ],
        gone: [],
      })
    );
    expect(
      refreshed.threads.find(s => s.id === first.id)?.review
    ).toMatchObject({
      receipt: { run_id: 'trial-1', verdict_id: 'stale' },
      files: files('passed'),
    });
    // A result no task held, from a session that ended mid-way, is shown again.
    expect(refreshed.activeThreadId).toBe(second.id);
    expect(refreshed.review?.receipt).toMatchObject({
      run_id: 'trial-crashed',
      verdict_id: 'applied',
    });
    expect(sheetState(refreshed)).toBe('Result');

    const gone = step(
      m,
      M.SelectThread({ id: first.id }),
      M.TrialsReclaimed({ found: [], gone: ['trial-1'] })
    );
    expect(gone.review).toBeNull();
    expect(gone.threads.every(s => !s.review)).toBe(true);
    expect(sheetState(gone)).toBe('Draft');
  });
});

describe('Shared words with the engine', () => {
  it('keeps the verdict ids, the receipt fields and the trust notice in step with Rust', () => {
    const engine = rust();
    const checks = readFileSync(
      'src-tauri/src/services/trial_check.rs',
      'utf8'
    );
    const variants = Array.from(
      /pub enum VerdictId \{([^}]*)\}/
        .exec(checks)![1]
        .matchAll(/\b([A-Z]\w+)\b/g),
      m => m[1].replace(/(?!^)([A-Z])/g, '_$1').toLowerCase()
    );
    expect(variants.sort()).toEqual([...verdictIds].sort());
    expect(Object.keys(receipt('passed')).sort()).toEqual(
      fieldsOf(engine, 'TrialReceipt').sort()
    );
    expect(fieldsOf(engine, 'TrialFile')).toEqual(['path', 'before', 'after']);
    expect(fieldsOf(engine, 'UndoResult')).toEqual([
      'run_id',
      'restored_files',
    ]);
    expect(fieldsOf(checks, 'DetectedCheck')).toEqual(['command', 'class']);
    const sources = readdirSync('src-tauri/src/services')
      .filter(name => name.endsWith('.rs'))
      .map(name => readFileSync('src-tauri/src/services/' + name, 'utf8'));
    expect(sources.some(source => source.includes(TRUST_NOTICE))).toBe(true);
    expect(NOTICE).toBe(TRUST_NOTICE);
  });
});
