import { describe, expect, it, vi } from 'vitest';
import { SAMPLE_RUN } from '#lib/demo_workspace';
import type {
  AcpDiscoveredAgent,
  AcpProbeResult,
  CheckOutcome,
} from '../../types';
import { M, type AppModel, type AppMessage } from '../types';
import { paletteItems } from '../components/CommandPalette';
import { sampleModel } from '../testing';
import { transition } from './AppStore';
import { collectChanges } from './commands';
import { sheetState } from './sheet';
import {
  canRunTask,
  checkBusy,
  checkVerdict,
  foreignChange,
  getOperationTargetPath,
  initialModel,
  lineCounts,
  reviewCheckStatus,
  reviewDelta,
  runReadiness,
} from './domain';

const step = (m: AppModel, ...messages: AppMessage[]) =>
  messages.reduce((m, msg) => transition(m, msg).model, m);
const sample = (state: 'draft' | 'ready' | 'applied' | 'diff' = 'draft') =>
  sampleModel({ state });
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
const probed = (m: AppModel, id: string, result: AcpProbeResult) =>
  step(m, M.Probed({ id, version: m.workspaceVersion, probe: result }));

describe('Cold start: the run button connects instead of sitting disabled', () => {
  it('names the agent it will start and binds its model after one press', () => {
    const cold = desktop();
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
    const cold = step(desktop(), M.SetTaskMode({ mode: 'single' }));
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
    const pressed = transition(desktop(), M.ConnectAgents()).model;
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

describe('Review check', () => {
  const review = (verifyCmd = 'pnpm test'): AppModel => ({
    ...sample('diff'),
    rootPath: '/repo',
    verifyCmd,
  });
  const running = () => transition(review(), M.RunReviewCheck());
  const outcome = (
    exitCode: number | null,
    more: Partial<CheckOutcome> = {}
  ): CheckOutcome => ({
    passed: exitCode === 0,
    exitCode,
    elapsedMs: 1200,
    timedOut: false,
    cancelled: false,
    tail: '',
    ...more,
  });
  const finish = (
    m: AppModel,
    exitCode: number | null,
    more: Partial<CheckOutcome> = {}
  ) =>
    transition(
      m,
      M.CheckFinished({
        runId: m.checkRun!.runId,
        outcome: outcome(exitCode, more),
        error: null,
      })
    );
  const applyActive = (m: AppModel): AppModel => ({
    ...m,
    review: {
      ...m.review!,
      changes: m.review!.changes.map(c =>
        c.id === m.review!.activeId ? { ...c, status: 'applied' as const } : c
      ),
    },
  });

  it('runs nothing in the sample and says so', () => {
    for (const msg of [M.RunReviewCheck(), M.CheckAgain()]) {
      const m = sample('diff');
      const result = transition(m, msg);
      expect(result.jobs).toEqual([]);
      expect(result.model.checkRun).toBeNull();
      expect(result.model.review!.check ?? null).toBeNull();
      expect(result.toasts[0]).toMatchObject({
        type: 'warning',
        title: 'Checks run in the desktop app. Nothing ran here.',
      });
    }
  });

  it('opens the docked shell when no check command is known', () => {
    const result = transition(review(''), M.RunReviewCheck());
    expect(result.jobs.map(job => job.name)).not.toContain('RunCheck');
    expect(result.model).toMatchObject({
      terminalOpen: true,
      terminalTab: 'shell',
      checkRun: null,
      modal: null,
    });
    expect(result.model.review!.check ?? null).toBeNull();
    expect(result.toasts[0]?.type).toBe('warning');
  });

  it('starts the command on the non-TTY runner and blocks file writes while it runs', () => {
    const { model, jobs } = running();
    expect(jobs.map(job => job.name)).toEqual(['RunCheck']);
    const run = model.checkRun!;
    expect(run).toMatchObject({
      rootPath: '/repo',
      command: 'pnpm test',
      kind: 'review',
    });
    expect(jobs[0]).toMatchObject({
      args: { runId: run.runId, rootPath: '/repo', command: 'pnpm test' },
    });
    expect(checkBusy(model)).toBe(true);
    expect(model.terminalTab).toBe('check');
    expect(model.review!.check).toMatchObject({
      command: 'pnpm test',
      runId: run.runId,
      state: 'running',
      exitCode: null,
      appliedIds: [],
    });
    expect(reviewCheckStatus(model.review!, true)?.state).toBe('running');
    for (const msg of [
      M.ApplyChange({ id: model.review!.activeId }),
      M.ApplyAllChanges(),
      M.ResetAllChanges(),
      M.FinishReview(),
      M.RunReviewCheck(),
      M.CheckAgain(),
    ]) {
      const blocked = transition(model, msg);
      expect(blocked.jobs, msg._tag).toEqual([]);
      expect(blocked.toasts[0]?.type, msg._tag).toBe('warning');
    }
    // Stop asks the runner to cancel this run. The verdict comes back typed.
    const stop = transition(model, M.StopCheck());
    expect(stop.jobs.map(job => job.name)).toEqual(['StopCheck']);
    expect(stop.jobs[0]).toMatchObject({ args: { runId: run.runId } });
    expect(stop.model.checkRun).toEqual(run);
  });

  it('refuses to check a folder that a task is editing', () => {
    const m = review();
    const busy: AppModel = {
      ...m,
      threads: m.threads.map((s, i) =>
        i === 1
          ? {
              ...s,
              worktreePath: '/repo',
              runs: [
                {
                  id: 'run-1',
                  rootPath: '/repo',
                  harness: true,
                } as never,
              ],
            }
          : s
      ),
    };
    const result = transition(busy, M.RunReviewCheck());
    expect(result.jobs).toEqual([]);
    expect(result.toasts[0]).toEqual({
      type: 'warning',
      title: 'A task is editing this folder.',
    });
  });

  it('claims a pass only from a typed exit code 0', () => {
    const { model } = running();
    // A result for another run is not this check's result.
    const other = step(
      model,
      M.CheckFinished({
        runId: 'check-other',
        outcome: outcome(0),
        error: null,
      })
    );
    expect(other.review!.check!.state).toBe('running');
    expect(other.checkRun).toEqual(model.checkRun);
    const done = finish(model, 0, { tail: '12 passed' });
    expect(done.model.review!.check).toMatchObject({
      state: 'passed',
      exitCode: 0,
      elapsedMs: 1200,
    });
    expect(done.model.checkRun).toBeNull();
    expect(checkBusy(done.model)).toBe(false);
    // Nothing was applied, so the result is a baseline: info, never success.
    expect(done.toasts[0]).toEqual({
      type: 'info',
      title: 'Check passed before applying · pnpm test',
    });
  });

  it('reports the exit code of a failed check', () => {
    const { model } = running();
    const done = finish(model, 1, { tail: '1 failed' });
    expect(done.model.review!.check).toMatchObject({
      state: 'failed',
      exitCode: 1,
    });
    expect(done.toasts[0]).toMatchObject({ type: 'error' });
    expect(done.toasts[0].title).toContain('Check failed (exit 1)');
  });

  it.each([
    ['stopped', { cancelled: true }, 'Check stopped. No result.'],
    ['timed out', { timedOut: true }, 'Check timed out. No result.'],
  ] as const)(
    'leaves the result unknown when the check is %s, even with exit 0',
    (_, more, title) => {
      const { model } = running();
      const done = finish(model, 0, more);
      expect(done.model.review!.check).toMatchObject({
        state: 'unknown',
        exitCode: null,
      });
      expect(done.model.checkRun).toBeNull();
      expect(done.toasts[0]).toEqual({ type: 'warning', title });
    }
  );

  it('leaves the result unknown when the runner breaks', () => {
    const { model } = running();
    const done = transition(
      model,
      M.CheckFinished({
        runId: model.checkRun!.runId,
        outcome: null,
        error: 'The check could not start.',
      })
    );
    expect(done.model.review!.check).toMatchObject({
      state: 'unknown',
      exitCode: null,
    });
    expect(done.toasts[0]).toEqual({
      type: 'warning',
      title: 'The check could not start.',
    });
    // A running check whose runner is gone is unknown too, never passed.
    expect(reviewCheckStatus(model.review!, false)?.state).toBe('unknown');
  });

  it('gives a green pass only to the applied set it ran against', () => {
    const applied = applyActive(review());
    const started = transition(applied, M.RunReviewCheck()).model;
    const done = finish(started, 0);
    expect(done.toasts[0]).toEqual({
      type: 'success',
      title: 'Check passed · pnpm test',
    });
    const status = reviewCheckStatus(done.model.review!, false)!;
    expect(status).toMatchObject({
      state: 'passed',
      stale: false,
      applied: 1,
      total: SAMPLE_RUN.files_changed,
    });
    // Reverting the file makes the earlier result stale.
    const reverted: AppModel = {
      ...done.model,
      review: {
        ...done.model.review!,
        changes: done.model.review!.changes.map(c => ({
          ...c,
          status: 'pending' as const,
        })),
      },
    };
    expect(reviewCheckStatus(reverted.review!, false)?.stale).toBe(true);
  });

  it('keeps the check across review updates from file commands', () => {
    const { model } = running();
    const finished = finish(model, 0).model;
    // File commands return the session copy they were issued with.
    const { check: _dropped, ...copy } = applyActive(finished).review!;
    const updated = step(
      { ...finished, reviewBusy: true },
      M.ReviewUpdated({ review: copy })
    );
    expect(updated.review!.check).toMatchObject({
      state: 'passed',
      invalidated: true,
    });
    expect(reviewCheckStatus(updated.review!, false)?.stale).toBe(true);
  });

  it('never resurrects a pass after revert and reapply or after external file edits', () => {
    const applied = applyActive(review());
    const started = transition(applied, M.RunReviewCheck()).model;
    const passed = finish(started, 0).model;
    expect(reviewCheckStatus(passed.review!, false)?.stale).toBe(false);

    // External disk edit invalidates the completed check immediately.
    const external = step(passed, M.FileChanged({ rootPath: '/repo' }));
    expect(external.review!.check?.invalidated).toBe(true);
    expect(reviewCheckStatus(external.review!, false)?.stale).toBe(true);

    // Reverting and reapplying the exact same file keeps the check permanently stale.
    const revertedReview = {
      ...passed.review!,
      changes: passed.review!.changes.map(c => ({
        ...c,
        status: 'pending' as const,
      })),
    };
    const afterRevert = step(
      { ...passed, reviewBusy: true },
      M.ReviewUpdated({ review: revertedReview })
    );
    expect(afterRevert.review!.check?.invalidated).toBe(true);
    expect(reviewCheckStatus(afterRevert.review!, false)?.stale).toBe(true);

    const reappliedReview = {
      ...afterRevert.review!,
      changes: passed.review!.changes,
    };
    const afterReapply = step(
      { ...afterRevert, reviewBusy: true },
      M.ReviewUpdated({ review: reappliedReview })
    );
    expect(afterReapply.review!.check?.invalidated).toBe(true);
    expect(reviewCheckStatus(afterReapply.review!, false)?.stale).toBe(true);

    // External edit during a running check prevents a fresh green pass on exit 0.
    const running2 = transition(applied, M.RunReviewCheck()).model;
    const editedMidRun = step(running2, M.FileChanged({ rootPath: '/repo' }));
    const finishedMidRun = finish(editedMidRun, 0);
    expect(finishedMidRun.toasts[0]?.type).toBe('info');
    expect(finishedMidRun.model.review!.check?.invalidated).toBe(true);
    expect(reviewCheckStatus(finishedMidRun.model.review!, false)?.stale).toBe(
      true
    );

    // External edit during reviewBusy or a failed review mutation invalidates the prior pass.
    const editedBusy = step(
      { ...passed, reviewBusy: true },
      M.FileChanged({ rootPath: '/repo' })
    );
    expect(editedBusy.review!.check?.invalidated).toBe(true);
    expect(reviewCheckStatus(editedBusy.review!, false)?.stale).toBe(true);

    const failedRevert = step(
      { ...passed, reviewBusy: true },
      M.ReviewUpdated({
        review: { ...passed.review!, error: 'File changed since staging.' },
      })
    );
    expect(failedRevert.review!.check?.invalidated).toBe(true);
    expect(reviewCheckStatus(failedRevert.review!, false)?.stale).toBe(true);
  });

  it("invalidates a completed check when Enter is pressed in this folder's shell", () => {
    const applied = applyActive(review());
    const started = transition(applied, M.RunReviewCheck()).model;
    const passed = finish(started, 0).model;
    expect(reviewCheckStatus(passed.review!, false)?.stale).toBe(false);
    // A command in another folder says nothing about these files.
    const elsewhere = step(passed, M.ShellEnter({ cwd: '/other' }));
    expect(elsewhere.review!.check?.invalidated ?? false).toBe(false);
    const typed = step(passed, M.ShellEnter({ cwd: '/repo' }));
    expect(typed.review!.check).toMatchObject({
      state: 'passed',
      invalidated: true,
    });
    expect(reviewCheckStatus(typed.review!, false)?.stale).toBe(true);
    // A failed result is spoiled the same way: it no longer describes the files.
    const failed = finish(started, 1).model;
    expect(
      step(failed, M.ShellEnter({ cwd: '/repo' })).review!.check?.invalidated
    ).toBe(true);
    // A check that is still running has no result to spoil.
    const during = step(started, M.ShellEnter({ cwd: '/repo' }));
    expect(during.review!.check).toEqual(started.review!.check);
    // A background task in the same folder loses its completed check too.
    const background: AppModel = {
      ...passed,
      rootPath: '/elsewhere',
      threads: passed.threads.map((s, i) =>
        i === 1 ? { ...s, worktreePath: '/repo', review: passed.review } : s
      ),
    };
    expect(
      step(background, M.ShellEnter({ cwd: '/repo' })).threads[1].review?.check
        ?.invalidated
    ).toBe(true);
  });

  it('tries a staged change for the check and counts the verdict only once the folder is back', () => {
    const staged: AppModel = {
      ...review(),
      review: {
        ...review().review!,
        harnessVerification: {
          ...review().review!.harnessVerification!,
          checked: true,
          verified: true,
          stale: true,
        },
      },
    };
    const started = transition(staged, M.CheckAgain());
    expect(started.jobs.map(job => job.name)).toEqual(['TrialCheck']);
    expect(started.model).toMatchObject({
      reviewBusy: true,
      checkRun: { kind: 'trial', command: 'pnpm test', rootPath: '/repo' },
    });
    const runId = started.model.checkRun!.runId;
    const back = transition(
      started.model,
      M.TrialChecked({
        runId,
        review: staged.review!,
        outcome: outcome(0),
        error: null,
      })
    );
    expect(back.model).toMatchObject({ reviewBusy: false, checkRun: null });
    expect(back.model.review!.harnessVerification).toMatchObject({
      checked: true,
      verified: true,
      stale: false,
      verifyCmd: 'pnpm test',
    });
    expect(back.toasts[0]?.title).toBe('The change passed your check.');
    // A failing trial is a failed verdict with its output.
    const failed = transition(
      started.model,
      M.TrialChecked({
        runId,
        review: staged.review!,
        outcome: outcome(1, { tail: 'AssertionError: 90 !== 100' }),
        error: null,
      })
    );
    expect(failed.model.review!.harnessVerification).toMatchObject({
      checked: true,
      verified: false,
      stale: false,
    });
    expect(failed.model.review!.harnessVerification!.compactOutput).toContain(
      'AssertionError'
    );
    // If the folder could not be put back, exit 0 proves nothing.
    const stuck = transition(
      started.model,
      M.TrialChecked({
        runId,
        review: { ...staged.review!, error: 'Could not restore src/cart.js.' },
        outcome: outcome(0),
        error: null,
      })
    );
    expect(stuck.model.review!.harnessVerification).toMatchObject({
      stale: true,
    });
    expect(stuck.toasts[0]).toMatchObject({ type: 'error' });
    // Written files are checked where they are, with no trial.
    const applied = applyActive(staged);
    expect(
      transition(applied, M.CheckAgain()).jobs.map(job => job.name)
    ).toEqual(['RunCheck']);
  });

  /** A staged change with a current passing verdict in a real folder. */
  const green = (): AppModel => ({
    ...review(),
    review: {
      ...review().review!,
      backupId: 'native-backup',
      harnessVerification: {
        ...review().review!.harnessVerification!,
        checked: true,
        verified: true,
        stale: false,
      },
    },
  });
  const own = (m: AppModel) =>
    m.review!.changes.map(c => getOperationTargetPath(c.operation));
  const changed = (paths?: string[]) =>
    M.FileChanged({ rootPath: '/repo', ...(paths ? { paths } : {}) });
  const names = (t: ReturnType<typeof transition>) => t.jobs.map(j => j.name);

  it('ends the verdict on an outside edit during a trial or an accept, and finishing cannot clear it', () => {
    const ready = green();
    expect(sheetState(ready)).toBe('Ready');
    const started = transition(ready, M.CheckAgain()).model;
    const runId = started.checkRun!.runId;
    const back = (m: AppModel, exitCode = 0) =>
      transition(
        m,
        M.TrialChecked({
          runId,
          review: ready.review!,
          outcome: outcome(exitCode),
          error: null,
        })
      );

    // The trial writing and restoring its own files changes nothing, and
    // nothing is read from disk while the write is in flight.
    const echoed = transition(started, changed(own(ready)));
    expect(echoed.model.review!.harnessVerification!.stale).toBe(false);
    expect(echoed.model.checkRun!.spoiled).toBeUndefined();
    expect(names(echoed)).not.toContain('VerifyFolder');
    const clean = back(echoed.model);
    expect(clean.model.review!.harnessVerification).toMatchObject({
      verified: true,
      stale: false,
    });
    expect(sheetState(clean.model)).toBe('Ready');

    // An unrelated file edited while the trial runs ends the verdict at once.
    for (const paths of [
      ['README.md'],
      [...own(ready), 'docs/notes.md'],
      undefined,
    ]) {
      const outside = step(started, changed(paths));
      expect(outside.review!.harnessVerification!.stale).toBe(true);
      expect(outside.checkRun!.spoiled).toBe(true);
      // Exit 0 is recorded, but the result is already out of date.
      const finished = back(outside);
      expect(finished.model.review!.harnessVerification).toMatchObject({
        checked: true,
        verified: true,
        stale: true,
      });
      expect(sheetState(finished.model)).toBe('Stale');
      expect(finished.toasts[0]).toMatchObject({ type: 'warning' });
      expect(finished.toasts.map(t => t.title)).not.toContain(
        'The change passed your check.'
      );
    }

    // A first check on an unchecked change is born out of date the same way.
    const unchecked: AppModel = {
      ...ready,
      review: { ...ready.review!, harnessVerification: null },
    };
    const first = step(
      transition(unchecked, M.CheckAgain()).model,
      changed(['README.md'])
    );
    expect(sheetState(back(first).model)).toBe('Stale');

    // The same edit while Accept is writing the files.
    const accepting = step(
      { ...ready, reviewBusy: true },
      changed(['README.md'])
    );
    expect(accepting.review!.harnessVerification!.stale).toBe(true);
    const written = {
      ...ready.review!,
      changes: ready.review!.changes.map(c => ({
        ...c,
        status: 'applied' as const,
      })),
    };
    const accepted = transition(
      accepting,
      M.ReviewUpdated({ review: written })
    );
    expect(accepted.model.review!.harnessVerification!.stale).toBe(true);
    // Our own writes during Accept keep the verdict and are read back once.
    const quiet = transition(
      step({ ...ready, reviewBusy: true }, changed(own(ready))),
      M.ReviewUpdated({ review: written })
    );
    expect(quiet.model.review!.harnessVerification!.stale).toBe(false);
    expect(names(quiet)).toContain('VerifyFolder');
  });

  it('cannot end green when a file the trial wrote was edited during the check', () => {
    const ready = green();
    const started = transition(ready, M.CheckAgain()).model;
    const runId = started.checkRun!.runId;
    const path = own(ready)[0];
    // The watcher names one of our own paths, so the path alone decides nothing.
    const during = step(started, changed([path]));
    expect(during.review!.harnessVerification!.stale).toBe(false);
    // Putting the files back refuses to overwrite the edit.
    const stuck = transition(
      during,
      M.TrialChecked({
        runId,
        review: {
          ...ready.review!,
          error: path + ' has changed since the change was staged.',
        },
        outcome: outcome(0),
        error: null,
      })
    );
    expect(stuck.model.review!.harnessVerification!.stale).toBe(true);
    expect(sheetState(stuck.model)).not.toBe('Ready');
    expect(stuck.toasts[0]).toMatchObject({ type: 'error' });

    // An edit that lands once the files are back is found by the read the
    // trial asks for.
    const restored = transition(
      during,
      M.TrialChecked({
        runId,
        review: ready.review!,
        outcome: outcome(0),
        error: null,
      })
    );
    expect(names(restored)).toContain('VerifyFolder');
    const result = (m: AppModel, drift: string[], token?: string) =>
      step(
        m,
        M.FolderVerified({
          backupId: 'native-backup',
          token:
            token ??
            m.review!.changes.map(c => c.id + ':' + c.status).join('|'),
          drift,
        })
      );
    expect(sheetState(result(restored.model, []))).toBe('Ready');
    expect(sheetState(result(restored.model, [path]))).toBe('Stale');
    // A read of older statuses, or one that raced a write, decides nothing.
    expect(sheetState(result(restored.model, [path], 'older'))).toBe('Ready');
    expect(
      sheetState(result({ ...restored.model, reviewBusy: true }, [path]))
    ).not.toBe('Stale');
    // The echo of the restored files asks for the same read once idle.
    expect(names(transition(restored.model, changed([path])))).toContain(
      'VerifyFolder'
    );
  });

  it('tells its own paths and their folders from every other path', () => {
    const r = green().review!;
    const [first] = own(green());
    expect(foreignChange(r, own(green()))).toBe(false);
    expect(foreignChange(r, [first.split('/')[0]])).toBe(false);
    expect(foreignChange(r, [first.replaceAll('/', '\\')])).toBe(false);
    expect(foreignChange(r, [first + '.bak'])).toBe(true);
    expect(foreignChange(r, [])).toBe(true);
    expect(foreignChange(r, undefined)).toBe(true);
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

  it('words a result by what was applied when it ran', () => {
    expect(checkVerdict(0, 0)).toBe('Check passed before applying');
    expect(checkVerdict(0, 2)).toBe('Check passed');
    expect(checkVerdict(2, 0)).toBe('Check failed (exit 2) before applying');
    expect(checkVerdict(2, 1)).toBe('Check failed (exit 2)');
  });

  it('keeps Run check out of the browser palette', () => {
    const titles = (m: AppModel) => paletteItems(m).map(item => item.title);
    expect(titles(sample('diff'))).not.toContain('Run check');
    expect(titles(sample('ready'))).not.toContain('Run check');
    // On the desktop a running check takes the entry away.
    expect(titles(running().model)).not.toContain('Run check');
  });
});

describe('Line deltas', () => {
  it('counts added and removed lines as a multiset', () => {
    expect(lineCounts('a\nb\nc', 'a\nx\nc\nd')).toEqual({
      addedLines: 2,
      removedLines: 1,
    });
    expect(lineCounts('a\na', 'a')).toEqual({ addedLines: 0, removedLines: 1 });
  });

  it('adds up a staged change to the numbers of the recorded run', () => {
    const m = sample('ready');
    expect(reviewDelta(m.review!)).toEqual({
      addedLines: SAMPLE_RUN.added,
      removedLines: SAMPLE_RUN.removed,
    });
    const perFile = m.review!.changes.map(c => reviewDelta(m.review!, [c]));
    expect(perFile.reduce((sum, d) => sum + d.addedLines, 0)).toBe(
      SAMPLE_RUN.added
    );
    expect(perFile.reduce((sum, d) => sum + d.removedLines, 0)).toBe(
      SAMPLE_RUN.removed
    );
  });
});
