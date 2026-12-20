import { Effect, Schema } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDemoWorkspacePatch, DEMO_ROOT } from '#lib/demo_workspace';
import type { ArenaAnalysis, ChangeOperation } from '../../types';
import { M, type AppModel, type AppMessage, type Slot } from '../types';
import { transition, projectData } from './AppStore';
import {
  comparisonFiles,
  contestant,
  initialModel,
  mergedOperations,
  resolvePair,
  taskAction,
  validateReviewItems,
  compareReviewChanges,
  reviewCounts,
} from './domain';
import { SaveProject, type Job } from './commands';

const step = (m: AppModel, ...messages: AppMessage[]) =>
  messages.reduce((m, msg) => transition(m, msg).model, m);
const sample = (view: AppModel['view'] = 'arena') =>
  step(
    initialModel(),
    M.DemoWorkspaceLoaded({ patch: createDemoWorkspacePatch({ view }) })
  );
const op = (
  content: string,
  filePath = 'code',
  hash = ''
): ChangeOperation => ({
  type: 'modify',
  filePath,
  isNewFile: false,
  content,
  ...(hash
    ? {
        matchInfo: {
          canonicalHash: hash,
          confidence: 1,
          strategy: 'exact',
          warnings: [],
          hunksApplied: 1,
          addedLines: 1,
          removedLines: 1,
        },
      }
    : {}),
});
const analysis = (...operations: ChangeOperation[]): ArenaAnalysis => ({
  operations,
  fileCount: operations.length,
  errors: [],
  warnings: [],
  avgConfidence: 0,
  fuzzyHunkFiles: 0,
  totalAddedLines: 0,
  totalRemovedLines: 0,
});
const pending = (): AppModel => ({
  ...initialModel(),
  serial: 7,
  rootPath: '/repo',
  view: 'arena',
  submittedComparison: {
    generation: 7,
    taskText: 'work',
    selectedWinners: [],
    slots: initialModel().contestants.map(c => ({
      ...c,
      isAnalyzing: true,
      revision: 7,
    })),
  },
});
const done = (id: Slot, ...ops: ChangeOperation[]) =>
  M.Analyzed({ id, revision: 7, analysis: analysis(...ops) });
const finish = (m: AppModel) =>
  step(m, M.FinishReview(), M.Confirm(), M.ReviewFinished());
async function execute(job: Job) {
  if (job._tag !== 'Effect') throw Error('Expected an effect');
  return Effect.runPromise(job.effect);
}

