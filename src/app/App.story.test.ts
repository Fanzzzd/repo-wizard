import { assert, describe, it } from '@effect/vitest';
import { Channel } from '@tauri-apps/api/core';
import { mockIPC } from '@tauri-apps/api/mocks';
import { Effect, Fiber, Stream, Schema } from 'effect';
import { HtmlPlay, HtmlLocator, HtmlScene } from 'effect/ui/html/testing';
import { Locator, Story, TestHost } from 'effect/ui/testing';
import { afterEach, expect, vi } from 'vitest';
import { AppError } from '#lib/error';
import { AttachMonacoDiff } from '#lib/monaco_mount';
import { getArenaVerdict } from '#lib/wizard_lore';
import {
  applyChange,
  startReviewFromOperations,
} from '../services/reviewService';
import * as api from '../services/tauriApi';
import { FocusCurrent } from './components/ChangeNavigator';
import { App, Observatory } from './App';
import { M, type AppModel } from './types';
import {
  initialModel,
  autoPick,
  bindDuel,
  computeFileConsensus,
  isNativeFastAgent,
  pickDefaultModelId,
} from './state/domain';
import { transition } from './state/AppStore';
import { liveTurn } from './state/acp';
import { paletteItems } from './components/CommandPalette';
import type {
  AcpDiscoveredAgent,
  AcpProbeResult,
  ArenaAnalysis,
  HarnessRunResult,
  HarnessStreamEvent,
  MatchStrategy,
  PatchTelemetry,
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
const analysis = (content: string, errors: string[] = []): ArenaAnalysis => ({
  operations: ['constructor', '__proto__'].map(filePath => ({
    type: 'modify',
    filePath,
    content,
    isNewFile: false,
  })),
  fileCount: 2,
  totalAddedLines: 1,
  totalRemovedLines: 1,
  avgConfidence: 1,
  fuzzyHunkFiles: 0,
  errors,
  warnings: [],
});

function startTurn(action: 'single' | 'duel') {
  const base = initialModel();
  const m: AppModel = {
    ...base,
    rootPath: '/repo',
    instructions: 'change',
    agents: [native],
    probes: [[native.id, probe]],
    selectedAgentId: native.id,
    selectedModelId: pickDefaultModelId(probe),
    contestants: bindDuel(base.contestants, native.id, probe),
  };
  const started = transition(
    m,
    action === 'single' ? M.RunAcpSingle() : M.RunAcpDuel()
  );
  return transition(
    started.model,
    M.Prepared({ action, prompt: 'a', time: 100 })
  ).model;
}

describe('ACP completion', () => {
  afterEach(() => vi.unstubAllGlobals());

  async function resolveTurn(
    action: 'single' | 'duel',
    terminalEvents: (
      | { stopReason?: unknown }
      | { error: string; afterMs?: number }
    )[],
    delayMs = 0,
    ipcResponse: string | Promise<string> = delayMs ? 'IPC response' : 'patch'
  ) {
    const active = startTurn(action);
    vi.stubGlobal('window', { crypto: globalThis.crypto });
    mockIPC((command, args) => {
      if (
        command !== 'run_acp_prompt' ||
        !args ||
        !('onEvent' in args) ||
        !(args.onEvent instanceof Channel)
      )
        throw new Error('Expected a native ACP prompt channel');
      const channel = args.onEvent;
      channel.onmessage({ type: 'textDelta', data: 'partial' });
      const deliver = () => {
        for (const fields of terminalEvents) {
          if ('error' in fields) {
            const fail = () =>
              channel.onmessage({ type: 'error', data: fields.error });
            if (fields.afterMs) setTimeout(fail, fields.afterMs);
            else fail();
          } else {
            channel.onmessage({
              type: 'done',
              data: { fullText: 'patch', ...fields },
            });
          }
        }
      };
      if (delayMs) setTimeout(deliver, delayMs);
      else deliver();
      return ipcResponse;
    });
    const events = await Effect.runPromise(
      Stream.runCollect(liveTurn(active.runs[0]).stream)
    );
    const last = events.at(-1);
    assert.isDefined(last);
    assert.strictEqual(last._tag, 'AcpDone');
    return transition(active, last);
  }

  for (const action of ['single', 'duel'] as const) {
    it(`reports a ${action} error without waiting for unresolved IPC`, async () => {
      const { model, jobs } = await resolveTurn(
        action,
        [{ error: 'Agent stopped' }],
        0,
        new Promise<string>(() => {})
      );
      assert.isEmpty(jobs);
      const result =
        action === 'single'
          ? model.single
          : (model.submittedComparison?.slots ?? model.contestants)[0];
      assert.strictEqual(result.streamStatus, 'Agent stopped');
    });

    it.each([
      { name: 'absent done event', done: [] },
      { name: 'missing stop reason', done: [{}] },
      { name: 'empty stop reason', done: [{ stopReason: '' }] },
      { name: 'blank stop reason', done: [{ stopReason: '   ' }] },
      { name: 'non-string stop reason', done: [{ stopReason: 5 }] },
      { name: 'unaccepted stop reason', done: [{ stopReason: 'max_tokens' }] },
      {
        name: 'invalid then valid completion',
        done: [{ stopReason: null }, { stopReason: 'end_turn' }],
      },
    ])(`rejects a resolved ${action} turn with $name`, async ({ done }) => {
      const { model, jobs, toasts } = await resolveTurn(action, done);
      assert.isEmpty(jobs);
      assert.isFalse(model.reviewBusy);
      assert.isNull(model.review);
      assert.isFalse(
        (model.submittedComparison?.slots ?? model.contestants)[0].isAnalyzing
      );
      if (action === 'single') {
        assert.match(model.single.streamStatus, /Incomplete ACP turn/);
        assert.strictEqual(toasts[0].type, 'error');
      } else {
        assert.match(
          (model.submittedComparison?.slots ?? model.contestants)[0].error ??
            '',
          /Incomplete ACP turn/
        );
        assert.isFalse(
          (model.submittedComparison?.slots ?? model.contestants)[0].isStreaming
        );
      }
    });

    it.each([
      { event: { error: 'Agent interrupted' }, message: /Agent interrupted/ },
      { event: { stopReason: 'max_tokens' }, message: /max_tokens/ },
    ])(
      `rejects a late ${action} failure ($message) even if followed by a valid done`,
      async ({ event, message }) => {
        const { model, jobs } = await resolveTurn(
          action,
          [event, { stopReason: 'end_turn' }],
          10
        );
        assert.isEmpty(jobs);
        const result =
          action === 'single'
            ? model.single
            : (model.submittedComparison?.slots ?? model.contestants)[0];
        assert.match(result.streamStatus, message);
      }
    );

    it.each([
      { delayMs: 0, afterMs: 0 },
      { delayMs: 10, afterMs: 0 },
      { delayMs: 0, afterMs: 40 },
      { delayMs: 180, afterMs: 40 },
    ])(
      `rejects a ${action} error $afterMs ms after valid done (channel delay $delayMs ms)`,
      async ({ delayMs, afterMs }) => {
        const { model, jobs } = await resolveTurn(
          action,
          [{ stopReason: 'end_turn' }, { error: 'Agent interrupted', afterMs }],
          delayMs
        );
        assert.isEmpty(jobs);
        assert.isFalse(model.reviewBusy);
        assert.isNull(model.review);
        assert.isFalse(
          (model.submittedComparison?.slots ?? model.contestants)[0].isAnalyzing
        );
        const result =
          action === 'single'
            ? model.single
            : (model.submittedComparison?.slots ?? model.contestants)[0];
        assert.strictEqual(result.streamStatus, 'Agent interrupted');
      }
    );

    it.each([
      { stopReason: 'end_turn', delayMs: 0 },
      { stopReason: ' STOP_SEQUENCE ', delayMs: 0 },
      { stopReason: 'completed', delayMs: 0 },
      { stopReason: 'end_turn', delayMs: 10 },
      { stopReason: 'stop_sequence', delayMs: 10 },
      { stopReason: 'completed', delayMs: 10 },
    ])(
      `advances a confirmed ${action} turn after $stopReason (channel delay $delayMs ms)`,
      async ({ stopReason, delayMs }) => {
        const { model, jobs } = await resolveTurn(
          action,
          [{ stopReason }],
          delayMs
        );
        const single = action === 'single';
        assert.deepEqual(
          jobs.map(job => job.name),
          [single ? 'StartReviewFromMarkdown' : 'AnalyzeArenaMarkdown']
        );
        assert.strictEqual(model.reviewBusy, single);
        assert.strictEqual(
          (model.submittedComparison?.slots ?? model.contestants)[0]
            .isAnalyzing,
          !single
        );
        const result = single
          ? model.single
          : (model.submittedComparison?.slots ?? model.contestants)[0];
        assert.strictEqual(result.streamStatus, 'Complete');
        assert.strictEqual(result.rawMarkdown, 'patch');
      }
    );
  }
});

describe('Arena review preconditions', () => {
  const create = {
    type: 'rewrite',
    filePath: 'new.ts',
    isNewFile: true,
    requireAbsent: true,
    content: 'new',
  } as const;
  const remove = {
    type: 'delete',
    filePath: 'old.ts',
    expectedContent: 'original\n',
  } as const;
  const exists = "Cannot create 'new.ts': target file already exists";
  const changed = "Cannot delete 'old.ts': file changed since patch analysis";
  const stage = () =>
    startReviewFromOperations(
      [{ operation: create }, { operation: remove }],
      '/repo'
    );

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function workspace() {
    const files = new Map([['/repo/old.ts', 'original\r\n']]);
    vi.spyOn(api, 'backupFiles').mockResolvedValue('snapshot');
    const readBackup = vi
      .spyOn(api, 'readFileFromBackup')
      .mockImplementation(async (_, path) => {
        const content = files.get('/repo/' + path);
        if (content === undefined) throw Error('No such file or directory');
        return content;
      });
    const cleanup = vi.spyOn(api, 'deleteBackup').mockResolvedValue();
    vi.stubGlobal('window', { crypto: globalThis.crypto });
    const invoke = vi.fn();
    mockIPC(invoke);
    return { files, cleanup, readBackup, invoke };
  }

  it.each([
    { path: '/repo/new.ts', content: '', message: exists },
    { path: '/repo/old.ts', content: 'edited', message: changed },
    {
      path: '/repo/old.ts',
      content: null,
      message: "Cannot delete 'old.ts': target file does not exist",
    },
  ])(
    'rejects the entire review and removes its backup on $message',
    async ({ path, content, message }) => {
      const { files, cleanup } = workspace();
      if (content === null) files.delete(path);
      else files.set(path, content);
      await expect(stage()).rejects.toThrow(message);
      expect(cleanup).toHaveBeenCalledWith('snapshot');
    }
  );

  it.each([
    'An internal error occurred: File new.ts not found in backup snapshot',
    'NotFound',
    'No such file',
    'ENOENT',
  ])('recognizes a missing backup file reported as %s', async cause => {
    const { readBackup } = workspace();
    readBackup.mockRejectedValueOnce(new AppError('Backup read failed', cause));
    const { changes } = await stage();
    assert.deepEqual(changes[0].operation, create);
  });

  it.each([
    new AppError(
      'Failed to read NotFound.ts',
      'Permission denied (os error 13)'
    ),
    Object.assign(new Error('Cannot read NotFound.ts'), { code: 'EACCES' }),
    new Error('Input/output error'),
    new Error('Invalid UTF-8'),
  ])(
    'propagates %s and removes the backup instead of staging a create',
    async error => {
      const { readBackup, cleanup } = workspace();
      readBackup.mockRejectedValueOnce(error);
      await expect(stage()).rejects.toBe(error);
      expect(cleanup).toHaveBeenCalledWith('snapshot');
    }
  );

  it('propagates native guard failures without falling back to an unguarded mutation', async () => {
    const { invoke } = workspace();
    const { changes } = await stage();
    invoke
      .mockRejectedValueOnce(Error(exists))
      .mockRejectedValueOnce(Error(changed));
    await expect(applyChange(changes[0], '/repo')).rejects.toThrow(exists);
    await expect(applyChange(changes[1], '/repo')).rejects.toThrow(changed);
    assert.deepEqual(
      invoke.mock.calls.map(([command]) => command),
      ['create_file_exclusive', 'delete_file_if_matches']
    );
  });

  it('applies create and CRLF-equivalent delete with only the guarded IPC calls', async () => {
    const { invoke } = workspace();
    const { changes } = await stage();
    assert.deepEqual(
      changes.map(c => c.operation),
      [create, remove]
    );
    for (const change of changes) await applyChange(change, '/repo');
    assert.deepEqual(invoke.mock.calls, [
      ['create_file_exclusive', { path: '/repo/new.ts', content: 'new' }],
      [
        'delete_file_if_matches',
        { path: '/repo/old.ts', expectedContent: 'original\n' },
      ],
    ]);
  });

  it('sends null when a delete has no expected content', async () => {
    const { invoke } = workspace();
    const { changes } = await startReviewFromOperations(
      [{ operation: { type: 'delete', filePath: 'old.ts' } }],
      '/repo'
    );
    await applyChange(changes[0], '/repo');
    expect(invoke).toHaveBeenCalledWith('delete_file_if_matches', {
      path: '/repo/old.ts',
      expectedContent: null,
    });
  });
});

describe('Arena verdicts', () => {
  function patch(
    strategy: MatchStrategy,
    confidence: number,
    details: Pick<PatchTelemetry, 'canonicalHash' | 'entropy'> = {}
  ): ArenaAnalysis {
    return {
      ...analysis('patch'),
      fileCount: 1,
      avgConfidence: confidence,
      fuzzyHunkFiles:
        strategy === 'fuzzy' || strategy === 'indent_normalized' ? 1 : 0,
      operations: [
        {
          type: strategy === 'rewrite' ? 'rewrite' : 'modify',
          filePath: 'file.ts',
          content: 'patch',
          isNewFile: strategy === 'new_file',
          matchInfo: {
            strategy,
            confidence,
            hunksApplied: 1,
            addedLines: 1,
            removedLines: 1,
            warnings: [],
            ...details,
          },
        },
      ],
    };
  }

  it.effect(
    'opens match information from File details in both preference modes',
    () =>
      Effect.gen(function* () {
        const base = initialModel();
        const analyzed = patch('fuzzy', 0.94, {
          canonicalHash: 'ab12cd34ef56ab78',
          entropy: {
            meanBits: 7,
            baselineBits: 3,
            zScore: 2.35,
            curseLevel: 'cursed',
            suspiciousLines: [],
          },
        });
        for (const arcaneQuipsEnabled of [false, true]) {
          const inspection = yield* HtmlScene.make(Observatory, {});
          const second = patch('exact', 1);
          second.operations = [
            {
              type: 'modify',
              filePath: 'file.ts',
              content: 'patch 2',
              isNewFile: false,
            },
          ];
          const slots = [
            { ...base.contestants[0], analysis: analyzed },
            { ...base.contestants[1], analysis: second },
          ];
          inspection
            .given({
              ...base,
              rootPath: '/repo',
              view: 'arena',
              arcaneQuipsEnabled,
              arenaComparePath: 'file.ts',
              submittedComparison: {
                slots,
                generation: 1,
                taskText: 'Inspect',
                selectedWinners: [],
              },
            })
            .expectMount(
              AttachMonacoDiff({
                purpose: 'compare',
                documentKey: JSON.stringify([1, 'file.ts', 'A', 'B']),
                originalAriaLabel: 'A · Agent A · file.ts',
                modifiedAriaLabel: 'B · Agent B · file.ts',
                language: 'typescript',
                dark: false,
                renderSideBySide: true,
                original: 'patch',
                modified: 'patch 2',
              })
            )
            .click('Details')
            .expect(Locator.className('rw-details-body'))
            .toHaveText(
              /Fuzzy.*1 hunk.*ab12cd34ef56ab78.*Line surprisal · z 2\.35/
            );
          inspection.expect(Locator.text('Cursed')).toHaveCount(0);
        }
      })
  );

  for (const mode of ['quip', 'serious'] as const) {
    it(`describes actual match strategies in ${mode} copy`, () => {
      const verdict = (a: ArenaAnalysis) => getArenaVerdict(a)[mode];
      const exact = patch('exact', 1);
      const fuzzy = patch('fuzzy', 0.994);
      assert.include(
        verdict(exact),
        '100% exact hunks with minimal diff footprint.'
      );
      assert.include(verdict(fuzzy), 'High-confidence fuzzy match (99.4%)');
      const withWarning = { ...fuzzy, warnings: ['Check hunk 1'] };
      assert.include(verdict(withWarning), 'fuzzy match (99.4%)');
      assert.include(verdict(withWarning), 'warnings');
      assert.include(
        verdict(patch('indent_normalized', 0.97)),
        'indent-normalized match (97%)'
      );
      assert.include(verdict(patch('rewrite', 1)), 'Clean whole-file rewrite');
      assert.include(verdict(patch('fuzzy', 0.86)), 'Low match confidence');
      for (const a of [
        fuzzy,
        patch('fuzzy', 1),
        patch('indent_normalized', 1),
        patch('unified_diff', 1),
        patch('new_file', 1),
        patch('exact', 0.994),
        {
          ...exact,
          operations: [...exact.operations, ...fuzzy.operations],
          fileCount: 2,
        },
        { ...exact, operations: patch('exact', 0.999).operations },
        { ...exact, warnings: ['Inspect hunk'] },
        { ...exact, operations: [] },
        analysis('no telemetry'),
      ])
        assert.notInclude(verdict(a), '100% exact hunks');
    });
  }
});

describe('Observatory', () => {
  it.effect('updates the live single-cast response line count', () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(Observatory, {});
      const active = startTurn('single');
      const { key } = liveTurn(active.runs[0]);
      const drawer = Locator.className('rw-answer-panel');
      scene
        .given(active)
        .expectMount(FocusCurrent({}))
        .expect(drawer)
        .toHaveText(/0 chars · 0 lines/);
      const chunk = (rawMarkdown: string, elapsed: number) =>
        M.AcpChunk({
          id: active.runs[0].id,
          frame: {
            rawMarkdown,
            elapsed,
            thought: 'plan',
            streamStatus: 'Live',
          },
        });
      scene
        .subscription(key, chunk('one', 1))
        .expect(drawer)
        .toHaveText(/1s · 3 chars · 1 line · 4 thought chars/);
      scene
        .subscription(key, chunk('one\ntwo\nthree', 2))
        .expect(drawer)
        .toHaveText(/2s · 13 chars · 3 lines · 4 thought chars/);
    })
  );

  it.effect('keeps duel thoughts separate from response counts', () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(Observatory, {});
      const active = startTurn('duel');
      const run = active.runs[0];
      const { key } = liveTurn(run);
      const header = (text: string) =>
        Locator.inside(
          Locator.className('rw-progress-row'),
          Locator.text(text, { exact: true })
        );
      const chunk = (rawMarkdown: string, elapsed: number) =>
        M.AcpChunk({
          id: run.id,
          frame: {
            rawMarkdown,
            elapsed,
            thought: 'plan\nnext',
            streamStatus: 'Live',
          },
        });
      scene
        .given(active)
        .expect(header('Connecting… · 0s · 0 chars · 0 lines'))
        .toHaveCount(2);
      scene
        .subscription(key, chunk('', 1))
        .expect(
          header(
            'Agent notes · 1s · 0 chars · 0 lines · Agent notes · 9 chars · 2 lines'
          )
        )
        .toHaveCount(1);
      scene
        .subscription(key, chunk('one', 2))
        .expect(
          header(
            'Streaming · 2s · 3 chars · 1 line · Agent notes · 9 chars · 2 lines'
          )
        )
        .toHaveCount(1);
    })
  );

  it.effect(
    'clips streaming previews to seven whole lines inside the padding',
    () =>
      Effect.gen(function* () {
        const scene = yield* HtmlScene.make(Observatory, {});
        scene.given(startTurn('duel'));
        scene
          .expect(
            Locator.inside(
              Locator.className('rw-tail-frame'),
              Locator.inside(Locator.className('rw-tail'), Locator.tag('pre'))
            )
          )
          .toHaveCount(2);
      })
  );
  it.effect(
    'renders the staggered Tarot articles with inline score explanations',
    () =>
      Effect.gen(function* () {
        const scene = yield* HtmlScene.make(Observatory, {});
        const nodes = ['a.ts', 'b.ts', 'c.ts'].map(name => ({
          id: name,
          name,
          path: '/repo/' + name,
          relativePath: name,
          group: 'src',
          language: 'typescript',
          tokens: 10,
          fanIn: 0,
          fanOut: 0,
          x: 0,
          y: 0,
          archetype: 'hermit',
        }));
        scene.given({
          ...initialModel(),
          rootPath: '/repo',
          view: 'tarot',
          constellation: {
            nodes,
            edges: [],
            totalFiles: 3,
            totalEdges: 0,
            totalTokens: 30,
            mostHauntedFanIn: 0,
            biggestWhaleTokens: 10,
            hermitCount: 3,
          },
        });
        const cards = Locator.and(
          Locator.tag('article'),
          Locator.className('rw-arcana')
        );
        scene.expect(cards).toHaveCount(3);
        scene
          .expect(Locator.inside(cards, Locator.className('rw-score-basis')))
          .toHaveCount(2);
        scene.click('Shuffle Spread').expect(cards).toHaveCount(3);
      })
  );
  it.effect(
    'opens the real palette from a focused field and dismisses with Escape',
    () =>
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(App, {});
        const palette = HtmlLocator.role('combobox', {
          name: 'Search actions, models, spells and files…',
        });
        yield* play.click(
          HtmlLocator.role('button', { name: 'Try sample comparison' })
        );
        yield* Effect.promise(() => new Promise(r => setTimeout(r, 25)));
        yield* play.click(HtmlLocator.role('button', { name: 'Task' }));
        yield* play.focus(HtmlLocator.label('Task instructions'));
        yield* play.press('k', { meta: true });
        yield* play.expect(palette).toExist();
        yield* play.press('Escape');
        yield* play.expect(palette).toBeAbsent();
      }).pipe(Effect.provide(TestHost.layer()))
  );
  it.effect('navigates between views and opens and closes the palette', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(Observatory, {});
      s.given(startTurn('duel'))
        .send(M.SetView({ view: 'arena' }))
        .send(M.TogglePalette());
      assert.strictEqual(s.model.modal, 'palette');
      s.send(M.MovePalette({ delta: 1 }));
      assert.strictEqual(s.model.paletteIndex, 1);
      s.send(M.CloseModal());
      assert.isNull(s.model.modal);
      assert.strictEqual(s.model.view, 'arena');
    })
  );
  it('never auto-probes package launchers or defaults to an MLX model', () => {
    for (const command of ['npx', '/bin/bunx', 'C:\\node\\npx.CMD', 'bunx.exe'])
      assert.isFalse(isNativeFastAgent({ ...native, command }));
    assert.isTrue(isNativeFastAgent(native));
    assert.strictEqual(pickDefaultModelId(probe), 'hosted/other');
    assert.deepEqual(
      bindDuel(initialModel().contestants, native.id, probe).map(
        x => x.acpModelId
      ),
      ['hosted/pickle', 'hosted/flash']
    );
  });
  it('keeps filenames safe and distinguishes equal-size changes without hashes', () => {
    const rows = initialModel().contestants.map((c, i) => ({
      ...c,
      analysis: analysis(i ? 'one' : 'two', i ? [] : ['miss']),
    }));
    const votes = computeFileConsensus(rows);
    assert.deepEqual(
      votes.map(x => x.distinctVariants),
      [2, 2]
    );
    assert.deepEqual(autoPick(rows), [
      ['constructor', 'B'],
      ['__proto__', 'B'],
    ]);
    assert.isTrue(
      computeFileConsensus(
        rows.map(c => ({ ...c, analysis: analysis('same') }))
      ).every(x => x.isUnanimous)
    );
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
  it('updates only the matching live model and drops late deltas after cancellation', () => {
    const active = startTurn('duel');
    assert.strictEqual(active.runs.length, 2);
    const id = active.runs[1].id;
    const chunk = M.AcpChunk({
      id,
      frame: {
        elapsed: 2,
        rawMarkdown: 'abc',
        thought: 'progress',
        streamStatus: 'Live',
      },
    });
    const streaming = transition(active, chunk).model;
    assert.strictEqual(streaming.submittedComparison!.slots[0].rawMarkdown, '');
    assert.strictEqual(
      streaming.submittedComparison!.slots[1].rawMarkdown,
      'abc'
    );
    const stopped = transition(streaming, M.CancelAcpRun({ id })).model;
    assert.strictEqual(
      transition(stopped, chunk).model.submittedComparison!.slots[1]
        .streamStatus,
      'Canceled'
    );
  });
});

