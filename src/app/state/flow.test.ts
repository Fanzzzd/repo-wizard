import { describe, expect, it } from 'vitest';
import { createDemoWorkspacePatch } from '#lib/demo_workspace';
import type { AcpDiscoveredAgent, AcpProbeResult } from '../../types';
import { M, type AppModel, type AppMessage } from '../types';
import { paletteItems } from '../components/CommandPalette';
import { transition } from './AppStore';
import {
  canRunTask,
  checkVerdict,
  cleanCheckOutput,
  comparisonFiles,
  fileDelta,
  initialModel,
  lineCounts,
  readCheckExit,
  reviewCheckStatus,
  runReadiness,
  wrapCheckCommand,
} from './domain';

const step = (m: AppModel, ...messages: AppMessage[]) =>
  messages.reduce((m, msg) => transition(m, msg).model, m);
const sample = (view: AppModel['view'] = 'workspace') =>
  step(
    initialModel(),
    M.DemoWorkspaceLoaded({ patch: createDemoWorkspacePatch({ view }) })
  );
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
  it('names the agent it will start and binds a model per slot after one press', () => {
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
    expect(pressed.model.contestants.map(c => c.acpAgentId)).toEqual([
      'claude',
      'claude',
    ]);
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
    expect(bound.contestants.map(c => c.acpModelId)).toEqual([
      'opus',
      'sonnet',
    ]);
    expect(runReadiness(bound)).toMatchObject({
      kind: 'instructions',
      hint: 'Write task instructions to run.',
    });
    const ready = { ...bound, instructions: 'Retry once on 504' };
    expect(runReadiness(ready).kind).toBe('ready');
    expect(canRunTask(ready)).toBe(true);
  });

  it('connects the single agent in Agent mode', () => {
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

  it('connects every distinct agent that Compare slots name', () => {
    const cold = desktop();
    const mixed: AppModel = {
      ...cold,
      contestants: cold.contestants.map((c, i) => ({
        ...c,
        acpAgentId: i ? 'codex' : 'claude',
      })),
    };
    expect(runReadiness(mixed)).toMatchObject({
      kind: 'connect',
      label: 'Connect Claude Code + Codex CLI',
      hint: 'Starts their local processes to list models.',
    });
    const pressed = transition(mixed, M.ConnectAgents());
    expect(pressed.jobs.map(job => job.name)).toEqual(['ProbeAcp', 'ProbeAcp']);
    expect(pressed.model.probing).toEqual(['claude', 'codex']);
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
    expect(pressed.model.contestants).toEqual(m.contestants);
    expect(pressed.model.modal).toBeNull();
    expect(paletteItems(m).map(item => item.action._tag)).not.toContain(
      'ConnectAgents'
    );
  });
});

describe('Attach chips', () => {
  const enabledTypes = (m: AppModel) =>
    m.metaPrompts
      .filter(p => m.enabledMetaPromptIds.includes(p.id))
      .map(p => p.magicType ?? p.name);

  it('toggles the file tree in one press without opening a modal', () => {
    const m = sample();
    expect(enabledTypes(m)).toContain('file-tree');
    const off = step(m, M.ToggleExtra({ kind: 'tree' }));
    expect(enabledTypes(off)).not.toContain('file-tree');
    expect(off.modal).toBeNull();
    const on = step(off, M.ToggleExtra({ kind: 'tree' }));
    expect(enabledTypes(on)).toContain('file-tree');
    expect(on.metaPrompts).toHaveLength(m.metaPrompts.length);
    expect(on.modal).toBeNull();
  });

  it('keeps Git diff and terminal output desktop-only in the sample', () => {
    const m = sample();
    for (const kind of ['git', 'terminal'] as const) {
      const result = transition(m, M.ToggleExtra({ kind }));
      expect(result.model.enabledMetaPromptIds).toEqual(m.enabledMetaPromptIds);
      expect(result.toasts[0]).toMatchObject({ type: 'warning' });
    }
  });

  it('attaches a Git diff on desktop and detaches it again', () => {
    const m = desktop();
    const on = step(m, M.ToggleExtra({ kind: 'git' }));
    expect(enabledTypes(on)).toContain('git-diff');
    expect(on.modal).toBeNull();
    const off = step(on, M.ToggleExtra({ kind: 'git' }));
    expect(enabledTypes(off)).not.toContain('git-diff');
    // The definition stays, so the next press reuses its configuration.
    expect(off.metaPrompts).toHaveLength(on.metaPrompts.length);
  });

  it('opens the terminal first when there is no output to attach', () => {
    const m = desktop();
    const empty = step(m, M.ToggleExtra({ kind: 'terminal' }));
    expect(empty.modal).toBe('terminal');
    expect(enabledTypes(empty)).not.toContain('terminal-command');
    const captured = step(
      { ...m, terminalOutput: '12 passed' },
      M.ToggleExtra({ kind: 'terminal' })
    );
    expect(enabledTypes(captured)).toContain('terminal-command');
  });
});