describe('comparison lifecycle', () => {
  it('tucks Files per split view, honors manual peeks, and restores the Workbench preference', () => {
    const a = step(sample('workspace'), M.SetView({ view: 'arena' }));
    expect(a.rightRailOpen).toBe(false);
    const peek = step(
      a,
      M.ToggleRightRail(),
      M.OpenComparisonFile({ path: 'src/retry.js' })
    );
    expect(peek.rightRailOpen).toBe(true);
    const review = step(
      { ...peek, reviewBusy: true },
      M.ReviewReady({ review: sample('review').review! })
    );
    expect(review.rightRailOpen).toBe(false);
    expect(
      step(review, M.ToggleRightRail(), M.StepReviewChange({ delta: 1 }))
        .rightRailOpen
    ).toBe(true);
    expect(step(review, M.ToggleDiff()).rightRailOpen).toBe(true);
    const workbench = step(review, M.SetView({ view: 'workspace' }));
    expect(workbench.rightRailOpen).toBe(true);
    expect(
      step(
        workbench,
        M.ToggleRightRail(),
        M.SetView({ view: 'arena' }),
        M.SetView({ view: 'workspace' })
      ).rightRailOpen
    ).toBe(false);
  });
  it('reuses the lowest free letter without relabeling existing sources', () => {
    const c = step(
      initialModel(),
      M.AddContestant(),
      M.AddContestant(),
      M.RemoveContestant({ id: 'B' })
    );
    expect(c.contestants.map(c => c.id)).toEqual(['A', 'C', 'D']);
    expect(
      step(c, M.AddContestant()).contestants.map(c => [c.slot, c.name])
    ).toEqual(['A', 'B', 'C', 'D'].map(id => [id, 'Agent ' + id]));
  });
  it.each([
    ['A', 'B'],
    ['B', 'A'],
  ] as const)('settles %s then %s without making a choice', (first, last) => {
    const complete = (id: Slot) =>
      done(
        id,
        op('same', 'a'),
        op(id, 'z'),
        op(id, 'b'),
        op(id, 'aa', 'normalized')
      );
    const one = step(pending(), complete(first));
    expect(one.arenaComparePath).toBeNull();
    const both = step(one, M.SetView({ view: 'workspace' }), complete(last));
    expect(both.view).toBe('workspace');
    expect(both.arenaComparePath).toBe('b');
    expect(comparisonFiles(both).map(f => f.kind)).toEqual([
      'different',
      'different',
      'normalized',
      'identical',
    ]);
    expect(mergedOperations(both)).toEqual([]);
    expect(transition(both, M.StartReviewFromOps()).jobs).toEqual([]);
    const stale = M.PickWinner({
      path: 'b',
      id: 'B',
      revision: 6,
      generation: 7,
    });
    expect(mergedOperations(step(both, stale))).toEqual([]);
    const pick = M.PickWinner({ ...stale, revision: 7 });
    const chosen = step(both, pick);
    expect(mergedOperations(chosen)).toHaveLength(1);
    expect(mergedOperations(step(chosen, pick))).toHaveLength(0);
    expect(
      transition(chosen, M.StartReviewFromOps()).model.confirmation?._tag
    ).toBe('ReviewSelection');
    expect(
      transition({ ...chosen, preparing: 'single' }, M.StartReviewFromOps())
        .jobs
    ).toEqual([]);
  });
  it('rejects duplicates and late responses while preserving usable paths', () => {
    const m = step(
      pending(),
      done('A', op('a'), op('b'), op('ok', 'other')),
      M.AnalysisFailed({ id: 'B', revision: 7, error: 'bad input' })
    );
    expect(m.submittedComparison!.slots[0].error).toContain(
      'Multiple operations'
    );
    expect(m.arenaComparePath).toBe('other');
    expect(m.arenaCompareModels).toBeNull();
    expect(step(m, done('B', op('late'))).submittedComparison).toBe(
      m.submittedComparison
    );
    expect(
      step(pending(), M.ResetArena(), M.Confirm(), done('A', op('late')))
        .submittedComparison
    ).toBeNull();
    expect(step(pending(), done('A'), done('B')).arenaComparePath).toBeNull();
  });
  it('distinguishes deletion, movement, byte equality, normalization and creation', () => {
    const classify = (a: ChangeOperation, b: ChangeOperation) =>
      comparisonFiles(step(pending(), done('A', a), done('B', b)))[0].kind;
    expect(classify(op('x', 'code', 'a'), op('x', 'code', 'b'))).toBe(
      'identical'
    );
    expect(classify(op('x', 'code', 'a'), op(' x', 'code', 'a'))).toBe(
      'normalized'
    );
    expect(classify(op(''), { type: 'delete', filePath: 'code' })).toBe(
      'different'
    );
    expect(
      classify(
        { type: 'move', fromPath: 'code', toPath: 'dest' },
        { type: 'delete', filePath: 'code' }
      )
    ).toBe('different');
    expect(
      classify(op(''), {
        type: 'modify',
        content: '',
        filePath: 'code',
        isNewFile: true,
      })
    ).toBe('different');
    expect(() =>
      validateReviewItems([
        { operation: { type: 'move', fromPath: 'old', toPath: 'a/b' } },
        { operation: op('', 'a\\b') },
      ])
    ).toThrow('Multiple');
    expect(() => validateReviewItems([{ operation: op('', '../a') }])).toThrow(
      'relative'
    );
  });
  it('uses only touching sources, and keeps picks across pair and Task draft changes', () => {
    const slots = (['A', 'B', 'C', 'D'] as const).map(id => ({
      ...contestant(id),
      analysis: analysis(
        op(id),
        ...(['B', 'D'].includes(id) ? [op(id, 'bd')] : [])
      ),
    }));
    const m: AppModel = {
      ...pending(),
      contestants: slots,
      submittedComparison: { ...pending().submittedComparison!, slots },
    };
    expect(resolvePair(comparisonFiles(m)[0])).toEqual(['B', 'D']);
    const picked = step(
      m,
      M.PickWinner({ path: 'code', id: 'B', generation: 7, revision: 0 }),
      M.OpenComparisonFile({ path: 'code' }),
      M.SetComparisonSide({ side: 'right', id: 'D' })
    );
    const edited = step(
      picked,
      M.SetView({ view: 'workspace' }),
      M.SetContestant({ id: 'B', field: 'name', value: 'new' }),
      M.RemoveContestant({ id: 'C' }),
      M.SetField({ field: 'instructions', value: 'another task' })
    );
    expect(edited.arenaCompareModels).toEqual(['A', 'D']);
    expect(edited.submittedComparison).toBe(picked.submittedComparison);
    expect(mergedOperations(edited)[0].sourceModel).toBe('B · Agent B');
    expect(step(edited, M.RunAcpDuel()).submittedComparison).toBe(
      picked.submittedComparison
    );
  });
  it('confirms response replacement and invalidates only the replaced source', () => {
    const m = step(
      pending(),
      done('A', op('a')),
      done('B', op('b', 'other')),
      M.PickWinner({ path: 'code', id: 'A', generation: 7, revision: 7 }),
      M.PickWinner({ path: 'other', id: 'B', generation: 7, revision: 7 })
    );
    const request = step(
      { ...m, instructions: 'work' },
      M.OpenModal({ modal: 'settings' }),
      M.ToggleLegacyClipboard(),
      M.SaveSettings(),
      M.SetContestant({ id: 'A', field: 'rawMarkdown', value: 'new' }),
      M.AnalyzeArenaMarkdown({ id: 'A' })
    );
    expect(request.confirmation?._tag).toBe('ReplaceResponse');
    expect(request.submittedComparison).toBe(m.submittedComparison);
    const replaced = step(request, M.Confirm(), done('A', op('stale')));
    expect(replaced.submittedComparison!.slots[0].analysis).toBeNull();
    expect(replaced.submittedComparison!.selectedWinners).toEqual([
      ['other', 'B'],
    ]);
  });
  it('rejects manual analysis until Settings opts in, then stages the pasted comparison in memory', async () => {
    const initial = sample('workspace');
    const id = 'A',
      value = initial.submittedComparison!.slots[0].rawMarkdown;
    const input = M.SetContestant({ id, field: 'rawMarkdown', value });
    const analyze = M.AnalyzeArenaMarkdown({ id });
    const locked = step(initial, input, analyze);
    expect(locked.contestants[0].rawMarkdown).toBe('');
    expect(locked.confirmation).toBeNull();
    expect(locked.submittedComparison).toBe(initial.submittedComparison);
    const enabled = step(
      initial,
      M.OpenModal({ modal: 'settings' }),
      M.ToggleLegacyClipboard(),
      M.SaveSettings(),
      input,
      analyze
    );
    expect(enabled.confirmation?._tag).toBe('ReplaceResponse');
    const pending = transition(enabled, M.Confirm());
    const result = await execute(pending.jobs[0]);
    if (!Schema.is(M)(result) || result._tag !== 'Analyzed')
      throw Error('Expected sample analysis');
    const analyzed = step(pending.model, result);
    expect(analyzed.view).toBe('arena');
    expect(comparisonFiles(analyzed)).toHaveLength(3);
    const disabled = step(
      analyzed,
      M.OpenModal({ modal: 'settings' }),
      M.ToggleLegacyClipboard(),
      M.SaveSettings()
    );
    expect(disabled.contestants[0].rawMarkdown).toBe('');
    expect(disabled.submittedComparison).toBe(analyzed.submittedComparison);
  });
  it('retains single agent through Ask and edit tasks, including a late verify detection', () => {
    const m = step(
      { ...initialModel(), rootPath: '/repo' },
      M.SetTaskMode({ mode: 'single' }),
      M.ToggleAutoVerify(),
      M.VerifyDetected({ version: 0, rootPath: '/repo', command: 'test' }),
      M.SetTaskMode({ mode: 'ask' }),
      M.ApplySpell({ id: 'exorcise-bugs' })
    );
    expect(m.autoVerify).toBe(false);
    expect(m.taskMode).toBe('single');
    expect(taskAction(m).label).toBe('Generate patch');
    expect(
      step(m, M.CastTarot({ path: 'a', instructions: 'fix', mode: 'edit' }))
        .taskMode
    ).toBe('single');
    expect(
      taskAction(
        step(m, M.ToggleAutoVerify(), M.SetTaskMode({ mode: 'compare' }))
      ).message._tag
    ).toBe('RunAcpDuel');
  });
});