describe('Closed-loop harness', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const harnessResult = (
    overrides: Partial<HarnessRunResult> = {}
  ): HarnessRunResult => ({
    success: true,
    verified: true,
    applyOk: true,
    firstTryApplyOk: false,
    turns: 2,
    promptTokens: 4200,
    totalTokens: 5100,
    naiveFullTokens: 9800,
    skeletonTokensSaved: 3400,
    packMs: 12,
    verifyMs: 840,
    wallMs: 6100,
    verifyCmd: 'pnpm test',
    verifyOutput: 'ok',
    finalMarkdown: '## src/a.ts\n```ts\nfixed\n```',
    operations: [
      {
        type: 'modify',
        filePath: 'src/a.ts',
        content: 'fixed',
        isNewFile: false,
      },
    ],
    error: null,
    ...overrides,
  });

  function armed(): AppModel {
    const base = initialModel();
    return {
      ...base,
      rootPath: '/repo',
      instructions: 'fix the flaky cache',
      taskMode: 'single',
      lastEditTaskMode: 'single',
      composerMode: 'edit',
      verifyCmd: 'pnpm test',
      agents: [native],
      probes: [[native.id, probe]],
      selectedAgentId: native.id,
      selectedModelId: pickDefaultModelId(probe),
    };
  }
  function startHarness() {
    const started = transition(armed(), M.RunAcpSingle());
    assert.strictEqual(started.model.preparing, 'harness');
    assert.deepEqual(
      started.jobs.map(job => job.name),
      ['RunHarness']
    );
    return transition(
      started.model,
      M.Prepared({ action: 'harness', prompt: 'fix the flaky cache', time: 7 })
    ).model;
  }

  it('detects the verify command on project load without clobbering typed input', async () => {
    const opened = transition(
      { ...initialModel(), workspaceVersion: 4 },
      M.LoadedWorkspace({
        version: 0,
        rootPath: '/repo',
        tree: { name: 'repo', path: '/repo', isDirectory: true, children: [] },
        project: {
          instructions: '',
          composerMode: 'edit',
          selectedFilePaths: [],
          skeletonFilePaths: [],
          enabledMetaPromptIds: [],
          promptHistory: [],
        },
      })
    );
    assert.include(
      opened.jobs.map(job => job.name),
      'DetectVerify'
    );
    vi.stubGlobal('window', { crypto: globalThis.crypto });
    mockIPC((command, args) => {
      assert.strictEqual(command, 'detect_verify_command');
      assert.deepEqual(args, { rootPath: '/repo' });
      return 'pnpm test';
    });
    const command = await api.detectVerifyCommand('/repo');
    const detected = transition(
      opened.model,
      M.VerifyDetected({ rootPath: '/repo', version: 4, command })
    ).model;
    assert.strictEqual(detected.verifyCmd, 'pnpm test');
    assert.isTrue(detected.autoVerify);
    const typed = transition(
      transition(opened.model, M.SetVerifyCmd({ value: 'cargo test' })).model,
      M.VerifyDetected({ rootPath: '/repo', version: 4, command })
    ).model;
    assert.strictEqual(typed.verifyCmd, 'cargo test');
    const stale = transition(
      opened.model,
      M.VerifyDetected({ rootPath: '/repo', version: 3, command })
    ).model;
    assert.strictEqual(stale.verifyCmd, '');
  });

  it('keeps Q&A and auto-verify off on the single-shot ACP prompt', () => {
    for (const m of [
      { ...armed(), composerMode: 'qa' as const },
      { ...armed(), autoVerify: false },
      { ...armed(), verifyCmd: '   ' },
    ]) {
      const { model, jobs } = transition(m, M.RunAcpSingle());
      assert.strictEqual(model.preparing, 'single');
      assert.deepEqual(
        jobs.map(job => job.name),
        ['RunAcpSingle']
      );
    }
  });

  it('streams pack, patch, verify, repair and done into a verified review', async () => {
    const active = startHarness();
    const run = active.runs[0];
    assert.deepEqual(run.harness, {
      verifyCmd: 'pnpm test',
      maxTurns: 2,
      settings: {
        respectGitignore: active.respectGitignore,
        customIgnorePatterns: active.customIgnorePatterns,
      },
    });
    vi.stubGlobal('window', { crypto: globalThis.crypto });
    let request: Record<string, unknown> = {};
    mockIPC((command, args) => {
      if (
        command !== 'run_harness_loop' ||
        !args ||
        !('onEvent' in args) ||
        !(args.onEvent instanceof Channel)
      )
        throw new Error('Expected a native harness channel');
      request = (args as { req: Record<string, unknown> }).req;
      const channel = args.onEvent as Channel<HarnessStreamEvent>;
      const events: HarnessStreamEvent[] = [
        { type: 'packing' },
        {
          type: 'packed',
          data: {
            files: [
              { path: 'src/a.ts', mode: 'full', tokens: 900, score: 1 },
              { path: 'src/b.ts', mode: 'skeleton', tokens: 120, score: 0.4 },
            ],
            promptTokens: 4200,
            skeletonTokensSaved: 3400,
            packMs: 12,
          },
        },
        { type: 'prompting', data: { turn: 1, maxTurns: 2 } },
        { type: 'chunk', data: 'first try' },
        { type: 'applying', data: { turn: 1 } },
        { type: 'verifying', data: { turn: 1, command: 'pnpm test' } },
        {
          type: 'repairing',
          data: { turn: 1, stage: 'verify', diagnostic: 'expected 2, got 3' },
        },
        { type: 'prompting', data: { turn: 2, maxTurns: 2 } },
        { type: 'chunk', data: 'fixed' },
        { type: 'applying', data: { turn: 2 } },
        { type: 'verifying', data: { turn: 2, command: 'pnpm test' } },
        { type: 'done', data: { verified: true, turns: 2 } },
      ];
      for (const event of events) channel.onmessage(event);
      return harnessResult();
    });
    const events = [
      ...(await Effect.runPromise(Stream.runCollect(liveTurn(run).stream))),
    ];
    assert.include(request, {
      runId: run.id,
      prompt: 'fix the flaky cache',
      packMode: 'autoCast',
      maxTurns: 2,
      verifyCmd: 'pnpm test',
      autoVerify: true,
      keepChanges: false,
      keepFailed: false,
    });
    const stages = events.flatMap(e =>
      e._tag === 'HarnessProgressed' ? [e.progress.stage] : []
    );
    assert.deepEqual(stages, [
      'pack',
      'pack',
      'patch',
      'patch',
      'verify',
      'verify',
      'patch',
      'patch',
      'verify',
      'done',
    ]);
    let model = active;
    let jobs: string[] = [];
    for (const event of events) {
      const next = transition(model, event);
      model = next.model;
      jobs = next.jobs.map(job => job.name);
    }
    assert.deepEqual(jobs, ['StartReviewFromOps']);
    assert.isEmpty(model.runs);
    assert.isTrue(model.reviewBusy);
    assert.include(model.harness, {
      stage: 'done',
      verified: true,
      files: 2,
      skeletonFiles: 1,
      repairStage: 'verify',
      diagnostic: 'expected 2, got 3',
    });
    assert.deepEqual(model.pendingVerification, {
      verified: true,
      verifyCmd: 'pnpm test',
      verifyMs: 840,
      turns: 2,
      promptTokens: 4200,
      skeletonTokensSaved: 3400,
      compactOutput: '',
    });
    const reviewed = transition(
      model,
      M.ReviewReady({
        review: {
          origin: 'task' as const,
          comparisonGeneration: null,
          errorChangeId: null,
          backupId: 'b',
          changes: [
            {
              id: 'c1',
              status: 'pending',
              sourceModel: 'Local',
              operation: harnessResult().operations[0],
            },
          ],
          activeId: 'c1',
          combo: 0,
          sideBySide: true,
          originals: [['c1', 'old']],
          error: null,
        },
      })
    ).model;
    assert.isNull(reviewed.pendingVerification);
    assert.strictEqual(reviewed.review?.harnessVerification?.verified, true);
    const finished = transition(
      transition(transition(reviewed, M.FinishReview()).model, M.Confirm())
        .model,
      M.ReviewFinished()
    ).model;
    assert.isNull(finished.review);
    assert.isNull(finished.pendingVerification);
  });

  it('cancels the native loop when the subscription scope closes', async () => {
    const active = startHarness();
    const run = active.runs[0];
    vi.stubGlobal('window', { crypto: globalThis.crypto });
    const calls: [string, unknown][] = [];
    mockIPC((command, args) => {
      calls.push([command, args]);
      if (command === 'cancel_acp_run') return true;
      const channel = (args as { onEvent: Channel<HarnessStreamEvent> })
        .onEvent;
      channel.onmessage({ type: 'packing' });
      return new Promise(() => {});
    });
    const fiber = Effect.runFork(Stream.runCollect(liveTurn(run).stream));
    await new Promise(resolve => setTimeout(resolve, 20));
    await Effect.runPromise(Fiber.interrupt(fiber));
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(
      calls.map(([command]) => command),
      ['run_harness_loop', 'cancel_acp_run']
    );
    assert.deepEqual(calls[1][1], { runId: run.id });
    const canceled = transition(
      transition(
        active,
        M.HarnessProgressed({
          id: run.id,
          progress: {
            ...active.harness!,
            stage: 'verify',
            command: 'pnpm test',
          },
        })
      ).model,
      M.CancelAcpRun({ id: run.id })
    );
    assert.isEmpty(canceled.model.runs);
    assert.strictEqual(canceled.model.harness?.stage, 'canceled');
    assert.strictEqual(canceled.model.single.streamStatus, 'Canceled');
    assert.deepEqual(
      canceled.jobs.map(job => job.name),
      ['CancelAcpRun']
    );
  });

  it('reviews an unverified candidate with its compact verify output', () => {
    const active = startHarness();
    const run = active.runs[0];
    const done = transition(
      active,
      M.HarnessDone({
        id: run.id,
        error: null,
        frame: {
          rawMarkdown: 'x',
          thought: '',
          elapsed: 9,
          streamStatus: 'Complete',
        },
        result: harnessResult({
          verified: false,
          verifyOutput: '\x1b[31mFAIL\x1b[0m cache.test.ts\nexpected 2, got 3',
        }),
      })
    );
    assert.strictEqual(done.toasts[0].type, 'warning');
    assert.deepEqual(
      done.jobs.map(job => job.name),
      ['StartReviewFromOps']
    );
    assert.strictEqual(
      done.model.pendingVerification?.compactOutput,
      'FAIL cache.test.ts\nexpected 2, got 3'
    );
    const empty = transition(
      active,
      M.HarnessDone({
        id: run.id,
        error: 'Patch could not be applied',
        frame: { rawMarkdown: '', thought: '', elapsed: 9, streamStatus: 'x' },
        result: harnessResult({
          success: false,
          verified: false,
          operations: [],
          error: 'Patch could not be applied',
        }),
      })
    );
    assert.isEmpty(empty.jobs);
    assert.isFalse(empty.model.reviewBusy);
    assert.strictEqual(empty.model.harness?.stage, 'failed');
    assert.strictEqual(empty.toasts[0].type, 'error');
  });

  it.effect('renders the Run & Verify CTA and the live stage rail', () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(Observatory, {});
      scene
        .given(armed())
        .expectMount(FocusCurrent({}))
        .expect(Locator.text('Run & Verify'))
        .toHaveCount(1);
      scene.expect(Locator.attr('data-harness-note', 'true')).toHaveCount(1);
      scene
        .expect(Locator.text('Context will be selected automatically'))
        .toHaveCount(1);
      scene.expect(Locator.className('rw-cauldron')).toHaveCount(0);
      scene
        .expect(
          Locator.and(
            Locator.className('rw-verify-switch'),
            Locator.attr('role', 'switch'),
            Locator.attr('aria-checked', 'true')
          )
        )
        .toHaveCount(1);
      scene.expect(Locator.className('rw-turns-label')).toHaveText('Turns');
      scene
        .given({ ...armed(), composerMode: 'qa', taskMode: 'ask' })
        .expectMount(FocusCurrent({}))
        .expect(Locator.text('Ask agent'))
        .toHaveCount(1);
      const active = startHarness();
      const run = active.runs[0];
      const { key } = liveTurn(run);
      const step = (state: string) =>
        Locator.and(
          Locator.className('rw-rail-step'),
          Locator.attr('data-state', state)
        );
      scene
        .given(active)
        .expectMount(FocusCurrent({}))
        .expect(step('active'))
        .toHaveCount(1);
      scene
        .subscription(
          key,
          M.HarnessProgressed({
            id: run.id,
            progress: {
              ...active.harness!,
              stage: 'patch',
              turn: 2,
              files: 5,
              skeletonFiles: 2,
              promptTokens: 4200,
              skeletonTokensSaved: 3400,
              repairStage: 'verify',
              diagnostic: 'expected 2, got 3',
            },
          })
        )
        .expect(step('done'))
        .toHaveCount(1);
      scene.expect(Locator.className('rw-rail-repair')).toHaveCount(1);
      scene
        .expect(Locator.className('rw-harness-metrics'))
        .toHaveText(/5 files \(2 skel\) · 4\.2k tok · −3\.4k skel · Turn 2\/2/);
      scene
        .expect(Locator.className('rw-harness-diagnostic'))
        .toHaveText(/expected 2, got 3/);
      // Closing the drawer reveals the inline live stage pill + Cancel control.
      scene
        .given({
          ...active,
          modal: null,
          harness: { ...active.harness!, stage: 'verify', turn: 2 },
        })
        .expectMount(FocusCurrent({}))
        .expect(Locator.className('rw-live-pill'))
        .toHaveText(/Verify · Turn 2\/2.*Cancel/);
    })
  );

  it.effect(
    'shows the verified badge and the failed verify diagnostic in review',
    () =>
      Effect.gen(function* () {
        const scene = yield* HtmlScene.make(Observatory, {});
        const verification = {
          verified: true,
          verifyCmd: 'pnpm test',
          verifyMs: 840,
          turns: 1,
          promptTokens: 4200,
          skeletonTokensSaved: 3400,
          compactOutput: '',
        };
        const reviewing = (harnessVerification: typeof verification) => ({
          ...armed(),
          view: 'review' as const,
          review: {
            origin: 'task' as const,
            comparisonGeneration: null,
            errorChangeId: null,
            backupId: 'b',
            changes: [
              {
                id: 'c1',
                status: 'pending' as const,
                sourceModel: 'Local',
                operation: harnessResult().operations[0],
              },
            ],
            activeId: 'c1',
            combo: 0,
            sideBySide: true,
            originals: [['c1', 'old'] as [string, string]],
            error: null,
            harnessVerification,
          },
        });
        const badge = (state: string) =>
          Locator.and(
            Locator.className('rw-verified'),
            Locator.attr('data-state', state)
          );
        const editor = AttachMonacoDiff({
          purpose: 'review',
          documentKey: JSON.stringify(['b', 'c1']),
          originalAriaLabel: 'Snapshot · src/a.ts',
          modifiedAriaLabel: 'Selected · Local · src/a.ts',
          original: 'old',
          modified: 'fixed',
          language: 'typescript',
          renderSideBySide: true,
          dark: armed().dark,
        });
        scene
          .given(reviewing(verification))
          .expectMount(editor)
          .expectMount(FocusCurrent({}))
          .expect(badge('verified'))
          .toHaveText(/^Candidate passed pnpm test$/);
        // Each review mounts Monaco, so the failed case gets its own scene.
        const failed = yield* HtmlScene.make(Observatory, {});
        failed
          .given(
            reviewing({
              ...verification,
              verified: false,
              turns: 2,
              compactOutput: 'expected 2, got 3',
            })
          )
          .expectMount(editor)
          .expectMount(FocusCurrent({}))
          .expect(Locator.and(badge('failed'), Locator.attr('open', '')))
          .toHaveText(/Verify failed · 2 turns[\s\S]*expected 2, got 3/);
        failed.expect(badge('verified')).toHaveCount(0);
      })
  );
});

