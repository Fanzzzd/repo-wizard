import { readdirSync, readFileSync } from 'node:fs';
import { Channel } from '@tauri-apps/api/core';
import { mockIPC } from '@tauri-apps/api/mocks';
import { Effect, Fiber, Schema, Stream } from 'effect';
import { HtmlScene } from 'effect/ui/html/testing';
import { Locator } from 'effect/ui/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { verdictFixture } from '#lib/demo_workspace';
import type {
  AcpDiscoveredAgent,
  AcpProbeResult,
  TrialEvent,
  TaskEvent,
  TrialFile,
  TrialReceipt,
  VerdictId,
} from '../../types';
import { M, type AppModel, type AppMessage } from '../types';
import { Observatory } from '../App';
import { paletteItems } from '../components/CommandPalette';
import { TRUST_NOTICE } from '../components/TaskSheet';
import { sampleModel, stoppedTask, unchangedAttempt } from '../testing';
import * as check from '../terminal/check';
import { projectData, transition } from './AppStore';
import { liveTurn, trialRequest } from './acp';
import { collectChanges, type Job } from './commands';
import { canRunTask, initialModel, project, runReadiness } from './domain';

import { sheetState } from './sheet';
import { OpenTask } from './results';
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
  it('shows a recovered backup on the first empty sheet and warns once', async () => {
    const notice =
      'Saved external edits in /state/recovery-backups/trial/copy.';
    const task = {
      ...sample().task!,
      root: '/repo',
      recovery_notice: notice,
    };
    vi.stubGlobal('window', { crypto: globalThis.crypto });
    mockIPC(command => {
      if (command === 'open_or_create_task') return task;
      if (command === 'task_result') return null;
      throw Error(command);
    });
    const loaded = await settle(
      OpenTask.make({ owner: task.id, rootPath: task.root })
    );
    if (loaded?._tag !== 'TaskLoaded') throw Error('Expected an open task');
    const opened = transition(
      { ...desktop(), activeThreadId: task.id },
      loaded
    );
    expect(opened.toasts).toEqual([{ type: 'warning', title: notice }]);
    const scene = HtmlScene.start(Observatory, {}).given(opened.model);
    scene.expect(Locator.className('rw-draft-body')).toExist();
    scene.expect(Locator.className('rw-warning')).toHaveText(notice);
    expect(
      transition(opened.model, { ...loaded, refresh: true }).toasts
    ).toEqual([]);
  });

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
      {
        ...started,
        instructions: 'Next',
        runs: [],
        single: { ...started.single },
      },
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
    expect(names(transition(sample(), M.RunAcpSingle()).jobs)).toEqual([]);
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
      prompt: '  Give 10% off over $100.  ',
      mode: 'edit',
      verifyCmd: 'make test',
      setupCommand: 'npm ci',
      autoVerify: true,
      maxTries: 2,
      promptPermissions: true,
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
      prompt: '  Give 10% off over $100.  ',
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
    const refined = step(
      { ...review, instructions: 'Add a test' },
      M.RunAcpSingle()
    );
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

  it.each([
    ['retry', '2', 'perm beta line'],
    ['replay', '4', 'final line'],
    ['check', '2', 'perm beta line'],
  ] as const)(
    'Run again repeats a stopped %s from its original source',
    async (operation, source, prompt) => {
      const task = stoppedTask(operation);
      const model = {
        ...withVerdict('run_stopped', 'stopped-run'),
        activeThreadId: task.id,
        task,
      };
      const [run] = step(model, M.RunAgain()).runs;
      expect(run).toMatchObject({
        operation,
        source,
        prompt,
        taskId: task.id,
        generation: task.generation,
      });
      vi.stubGlobal('window', { crypto: globalThis.crypto });
      const calls: unknown[] = [];
      mockIPC((command, payload) => {
        calls.push([command, payload]);
        return { task, receipt: receipt('run_stopped', 'stopped-run') };
      });
      await collect(run);
      expect(calls).toMatchObject([
        ...(task.pointer ? [['task_result', { taskId: task.id }]] : []),
        operation === 'check'
          ? ['task_recheck_step', { stepId: source, taskId: task.id }]
          : [
              `task_${operation}_step`,
              { sourceStepId: source, taskId: task.id },
            ],
      ]);
      const drafted = step(
        { ...model, instructions: 'new plan' },
        M.RunAgain()
      );
      if (operation === 'replay') {
        expect(drafted.runs[0]).toMatchObject({ operation, source, prompt });
        expect(drafted.instructions).toBe('new plan');
      } else {
        expect(drafted.runs[0]).toMatchObject({
          operation: 'run',
          source: null,
          prompt: 'new plan',
        });
      }
    }
  );

  it('closes the run menu so the first Escape can stop the check', () => {
    const task = stoppedTask('check');
    task.last_attempt = null;
    const checking = step(
      { ...withVerdict('passed'), task, activeThreadId: task.id, menu: 'run' },
      M.RunStep({ operation: 'check', source: task.pointer })
    );
    expect(checking.menu).toBeNull();
    expect(checking.runs[0].operation).toBe('check');
    const stop = transition(
      checking,
      M.CancelAcpRun({ id: checking.runs[0].id })
    );
    expect(names(stop.jobs)).toContain('CancelAcpRun');
  });

  it('recognizes a stopped check saved before attempts had a check source', () => {
    const task = stoppedTask('check');
    delete task.last_attempt!.check_of;
    task.steps[1].checks = [task.last_attempt!.run_id];
    const model = {
      ...withVerdict('run_stopped'),
      activeThreadId: task.id,
      task,
    };
    expect(step(model, M.RunAgain()).runs[0]).toMatchObject({
      operation: 'check',
      source: '2',
    });
  });

  it.each(['retry', 'replay'] as const)(
    'keeps an unchanged %s repeatable after completion and reopening',
    operation => {
      const task = unchangedAttempt(operation);
      const result = receipt('no_change', task.last_attempt!.run_id);
      const { model, run } = running();
      const done = step(
        { ...model, activeThreadId: task.id },
        M.TrialDone({
          task,
          id: run.id,
          receipt: result,
          error: null,
          files: [],
          frame: frame(),
        })
      );
      const reopened = step(
        { ...trusted(), instructions: '', activeThreadId: task.id },
        M.TaskLoaded({
          owner: task.id,
          task,
          review: done.review,
          viewing: null,
          marks: {},
        })
      );
      for (const m of [done, reopened]) {
        expect(m.instructions).toBe('');
        expect(step(m, M.RunAgain()).runs[0]).toMatchObject({
          operation,
          source: operation === 'retry' ? '2' : '4',
        });
      }
    }
  );

  for (const when of ['before', 'after'] as const) {
    it.each(['retry', 'check', 'replay', 'follow-up'] as const)(
      `Run again ${when} the folder watcher fires replays the prior step after a stopped %s`,
      async kind => {
        const task = stoppedTask(kind);
        if (kind === 'follow-up') task.last_attempt!.ask = 'gamma line';
        if (kind === 'replay') task.pointer = '4';
        const draft = kind === 'follow-up' ? 'gamma line' : '';
        const started = step(
          {
            ...withVerdict(when === 'after' ? 'stale' : 'run_stopped'),
            activeThreadId: task.id,
            task,
          },
          M.RunAgain()
        );
        const [run] = started.runs;
        expect(run).toBeDefined();
        if (when === 'after') {
          expect(run).toMatchObject({
            operation: 'replay',
            source: task.pointer,
          });
          expect(started.instructions).toBe(draft);
        }
        const source = task.steps.find(s => s.id === task.pointer)!;
        const replay = {
          ...source,
          id: '6',
          run_id: 'replayed',
          parent: null,
          replay_of: source.id,
        };
        const completed = {
          ...task,
          steps: [...task.steps, replay],
          last_attempt: null,
          generation: task.generation + 2,
          pointer: replay.id,
        };
        const passed = receipt('passed', replay.run_id);
        vi.stubGlobal('window', { crypto: globalThis.crypto });
        const calls: unknown[] = [];
        mockIPC((command, payload) => {
          calls.push([command, payload]);
          if (command === 'task_result')
            return (payload as { expectedGeneration: number })
              .expectedGeneration === task.generation
              ? { receipt: receipt('stale'), files: [] }
              : { receipt: passed, files: files('passed') };
          if (command === 'step_files') return files('passed');
          if (command !== 'task_replay_step') throw Error(command);
          (payload as { onEvent: Channel<TaskEvent> }).onEvent.onmessage({
            type: 'started',
            data: {
              run_id: replay.run_id,
              step_id: replay.id,
              generation: task.generation + 1,
              checking: false,
            },
          });
          return { task: completed, receipt: passed };
        });
        const messages = await collect(run);
        expect(calls).toMatchObject([
          ...(when === 'before' && kind !== 'replay'
            ? [['task_result', { expectedGeneration: task.generation }]]
            : []),
          ['task_replay_step', { sourceStepId: task.pointer, taskId: task.id }],
          ['task_result', { expectedGeneration: completed.generation }],
          ['step_files', { toStep: replay.id }],
        ]);
        const active = step(started, ...messages.slice(0, -1));
        expect(active.activeStep?.step_id).toBe(replay.id);
        expect(active.instructions).toBe(draft);
        const done = step(active, messages.at(-1)!);
        expect(sheetState(done)).toBe('Result');
        expect(done.review?.receipt.green).toBe(true);
        expect(done.instructions).toBe(draft);
        const loaded = step(
          done,
          M.TaskLoaded({
            owner: task.id,
            task: completed,
            review: done.review,
            viewing: null,
            marks: {},
          })
        );
        expect(loaded.instructions).toBe(draft);
        const scene = HtmlScene.start(Observatory, {}).given(loaded);
        scene.expect(Locator.attr('id', 'instructions')).toHaveValue(draft);
        if (draft)
          scene
            .expect(Locator.className('rw-run-hint'))
            .toHaveText('Send or clear your draft first.');
      }
    );
  }

  it('sends the request to task_run_step and turns engine events into progress, a prompt and one receipt', async () => {
    const { run } = running({ ...trusted(), setupCommand: 'npm ci' });
    vi.stubGlobal('window', { crypto: globalThis.crypto });
    const task = {
      ...sample({ state: 'steps3' }).task!,
      root: '/repo',
      id: run.taskId!,
    };
    const calls: [string, Record<string, unknown>][] = [];
    mockIPC((command, payload) => {
      calls.push([command, payload as Record<string, unknown>]);
      if (command === 'open_or_create_task') return task;
      if (command === 'task_result')
        return { receipt: receipt('passed', run.id), files: files('passed') };
      if (command === 'step_files') return files('passed');
      if (command !== 'task_run_step') throw Error('Unexpected ' + command);
      const channel = (payload as { onEvent: Channel<TaskEvent> }).onEvent;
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
      channel.onmessage({
        type: 'started',
        data: { run_id: run.id, step_id: '3', generation: 2, checking: false },
      });
      channel.onmessage({
        type: 'progress',
        data: {
          run_id: 'late',
          event: {
            type: 'agent',
            data: { type: 'textDelta', data: 'ignored' },
          },
        },
      });
      for (const event of events)
        channel.onmessage({
          type: 'progress',
          data: { run_id: run.id, event },
        });
      return { task, receipt: receipt('passed', run.id) };
    });
    const messages = await collect(run);
    expect(calls.map(([command]) => command)).toEqual([
      'open_or_create_task',
      'task_run_step',
      'task_result',
      'step_files',
    ]);
    expect(calls[1][1].req).toEqual(trialRequest(run));
    expect(calls[3][1]).toEqual({
      rootPath: '/repo',
      taskId: run.taskId,
      fromStep: '2',
      toStep: '3',
    });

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

  it.each(['run_stopped', 'no_change'] as const)(
    'delivers a %s attempt without reading the folder again',
    async verdict => {
      const { run } = running();
      vi.stubGlobal('window', { crypto: globalThis.crypto });
      const result = receipt(
        verdict,
        'native',
        verdict === 'run_stopped'
          ? {
              reason: 'Could not recheck the folder.',
              verdict_sentence: 'Run stopped. Could not recheck the folder.',
            }
          : {}
      );
      const task = {
        ...sample({ state: verdict }).task!,
        root: run.rootPath,
        id: 'linked',
        last_attempt: {
          ask: run.prompt,
          run_id: result.run_id,
          verdict_id: verdict,
          reason: result.reason,
        },
      };
      const calls: string[] = [];
      mockIPC((command, payload) => {
        calls.push(command);
        if (command === 'task_result')
          throw Error('No such file or directory (os error 2)');
        if (command !== 'task_run_step') throw Error('Unexpected ' + command);
        const channel = (payload as { onEvent: Channel<TaskEvent> }).onEvent;
        channel.onmessage({
          type: 'started',
          data: {
            run_id: 'native',
            step_id: '1',
            generation: 2,
            checking: false,
          },
        });
        return { task, receipt: result };
      });
      const messages = await collect({
        ...run,
        taskId: task.id,
        generation: 1,
      });
      expect(calls).toEqual(['task_run_step']);
      expect(messages.at(-1)).toMatchObject({
        _tag: 'TrialDone',
        id: run.id,
        error: null,
        task,
        receipt: result,
        frame: { streamStatus: result.verdict_sentence },
        files: [],
        delta: [],
      });
    }
  );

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
      const channel = (payload as { onEvent: Channel<TaskEvent> }).onEvent;
      if (command === 'open_or_create_task')
        return sample({ state: 'steps3' }).task;
      channel.onmessage({
        type: 'started',
        data: {
          run_id: 'native',
          step_id: '4',
          generation: 4,
          checking: false,
        },
      });
      return new Promise<TrialReceipt>(resolve => (release = resolve));
    });
    const fiber = Effect.runFork(Stream.runCollect(liveTurn(run).stream));
    await tick(20);
    await Effect.runPromise(Fiber.interrupt(fiber));
    await tick();
    expect(calls.map(([command]) => command)).toEqual([
      'open_or_create_task',
      'task_run_step',
      'cancel_trial',
    ]);
    expect(calls[2][1]).toEqual({ runId: 'native' });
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

  const live = (
    state:
      | 'steps3'
      | 'check_failed'
      | 'draft_pending'
      | 'viewing_earlier'
      | 'stale' = 'steps3'
  ): AppModel => {
    const m = sample({ state });
    return {
      ...m,
      rootPath: '/repo',
      task: { ...m.task!, root: '/repo' },
      review: { ...m.review!, sample: false },
    };
  };
  it('sends the exact pointer and hash of the rendered proposal', async () => {
    const m = live(),
      task = m.task!;
    const calls = stub(name =>
      name === 'task_accept'
        ? { task, receipt: m.review!.receipt }
        : name === 'task_result'
          ? m.review
          : []
    );
    const action = transition(m, M.AcceptTrial());
    expect(action.model.reviewBusy).toBe(true);
    await settle(action.jobs[0]);
    expect(calls[0]).toEqual([
      'task_accept',
      {
        rootPath: '/repo',
        taskId: task.id,
        expectedGeneration: task.generation,
        stepId: '3',
        diffSha256: m.review!.receipt.diff_sha256,
        allowNonGreen: false,
        subsetPaths: null,
      },
    ]);
    expect(transition(action.model, M.AcceptTrial()).jobs).toEqual([]);
  });
  it('refuses every draft, historical, mismatched and delta write', () => {
    const m = live();
    for (const model of [
      live('draft_pending'),
      live('viewing_earlier'),
      live('stale'),
      step(m, M.ShowDiff({ step: true })),
      { ...m, task: { ...m.task!, pointer: '2' } },
      { ...m, instructions: ' ' },
    ])
      for (const message of [
        M.AcceptTrial(),
        M.AcceptFile({ path: 'src/cart.js' }),
      ]) {
        const result = transition(model, message);
        expect(result.jobs).toEqual([]);
        expect(result.model.confirmation).toBeNull();
      }
  });
  it('requires a fresh confirmation for a subset and for non-green results', () => {
    for (const [m, action, subset] of [
      [live(), M.AcceptFile({ path: 'src/cart.js' }), ['src/cart.js']],
      [live('check_failed'), M.AcceptTrial(), null],
    ] as const) {
      const asked = transition(m, action);
      expect(asked.jobs).toEqual([]);
      expect(asked.model.confirmation?._tag).toBe('Write');
      const issued = transition(asked.model, M.Confirm());
      expect(args(issued.jobs, 'AcceptTrial')).toMatchObject({
        subsetPaths: subset,
        allowNonGreen: true,
        stepId: m.task!.pointer,
      });
      for (const mutation of [
        { instructions: 'wait' },
        { task: { ...m.task!, generation: 99 } },
        { viewing: '1' },
      ])
        expect(
          transition({ ...asked.model, ...mutation }, M.Confirm()).jobs
        ).toEqual([]);
    }
  });
  it('reads previous steps without opening or refreshing any stored result', async () => {
    const m = live();
    const calls = stub(name =>
      name === 'view_step'
        ? { ...m.recordings![1], usable: true }
        : m.recordings![1].delta
    );
    const requested = transition(m, M.ShowStep({ id: '2' }));
    const answer = await settle(requested.jobs[0]);
    const viewed = step(requested.model, answer!);
    expect(calls.map(c => c[0])).toEqual(['view_step', 'step_files']);
    expect(viewed.viewing).toBe('2');
    expect(viewed.task?.pointer).toBe('3');
    expect(transition(viewed, M.RecheckTrial()).jobs).toEqual([]);
    expect(
      args(transition(viewed, M.UseStep({ target: '2' })).jobs, 'MoveStep')
    ).toMatchObject({ target: '2', expectedGeneration: 3 });
  });
  it('asks for the results of the other steps at the same time', async () => {
    const m = live();
    const task = {
      ...m.task!,
      steps: m.task!.steps.map(s => ({
        ...s,
        verdict_at_publish: 'check_failed' as const,
      })),
    };
    const others = m.task!.steps.length - 1;
    expect(others).toBeGreaterThan(1);
    const waiting: (() => void)[] = [];
    stub((name, input) => {
      if (name !== 'view_step') return [];
      const view = { ...m.recordings![1], usable: true };
      if ((input as { stepId: string }).stepId === '2') return view;
      // No answer comes before every question was asked.
      return new Promise(resolve => {
        waiting.push(() => resolve(view));
        if (waiting.length === others) waiting.forEach(answer => answer());
      });
    });
    const shown = transition({ ...m, task }, M.ShowStep({ id: '2' }));
    const answer = await settle(shown.jobs[0]);
    expect(Object.keys((answer as { marks: object }).marks).sort()).toEqual(
      task.steps.map(s => s.id)
    );
  });
  it('reloads the active result and reports a refused write without changing the proposal', async () => {
    const m = live();
    const calls = stub(name => {
      if (name === 'task_accept') throw Error('read-only file');
      if (name === 'open_or_create_task') return m.task;
      if (name === 'task_result')
        return { ...m.review, receipt: receipt('stale') };
      return [];
    });
    const action = transition(m, M.AcceptTrial());
    const after = step(action.model, (await settle(action.jobs[0]))!);
    expect(calls.map(c => c[0])).toContain('task_result');
    expect(after.reviewError).toBe('read-only file');
    expect(after.review?.receipt.verdict_id).toBe('stale');
    expect(transition(after, M.AcceptTrial()).jobs).toEqual([]);
  });
  it('routes steering to the live native generation and keeps a later draft', () => {
    const { model, run } = running();
    const ready = step(
      model,
      M.TaskStarted({
        id: run.id,
        active: {
          step_id: 's',
          generation: 42,
          run_id: 'native',
          checking: false,
        },
      })
    );
    const attempt = transition(
      { ...ready, instructions: 'Amend' },
      M.RunAcpSingle()
    );
    expect(args(attempt.jobs, 'AmendStep')).toMatchObject({
      expectedGeneration: 42,
      stepId: 's',
      text: 'Amend',
    });
    expect(
      step(
        { ...attempt.model, instructions: 'Later' },
        M.AmendmentSent({ id: run.id, text: 'Amend' })
      ).instructions
    ).toBe('Later');
  });
  it('keeps the parent and set-aside proposals when a follow-up stops', () => {
    const m = live(),
      { model, run } = running({
        ...trusted(),
        task: m.task!,
        review: m.review,
        instructions: 'Follow up',
      });
    const end = transition(
      model,
      M.TrialDone({
        id: run.id,
        frame: frame(),
        receipt: receipt('run_stopped'),
        files: [],
        error: null,
      })
    );
    expect(end.model.task?.steps).toEqual(m.task?.steps);
    expect(end.jobs).toEqual([]);
    expect(transition(end.model, M.AcceptTrial()).jobs).toEqual([]);
  });
  it('back and redo move the pointer without running an agent', () => {
    const m = sample({ state: 'steps3' });
    const earlier = step(m, M.BackOne());
    expect(earlier.task?.pointer).toBe('2');
    expect(earlier.review?.receipt.tests_run).toBe(7);
    expect(step(earlier, M.RedoStep()).review?.receipt.tests_run).toBe(9);
    const start = step(earlier, M.BackOne(), M.BackOne(), M.BackOne());
    expect(start.task?.pointer).toBeNull();
    expect(
      step(start, M.ShowStep({ id: '3' }), M.UseStep({ target: '3' })).task
        ?.pointer
    ).toBe('3');
  });
  it('displays the active receipt again after a burst of file events', () => {
    const m = live();
    const event = M.FileChanged({ rootPath: '/repo', paths: ['src/cart.js'] });
    const a = transition(m, event);
    expect(names(a.jobs)).toContain('RecheckTrial');
    const b = transition(a.model, event);
    expect(b.model.recheck).toBe('dirty');
    expect(names(b.jobs)).not.toContain('RecheckTrial');
  });

  it('drops a delayed refresh failure during and after an immediate follow-up to Accept', async () => {
    const applied = step(sample({ state: 'steps3' }), M.AcceptTrial());
    const task = { ...applied.task!, root: '/repo' };
    const before = {
      ...trusted(),
      activeThreadId: task.id,
      task,
      review: { ...applied.review!, sample: false },
      instructions: '',
    };
    const conflict = 'The task changed during review.';
    const calls = stub(() => {
      throw Error(conflict);
    });
    const check = transition(
      before,
      M.FileChanged({ rootPath: task.root, paths: ['src/cart.js'] })
    );
    const delayed = settle(check.jobs.find(j => j.name === 'RecheckTrial'));
    const { model, run } = running({
      ...check.model,
      loading: false,
      instructions: 'again',
    });
    const after = step(
      model,
      M.TrialDone({
        id: run.id,
        frame: frame(),
        task: { ...task, generation: task.generation + 1 },
        receipt: receipt('passed'),
        files: files('passed'),
        error: null,
      })
    );
    const failure = (await delayed)!;
    expect(calls).toEqual([
      [
        'task_result',
        {
          rootPath: task.root,
          taskId: task.id,
          expectedGeneration: task.generation,
        },
      ],
    ]);
    for (const superseded of [model, after]) {
      const received = transition(superseded, failure);
      expect(received.toasts).toEqual([]);
      expect(received.model.review).toBe(superseded.review);
      expect(received.model.recheck).toBe('idle');
    }
    const newer = transition(after, M.RecheckTrial());
    expect(names(newer.jobs)).toContain('RecheckTrial');
    const dirty = step(newer.model, M.RecheckTrial());
    expect(transition(dirty, failure).model.recheck).toBe('dirty');
    const current = transition(check.model, failure);
    expect(current.toasts).toEqual([{ type: 'error', title: conflict }]);
    expect(current.model.review?.error).toBe(conflict);
    const write = transition(live(), M.AcceptTrial());
    const refused = transition(write.model, (await settle(write.jobs[0]))!);
    expect(calls[1][0]).toBe('task_accept');
    expect(refused.toasts).toEqual([{ type: 'error', title: conflict }]);
    expect(refused.model.review?.error).toBe(conflict);
  });

  it('distinguishes a superseded project read from a refused write that reloads the task', async () => {
    const m = live();
    const task = m.task!;
    const newer = { ...task, generation: task.generation + 1 };
    const conflict = 'The task changed during review.';
    const open = transition(
      initialModel(),
      M.LoadedWorkspace({
        version: 0,
        rootPath: task.root,
        project,
        worktrees: [localTree(task.root)],
        tree: {
          name: 'repo',
          path: task.root,
          isDirectory: true,
          children: [],
        },
      })
    );
    const id = open.model.activeThreadId!;
    const calls = stub(name => {
      if (name === 'open_or_create_task') return { ...task, id };
      throw Error(conflict);
    });
    const read = (await settle(open.jobs.find(j => j.name === 'OpenTask')))!;
    expect(calls.map(([name]) => name)).toEqual([
      'open_or_create_task',
      'task_result',
    ]);
    const advanced = { ...open.model, task: { ...newer, id } };
    expect(transition(advanced, read).toasts).toEqual([]);
    expect(transition(open.model, read).toasts).toEqual([
      { title: conflict, type: 'error' },
    ]);

    stub(name => {
      if (name === 'task_accept') throw Error(conflict);
      if (name === 'open_or_create_task') return newer;
      if (name === 'step_files') return [];
      return m.review;
    });
    const accept = transition(m, M.AcceptTrial());
    const reloaded = transition(accept.model, (await settle(accept.jobs[0]))!);
    expect(reloaded.model.task).toEqual(newer);
    expect(reloaded.model.reviewError).toBe(conflict);
    expect(reloaded.toasts).toEqual([{ title: conflict, type: 'error' }]);
  });

  it('retains the displayed hash on redo in the one-step sample', () => {
    const m = sample({ state: 'passed' }),
      restored = step(m, M.BackOne(), M.RedoStep());
    expect(restored.review?.receipt.diff_sha256).toBe(
      m.review?.receipt.diff_sha256
    );
    expect(step(restored, M.AcceptTrial()).review?.receipt.verdict_id).toBe(
      'applied'
    );
  });

  it('rejects a previously rendered write after a fork, newer generation or draft', () => {
    const m = live();
    const original = args(
      transition(m, M.AcceptTrial()).jobs,
      'AcceptTrial'
    ) as import('../../types').WriteTarget;
    for (const changes of [
      { task: { ...m.task!, generation: 99 } },
      { instructions: 'wait' },
      { task: { ...m.task!, pointer: '2' } },
    ]) {
      const result = transition(
        { ...m, ...changes },
        M.WriteStep({ target: original })
      );
      expect(result.jobs).toHaveLength(0);
      expect(result.toasts[0].title).toContain('changed');
    }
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

  it('keeps the agent whose Connect was pressed before the folder opened', () => {
    const agents = [
      agent('claude', 'Claude Code'),
      agent('codex', 'Codex CLI'),
    ];
    const bare = step(initialModel(), M.Discovered({ agents }));
    expect(runReadiness(bare).label).toBe('Connect Claude Code');
    // Without a folder the press opens the picker and starts nothing.
    const pressed = transition(bare, M.ProbeAcp({ id: 'codex' }));
    expect(names(pressed.jobs)).toEqual(['OpenFolder']);
    expect(pressed.model.probing).toEqual([]);
    // A rescan while the picker is open does not use the choice up.
    const waiting = step(pressed.model, M.Discovered({ agents }));
    expect(waiting.selectedAgentId).toBe('claude');
    const load = (m: AppModel, saved: typeof project) =>
      transition(
        { ...m, loading: true },
        M.LoadedWorkspace({
          rootPath: '/repo',
          version: m.loadVersion,
          tree,
          project: saved,
          worktrees: [localTree('/repo')],
        })
      );
    // A folder saved with its own agent opens with that agent by default.
    const saved = projectData(
      step(load(bare, project).model, M.Discovered({ agents }))
    );
    const own = step(load(bare, saved).model, M.Discovered({ agents }));
    expect(runReadiness(own).label).toBe('Connect Claude Code');
    for (const stored of [project, saved]) {
      const opened = load(waiting, stored);
      expect(names(opened.jobs)).not.toContain('ProbeAcp');
      const found = step(opened.model, M.Discovered({ agents }));
      expect(runReadiness(found)).toMatchObject({
        kind: 'connect',
        label: 'Connect Codex CLI',
        targets: ['codex'],
      });
      // Opening still starts nothing, and the choice is used once.
      expect(found.probing).toEqual([]);
      expect(found.chosenAgent).toBeNull();
    }
    // An agent that is gone when the folder opens is not selected.
    const gone = step(
      load(waiting, project).model,
      M.Discovered({ agents: [agents[0]] })
    );
    expect(gone.selectedAgentId).toBe('claude');
    expect(gone.chosenAgent).toBeNull();
  });

  it('recovers interrupted sessions and asks which check the engine would pin', () => {
    const opened = open(project);
    expect(names(opened.jobs)).toEqual(
      expect.arrayContaining(['OpenTask', 'DetectCheck'])
    );
    expect(args(opened.jobs, 'OpenTask')).toEqual({
      rootPath: '/repo',
      owner: opened.model.activeThreadId,
    });
    expect(args(opened.jobs, 'DetectCheck')).toEqual({ rootPath: '/repo' });
    // No agent starts and no trust is asked by opening a folder.
    expect(names(opened.jobs)).not.toContain('CheckTrust');
    expect(names(opened.jobs)).not.toContain('ProbeAcp');
    expect(opened.model.runs).toEqual([]);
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