describe('review safety', () => {
  it('returns to the matching origin only when nothing was applied', () => {
    const m = sample('review');
    expect(finish(m).view).toBe('arena');
    expect(finish(m).submittedComparison).toBe(m.submittedComparison);
    expect(
      finish({
        ...m,
        review: { ...m.review!, origin: 'task', comparisonGeneration: null },
      }).view
    ).toBe('workspace');
    expect(
      finish({ ...m, review: { ...m.review!, comparisonGeneration: 900 } }).view
    ).toBe('workspace');
    expect(step(m, M.LoadDemoWorkspace(), M.ResetArena()).review).toBe(
      m.review
    );
    expect(
      step(m, M.Failed({ scope: 'review', error: 'cleanup' })).review
    ).toBe(m.review);
  });
  it('runs sample commands entirely in memory and discards applied proposals on Finish', async () => {
    const m = sample('review');
    const applying = transition(m, M.ApplyChange({ id: m.review!.activeId }));
    const result = await execute(applying.jobs[0]);
    if (!Schema.is(M)(result) || result._tag !== 'ReviewUpdated')
      throw Error('Expected review update');
    const updated = step(applying.model, result);
    expect(reviewCounts(updated.review!).applied).toBe(1);
    const finished = finish(updated);
    expect(finished.submittedComparison).toBeNull();
    expect(finished.view).toBe('workspace');
    for (const action of [
      M.RunAcpDuel(),
      M.RunAcpSingle(),
      M.ProbeAcp({ id: 'A' }),
      M.RunTerminal(),
      M.InstallCli(),
    ])
      expect(transition(m, action).jobs).toEqual([]);
  });
  it('orders by actual review risk before ordinal path', () => {
    const items = sample('review').review!.changes;
    const deletion = {
      ...items[0],
      operation: { type: 'delete' as const, filePath: 'z' },
    };
    expect(
      [...items].reverse().concat(deletion).sort(compareReviewChanges)
    ).toEqual([deletion, ...items]);
  });
});