describe('Review check', () => {
  const review = (verifyCmd = 'pnpm test'): AppModel => ({
    ...sample('review'),
    rootPath: '/repo',
    verifyCmd,
  });
  const running = () => transition(review(), M.RunReviewCheck());
  const token = (m: AppModel) => m.review!.check!.token;
  const applyActive = (m: AppModel): AppModel => ({
    ...m,
    review: {
      ...m.review!,
      changes: m.review!.changes.map(c =>
        c.id === m.review!.activeId ? { ...c, status: 'applied' as const } : c
      ),
    },
  });

  it('wraps the command so the shell reports its own exit code', () => {
    const line = wrapCheckCommand("pnpm test -- -t 'retry'", 'c7');
    expect(line).toBe(
      "sh -c 'pnpm test -- -t '\\''retry'\\''; echo __RW_CHECK_c7_$?__'; exit"
    );
    expect(readCheckExit('12 passed\n__RW_CHECK_c7_0__\n', 'c7')).toBe(0);
    expect(readCheckExit('1 failed\r\n__RW_CHECK_c7_101__\r\n', 'c7')).toBe(
      101
    );
    // The echoed command line and other tokens are not results.
    expect(readCheckExit(line, 'c7')).toBeNull();
    expect(readCheckExit('__RW_CHECK_c8_0__', 'c7')).toBeNull();
  });

  it('runs nothing in the sample and says so', () => {
    const m = sample('review');
    const result = transition(m, M.RunReviewCheck());
    expect(result.jobs).toEqual([]);
    expect(result.model.review!.check ?? null).toBeNull();
    expect(result.toasts[0]).toMatchObject({
      type: 'warning',
      title: 'Checks run in the desktop app. Nothing ran here.',
    });
  });

  it('opens the terminal when no check command is known', () => {
    const result = transition(review(''), M.RunReviewCheck());
    expect(result.jobs).toEqual([]);
    expect(result.model.modal).toBe('terminal');
    expect(result.model.review!.check ?? null).toBeNull();
  });

  it('starts the detected command and blocks file writes while it runs', () => {
    const { model, jobs } = running();
    expect(jobs.map(job => job.name)).toEqual(['RunTerminal']);
    expect(model.terminalBusy).toBe(true);
    expect(model.review!.check).toMatchObject({
      command: 'pnpm test',
      state: 'running',
      exitCode: null,
      appliedIds: [],
    });
    expect(reviewCheckStatus(model.review!, true)?.state).toBe('running');
    for (const msg of [
      M.ApplyChange({ id: model.review!.activeId }),
      M.ApplyAllChanges(),
      M.FinishReview(),
    ]) {
      const blocked = transition(model, msg);
      expect(blocked.jobs).toEqual([]);
      expect(blocked.toasts[0]?.type).toBe('warning');
    }
  });

  it('claims a pass only from a parsed exit code 0', () => {
    const { model } = running();
    const mark = '__RW_CHECK_' + token(model) + '_';
    const partial = step(
      model,
      M.TerminalChunk({ text: '12 passed\n', done: false })
    );
    expect(partial.review!.check!.state).toBe('running');
    const done = transition(
      partial,
      M.TerminalChunk({ text: mark + '0__\n', done: true })
    );
    expect(done.model.review!.check).toMatchObject({
      state: 'passed',
      exitCode: 0,
    });
    expect(done.model.terminalBusy).toBe(false);
    expect(done.model.terminalOutput).toBe('12 passed\n');
    // Nothing was applied, so the result is a baseline: info, never success.
    expect(done.toasts[0]).toEqual({
      type: 'info',
      title: 'Check passed before applying · pnpm test',
    });
  });

  it('reports the exit code of a failed check', () => {
    const { model } = running();
    const done = transition(
      model,
      M.TerminalChunk({
        text: '1 failed\n__RW_CHECK_' + token(model) + '_1__\n',
        done: true,
      })
    );
    expect(done.model.review!.check).toMatchObject({
      state: 'failed',
      exitCode: 1,
    });
    expect(done.toasts[0]).toMatchObject({ type: 'error' });
    expect(done.toasts[0].title).toContain('Check failed (exit 1)');
  });

  it('leaves the result unknown when the shell ends without an exit code', () => {
    const { model } = running();
    const done = transition(
      model,
      M.TerminalChunk({ text: 'killed', done: true })
    );
    expect(done.model.review!.check).toMatchObject({
      state: 'unknown',
      exitCode: null,
    });
    expect(done.toasts).toEqual([]);
    // A running check whose terminal is gone is unknown too, never passed.
    expect(reviewCheckStatus(model.review!, false)?.state).toBe('unknown');
  });

  it('gives a green pass only to the applied set it ran against', () => {
    const applied = applyActive(review());
    const started = transition(applied, M.RunReviewCheck()).model;
    const done = transition(
      started,
      M.TerminalChunk({
        text: '__RW_CHECK_' + token(started) + '_0__',
        done: true,
      })
    );
    expect(done.toasts[0]).toEqual({
      type: 'success',
      title: 'Check passed · pnpm test',
    });
    const status = reviewCheckStatus(done.model.review!, false)!;
    expect(status).toMatchObject({
      state: 'passed',
      stale: false,
      applied: 1,
      total: 3,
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
    const finished = step(
      model,
      M.TerminalChunk({
        text: '__RW_CHECK_' + token(model) + '_0__',
        done: true,
      })
    );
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
    const passed = step(
      started,
      M.TerminalChunk({
        text: '__RW_CHECK_' + token(started) + '_0__',
        done: true,
      })
    );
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
    const finishedMidRun = transition(
      editedMidRun,
      M.TerminalChunk({
        text: '__RW_CHECK_' + token(running2) + '_0__',
        done: true,
      })
    );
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

  it('words a result by what was applied when it ran', () => {
    expect(checkVerdict(0, 0)).toBe('Check passed before applying');
    expect(checkVerdict(0, 2)).toBe('Check passed');
    expect(checkVerdict(2, 0)).toBe('Check failed (exit 2) before applying');
    expect(checkVerdict(2, 1)).toBe('Check failed (exit 2)');
    const check = {
      command: 'pnpm test',
      token: 'c1',
      state: 'passed' as const,
      exitCode: 0,
      appliedIds: [],
    };
    expect(cleanCheckOutput('ok\n__RW_CHECK_c1_0__\n', check)).not.toContain(
      '__RW_CHECK'
    );
  });

  it('keeps Run check out of the browser palette', () => {
    const titles = (m: AppModel) => paletteItems(m).map(item => item.title);
    expect(titles(sample('review'))).not.toContain('Run check');
    expect(titles(sample('workspace'))).not.toContain('Run check');
  });
});

describe('Per-file line deltas', () => {
  it('counts added and removed lines as a multiset', () => {
    expect(lineCounts('a\nb\nc', 'a\nx\nc\nd')).toEqual({
      addedLines: 2,
      removedLines: 1,
    });
    expect(lineCounts('a\na', 'a')).toEqual({ addedLines: 0, removedLines: 1 });
  });

  it('prefers patch telemetry and otherwise counts against the full file', () => {
    const m = sample('arena');
    const files = comparisonFiles(m);
    const deltas = (slot: string) =>
      files.map(f => {
        const source = f.sources.find(s => s.slot.id === slot)!;
        return fileDelta(m, source.operation);
      });
    // Per-file numbers add up to the proposal totals shown on the Workbench.
    for (const slot of m.submittedComparison!.slots) {
      const sum = deltas(slot.id).reduce(
        (total, d) => ({
          added: total.added + (d?.addedLines ?? 0),
          removed: total.removed + (d?.removedLines ?? 0),
        }),
        { added: 0, removed: 0 }
      );
      expect(sum).toEqual({
        added: slot.analysis!.totalAddedLines,
        removed: slot.analysis!.totalRemovedLines,
      });
    }
    const operation = files[0].sources[0].operation;
    expect(
      fileDelta(m, {
        type: 'modify',
        filePath: 'src/deliver.js',
        content: 'x',
        isNewFile: false,
        matchInfo: {
          strategy: 'exact',
          confidence: 1,
          hunksApplied: 1,
          warnings: [],
          addedLines: 7,
          removedLines: 4,
        },
      })
    ).toEqual({ addedLines: 7, removedLines: 4 });
    // No original to count against means no number, not a guess.
    expect(fileDelta({ ...m, context: [] }, operation)).toBeUndefined();
    expect(
      fileDelta(
        { ...m, context: m.context.map(f => ({ ...f, isSkeleton: true })) },
        operation
      )
    ).toBeUndefined();
    expect(
      fileDelta(m, { type: 'move', fromPath: 'a', toPath: 'b' })
    ).toBeUndefined();
  });
});