describe('UX Craft, State Reliability & Demo Mode', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('defaults arcaneQuipsEnabled to false and blocks SetVerifyCmd while busy', () => {
    const base = initialModel();
    assert.isFalse(base.arcaneQuipsEnabled);
    const active = startTurn('single');
    const blocked = transition(
      active,
      M.SetVerifyCmd({ value: 'cargo test' })
    ).model;
    assert.strictEqual(blocked.verifyCmd, active.verifyCmd);
    const allowed = transition(
      base,
      M.SetVerifyCmd({ value: 'cargo test' })
    ).model;
    assert.strictEqual(allowed.verifyCmd, 'cargo test');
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
        version: opening.graphVersion,
      })
    ).model;
    assert.isFalse(failed.loading);
    assert.strictEqual(failed.rootPath, '/repo-a');
    assert.strictEqual(failed.workspaceVersion, 7);
    assert.deepEqual(failed.probing, ['native']);
  });

  it('guards ReadEvo against stale responses and propagates isBinaryFile IPC errors', async () => {
    const base: AppModel = {
      ...initialModel(),
      rootPath: '/repo',
      evo: {
        enabled: true,
        profile: 'eng',
        counts: { note: 2 },
        records: [
          {
            id: '1',
            kind: 'note',
            title: 'First',
            status: 'active',
            relativePath: 'evo/1.md',
          },
          {
            id: '2',
            kind: 'note',
            title: 'Second',
            status: 'active',
            relativePath: 'evo/2.md',
          },
        ],
      },
    };
    const first = transition(base, M.ReadEvo({ path: 'evo/1.md' })).model;
    const second = transition(first, M.ReadEvo({ path: 'evo/2.md' })).model;
    assert.isTrue(second.evoLoading);
    const stale = transition(
      second,
      M.ReadEvoResult({
        path: 'evo/2.md',
        version: first.evoVersion!,
        text: 'stale',
      })
    ).model;
    assert.strictEqual(stale.evoText, '');
    const fresh = transition(
      stale,
      M.ReadEvoResult({
        path: 'evo/2.md',
        version: second.evoVersion!,
        text: '# Fresh',
      })
    ).model;
    assert.strictEqual(fresh.evoText, '# Fresh');
    assert.isFalse(fresh.evoLoading);

    vi.stubGlobal('window', { crypto: globalThis.crypto });
    mockIPC(() => {
      throw new Error('EACCES: permission denied');
    });
    await expect(api.isBinaryFile('/repo/secret.txt')).rejects.toThrow(
      /Failed to check if file is binary/
    );
  });

  it.effect('dispatches all toasts emitted during a single transition', () =>
    Effect.gen(function* () {
      const base: AppModel = {
        ...initialModel(),
        rootPath: '/repo',
        files: ['/repo/a.ts'],
      };
      // CastTarot emits a notice and triggers ReadFile/AddContext; verify Observatory sends every toast cleanly.
      const res = transition(
        base,
        M.CastTarot({ path: '/repo/a.ts', instructions: 'Audit', mode: 'qa' })
      );
      assert.strictEqual(res.toasts.length, 1);
      const play = yield* HtmlPlay.make(App, {});
      yield* play.expect(HtmlLocator.role('main')).toExist();
    }).pipe(Effect.provide(TestHost.layer()))
  );

  it.effect(
    'guards Escape from closing FileViewer when focus is inside an input or Monaco editor',
    () =>
      Effect.gen(function* () {
        yield* Effect.promise(() => import('#lib/demo_workspace'));
        const play = yield* HtmlPlay.make(App, {});
        // Open FileViewer by clicking a file after loading demo workspace.
        const demoBtn = HtmlLocator.role('button', {
          name: 'Try sample comparison',
        });
        yield* play.click(demoBtn);
        yield* Effect.promise(() => new Promise(r => setTimeout(r, 15)));
        yield* play.click(HtmlLocator.role('button', { name: 'Task' }));
        const pkgBtn = HtmlLocator.role('button', { name: 'package.json' });
        yield* play.expect(pkgBtn).toExist();
        yield* play.click(pkgBtn);
        const closeBtn = HtmlLocator.role('button', { name: 'Back to task' });
        yield* play.expect(closeBtn).toExist();
        // Focusing the Explorer filter input and pressing Escape must NOT close FileViewer.
        yield* play.focus(HtmlLocator.label('Filter files…'));
        yield* play.press('Escape');
        yield* play.expectIgnored();
        yield* play.expect(closeBtn).toExist();
        // Focusing a regular button and pressing Escape DOES close FileViewer.
        yield* play.focus(closeBtn);
        yield* play.press('Escape');
        yield* play.expect(closeBtn).toBeAbsent();
      }).pipe(Effect.provide(TestHost.layer()))
  );

  it.effect(
    'renders DiffReview error status in destructive color, hides Combo ×0, and steps changes',
    () =>
      Effect.gen(function* () {
        const scene = yield* HtmlScene.make(Observatory, {});
        const base = initialModel();
        const op = (filePath: string, content: string) => ({
          type: 'modify' as const,
          filePath,
          content,
          isNewFile: false,
          matchInfo: {
            strategy: 'exact' as const,
            confidence: 1,
            hunksApplied: 1,
            addedLines: 1,
            removedLines: 1,
            warnings: [],
            entropy: {
              meanBits: 3.1,
              baselineBits: 3.0,
              zScore: 0.12,
              curseLevel: 'calm' as const,
              suspiciousLines: [],
            },
          },
        });
        const reviewModel: AppModel = {
          ...base,
          rootPath: '/repo',
          view: 'review',
          review: {
            origin: 'task' as const,
            comparisonGeneration: null,
            errorChangeId: 'c1',
            backupId: 'demo-backup',
            activeId: 'c1',
            combo: 0,
            sideBySide: true,
            originals: [
              ['c1', 'old1'],
              ['c2', 'old2'],
            ],
            error: 'Write failed for a.ts',
            changes: [
              { id: 'c1', status: 'error', operation: op('a.ts', 'new1') },
              { id: 'c2', status: 'pending', operation: op('b.ts', 'new2') },
            ],
          },
        };
        const editor = AttachMonacoDiff({
          purpose: 'review',
          documentKey: JSON.stringify(['demo-backup', 'c1']),
          originalAriaLabel: 'Snapshot · a.ts',
          modifiedAriaLabel: 'Selected · a.ts',
          original: 'old1',
          modified: 'new1',
          language: 'typescript',
          renderSideBySide: true,
          dark: base.dark,
        });
        scene
          .given(reviewModel)
          .expectMount(editor)
          .expectMount(FocusCurrent({}))
          .expect(Locator.text('Combo ×0'))
          .toHaveCount(0);
        scene
          .expect(
            Locator.and(
              Locator.className('text-destructive'),
              Locator.text('Error', { exact: true })
            )
          )
          .toHaveCount(1);
        scene
          .click('Details')
          .expect(Locator.text('Line surprisal · z 0.12'))
          .toHaveCount(1);

        scene.expect(Locator.text('Write failed for a.ts')).toHaveCount(1);
        const stepped = transition(
          reviewModel,
          M.StepReviewChange({ delta: 1 })
        ).model;
        assert.strictEqual(stepped.review?.activeId, 'c2');
        scene
          .given(stepped)
          .expectMount(
            AttachMonacoDiff({
              purpose: 'review',
              documentKey: JSON.stringify(['demo-backup', 'c2']),
              originalAriaLabel: 'Snapshot · b.ts',
              modifiedAriaLabel: 'Selected · b.ts',
              original: 'old2',
              modified: 'new2',
              language: 'typescript',
              renderSideBySide: true,
              dark: base.dark,
            })
          )
          .expectMount(FocusCurrent({}))
          .expect(Locator.text('Write failed for a.ts'))
          .toHaveCount(0);
        const toggled = transition(stepped, M.ToggleDiff()).model;
        assert.isFalse(toggled.review?.sideBySide);
      })
  );

  it('bootstraps interactive demo workspace with URL overrides for view, theme, and scheme', async () => {
    const { parseDemoUrlParams, createDemoWorkspacePatch, DEMO_ROOT } =
      await import('#lib/demo_workspace');
    const overrides = parseDemoUrlParams(
      '?demo=1&view=review&theme=ember&scheme=light'
    );
    assert.deepEqual(overrides, {
      demo: true,
      view: 'review',
      theme: 'ember',
      dark: false,
    });
    const patch = createDemoWorkspacePatch(overrides);
    const loaded = transition(
      initialModel(),
      M.DemoWorkspaceLoaded({ patch })
    ).model;
    assert.strictEqual(loaded.rootPath, DEMO_ROOT);
    assert.strictEqual(loaded.view, 'review');
    assert.strictEqual(loaded.theme, 'ember');
    assert.isFalse(loaded.dark);
    assert.isNotNull(loaded.constellation);
    assert.isNotNull(loaded.archaeology);
    assert.isUndefined(loaded.review?.harnessVerification);
    assert.deepEqual(
      loaded.review?.changes.map(c => c.status),
      ['pending', 'pending', 'pending']
    );
  });

  it.effect(
    'exposes ARIA semantics on partial folders, Constellation stars, and Tarot meters',
    () =>
      Effect.gen(function* () {
        const { createDemoWorkspacePatch } = yield* Effect.promise(
          () => import('#lib/demo_workspace')
        );
        const demoModel: AppModel = {
          ...initialModel(),
          ...createDemoWorkspacePatch(),
        };
        const ws = yield* HtmlScene.make(Observatory, {});
        ws.given({ ...demoModel, view: 'workspace' })
          .expectMount(FocusCurrent({}))
          .expect(Locator.attr('aria-checked', 'mixed'))
          .toHaveCount(1);

        const constellation = yield* HtmlScene.make(Observatory, {});
        constellation
          .given({ ...demoModel, view: 'constellation' })
          .expect(
            Locator.and(
              Locator.attr('role', 'group'),
              Locator.attr('aria-label', 'Repository Constellation')
            )
          )
          .toHaveCount(1);
        constellation
          .expect(
            Locator.and(
              Locator.className('rw-star'),
              Locator.attr('role', 'button'),
              Locator.attr('tabindex', '0')
            )
          )
          .toHaveCount(demoModel.constellation!.nodes.length);

        const tarot = yield* HtmlScene.make(Observatory, {});
        tarot
          .given({ ...demoModel, view: 'tarot' })
          .expect(Locator.attr('role', 'meter'))
          .toHaveCount(3);
      })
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

  it.effect(
    'mounts the two submitted sources with a stable comparison identity',
    () =>
      Effect.gen(function* () {
        const { createDemoWorkspacePatch } = yield* Effect.promise(
          () => import('#lib/demo_workspace')
        );
        const model = transition(
          initialModel(),
          M.DemoWorkspaceLoaded({ patch: createDemoWorkspacePatch() })
        ).model;
        const comparison = model.submittedComparison!;
        const [original, modified] = comparison.slots.map(slot => {
          const op = slot.analysis!.operations[0];
          if (op.type !== 'modify') throw Error('Expected sample modification');
          return op.content;
        });
        const scene = yield* HtmlScene.make(Observatory, {});
        scene.given(model).expectMount(
          AttachMonacoDiff({
            purpose: 'compare',
            documentKey: JSON.stringify([
              comparison.generation,
              'src/deliver.js',
              'A',
              'B',
            ]),
            originalAriaLabel: 'A · Proposal A · src/deliver.js',
            modifiedAriaLabel: 'B · Proposal B · src/deliver.js',
            original,
            modified,
            language: 'javascript',
            dark: false,
            renderSideBySide: true,
          })
        );
      })
  );

  it('deep-links demo compare view, keeps risk-first order, and allows Arena-to-Review staging', async () => {
    const { parseDemoUrlParams, createDemoWorkspacePatch } = await import(
      '#lib/demo_workspace'
    );
    const { computeChangeRiskScore } = await import('#lib/prompt_optimizer');
    const overrides = parseDemoUrlParams(
      '?demo=1&view=arena&compare=src-tauri/src/harness.rs&lens=ghosts'
    );
    const loaded = transition(
      initialModel(),
      M.DemoWorkspaceLoaded({ patch: createDemoWorkspacePatch(overrides) })
    ).model;
    assert.strictEqual(loaded.arenaComparePath, 'src/deliver.js');
    assert.deepEqual(loaded.arenaCompareModels, ['A', 'B']);
    assert.strictEqual(loaded.lens, 'ghosts');
    assert.isNull(loaded.review);
    assert.isEmpty(loaded.submittedComparison!.selectedWinners);
    let model = loaded;
    for (const [path, id] of [
      ['test/deliver.test.js', 'B'],
      ['src/deliver.js', 'A'],
    ]) {
      model = transition(
        model,
        M.PickWinner({
          path,
          id,
          generation: model.submittedComparison!.generation,
          revision: 0,
        })
      ).model;
    }
    model = transition(model, M.IncludeIdentical()).model;
    const staged = transition(model, M.StartReviewFromOps());
    assert.isTrue(staged.model.reviewBusy);
    assert.strictEqual(staged.jobs.length, 1);
    assert.isEmpty(staged.toasts);
    const job = staged.jobs[0];
    if (job._tag !== 'Effect') throw Error('Expected the staging command');
    const result = await Effect.runPromise(job.effect);
    if (!Schema.is(M)(result) || result._tag !== 'ReviewReady')
      throw Error('Expected a review');
    const ready = transition(staged.model, result).model;
    const changes = ready.review!.changes;
    assert.deepEqual(
      changes.map(c => c.sourceModel),
      ['A · Proposal A', 'A · Proposal A', 'B · Proposal B']
    );
    assert.deepEqual(
      changes.map(c => computeChangeRiskScore(c)),
      [20, 20, 20]
    );
    assert.isEmpty(transition(ready, M.StartReviewFromOps()).jobs);
  });
});