describe('sample preferences', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('keeps URL overrides out of both stores even after an unrelated preference change', async () => {
    const writes = new Map<string, string>();
    vi.stubGlobal('window', {
      localStorage: {
        setItem: (key: string, value: string) => writes.set(key, value),
      },
    });
    const initial = { ...initialModel(), theme: 'sage' as const, dark: false };
    const loaded = transition(
      initial,
      M.DemoWorkspaceLoaded({
        patch: createDemoWorkspacePatch({ theme: 'ember', dark: true }),
      })
    );
    for (const job of loaded.jobs) await execute(job);
    await execute(
      SaveProject.make({ rootPath: DEMO_ROOT, data: projectData(loaded.model) })
    );
    expect(writes.size).toBe(0);
    const changed = transition(loaded.model, M.ToggleQuips());
    for (const job of changed.jobs) await execute(job);
    expect(JSON.parse(writes.get('app-settings.json')!)).toMatchObject({
      theme: 'sage',
      dark: false,
      arcaneQuipsEnabled: true,
    });
    const explicit = transition(changed.model, M.SetTheme({ theme: 'violet' }));
    for (const job of explicit.jobs) await execute(job);
    expect(writes.get('repo-wizard.theme')).toBe('violet');
    expect(writes.has('repo-wizard.scheme')).toBe(false);
  });
});
