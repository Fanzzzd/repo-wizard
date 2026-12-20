import { ResizePane } from './components/Splitter';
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
import { App, Observatory, reviewShortcut } from './App';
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
import { paletteChoice, paletteItems } from './components/CommandPalette';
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

describe('Match details', () => {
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
        analyzed.operations.forEach(op => {
          if ('matchInfo' in op && op.matchInfo)
            op.matchInfo.warnings.push('Inspect offset');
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
              rightRailOpen: false,
              arcaneQuipsEnabled,
              arenaComparePath: 'file.ts',
              submittedComparison: {
                slots,
                generation: 1,
                taskText: 'Inspect',
                selectedWinners: [],
              },
            })
            .expectMount(ResizePane({ part: 'threads' }))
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
          inspection.expect(Locator.text('Inspect offset')).toHaveCount(1);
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
      const card = Locator.className('rw-execution');
      scene
        .given(active)
        .expectMount(FocusCurrent({}))
        .expectMount(ResizePane({ part: 'selection' }))
        .expectMount(ResizePane({ part: 'explorer' }))
        .expectMount(ResizePane({ part: 'threads' }))
        .expect(card)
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
        .expect(card)
        .toHaveText(/1s · 3 chars · 1 line · 4 agent note chars/);
      scene
        .subscription(key, chunk('one\ntwo\nthree', 2))
        .expect(card)
        .toHaveText(/2s · 13 chars · 3 lines · 4 agent note chars/);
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
        .expectMount(FocusCurrent({}))
        .expectMount(ResizePane({ part: 'threads' }))
        .expectMount(ResizePane({ part: 'selection' }))
        .expectMount(ResizePane({ part: 'explorer' }))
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
        scene
          .given(startTurn('duel'))
          .expectMount(FocusCurrent({}))
          .expectMount(ResizePane({ part: 'threads' }))
          .expectMount(ResizePane({ part: 'selection' }))
          .expectMount(ResizePane({ part: 'explorer' }));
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
  it.effect('renders three repository signals with metric explanations', () =>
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
        Locator.className('rw-signal')
      );
      scene.expect(cards).toHaveCount(3);
      scene
        .expect(Locator.inside(cards, Locator.className('rw-signal-basis')))
        .toHaveCount(3);
      scene.click('Show other files').expect(cards).toHaveCount(3);
    })
  );
  it.effect(
    'opens the real palette from a focused field and dismisses with Escape',
    () =>
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(App, {});
        const palette = HtmlLocator.role('combobox', {
          name: 'Search commands, files and agents…',
        });
        yield* play.click(
          HtmlLocator.role('button', { name: 'Try sample comparison' })
        );
        yield* Effect.promise(() => new Promise(r => setTimeout(r, 25)));
        yield* play.click(HtmlLocator.role('button', { name: 'Workbench' }));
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
        .expectMount(ResizePane({ part: 'selection' }))
        .expectMount(ResizePane({ part: 'explorer' }))
        .expectMount(ResizePane({ part: 'threads' }))
        .expect(Locator.text('Run & Verify'))
        .toHaveCount(1);
      scene.expect(Locator.attr('data-harness-note', 'true')).toHaveCount(1);
      scene
        .expect(Locator.text('Context is picked automatically'))
        .toHaveCount(1);
      scene.expect(Locator.className('rw-context')).toHaveCount(0);
      scene
        .expect(Locator.className('rw-automatic'))
        .toHaveText(/stay selected for other tasks/);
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
        .expectMount(ResizePane({ part: 'selection' }))
        .expectMount(ResizePane({ part: 'explorer' }))
        .expectMount(ResizePane({ part: 'threads' }))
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
        .expectMount(ResizePane({ part: 'selection' }))
        .expectMount(ResizePane({ part: 'explorer' }))
        .expectMount(ResizePane({ part: 'threads' }))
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
        .toHaveText(
          /5 files \(2 outlines\) · 4\.2k prompt tokens · 3\.4k tokens saved by outlines · Turn 2\/2/
        );
      scene
        .expect(Locator.className('rw-harness-diagnostic'))
        .toHaveText(/expected 2, got 3/);
      // Execution cards keep the active stage and cancellation visible.
      scene
        .given({
          ...active,
          modal: null,
          harness: { ...active.harness!, stage: 'verify', turn: 2 },
        })
        .expectMount(FocusCurrent({}))
        .expectMount(ResizePane({ part: 'selection' }))
        .expectMount(ResizePane({ part: 'explorer' }))
        .expectMount(ResizePane({ part: 'threads' }))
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
          rightRailOpen: false,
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
          .expectMount(ResizePane({ part: 'threads' }))
          .expectMount(editor)
          .expectMount(FocusCurrent({}))
          .expect(badge('verified'))
          .toHaveText(/^Candidate passed pnpm test$/);
        scene
          .click('Details')
          .expect(Locator.className('rw-details-body'))
          .toHaveText(
            /840ms · 1 turn.*4200 prompt tokens · 3400 tokens saved by outlines/
          );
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
          .expectMount(ResizePane({ part: 'threads' }))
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
      assert.deepEqual(res.toasts, [
        { title: 'File added to your task', type: 'success' },
      ]);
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
        yield* play.click(HtmlLocator.role('button', { name: 'Workbench' }));
        const pkgBtn = HtmlLocator.role('button', { name: 'package.json' });
        yield* play.expect(pkgBtn).toExist();
        yield* play.click(pkgBtn);
        const closeBtn = HtmlLocator.role('button', { name: 'Close file' });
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
          rightRailOpen: false,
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
          .expectMount(ResizePane({ part: 'threads' }))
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
          .expectMount(ResizePane({ part: 'threads' }))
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
    'exposes partial folders, dependency map controls and defined signal meters',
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
          .expectMount(ResizePane({ part: 'selection' }))
          .expectMount(ResizePane({ part: 'explorer' }))
          .expectMount(ResizePane({ part: 'threads' }))
          .expect(Locator.attr('aria-checked', 'mixed'))
          .toHaveCount(1);

        const constellation = yield* HtmlScene.make(Observatory, {});
        constellation
          .given({ ...demoModel, view: 'constellation' })
          .expect(
            Locator.and(
              Locator.attr('role', 'group'),
              Locator.attr('aria-label', 'Dependency map')
            )
          )
          .toHaveCount(1);
        constellation
          .expect(
            Locator.and(
              Locator.className('rw-node'),
              Locator.attr('role', 'button'),
              Locator.attr('tabindex', '0')
            )
          )
          .toHaveCount(demoModel.constellation!.nodes.length);

        const tarot = yield* HtmlScene.make(Observatory, {});
        tarot
          .given({ ...demoModel, view: 'tarot' })
          .expect(Locator.attr('role', 'meter'))
          .toHaveCount(2);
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
        scene
          .given(model)
          .expectMount(ResizePane({ part: 'threads' }))
          .expectMount(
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

describe('Task, Compare and Review interactions', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  async function sample(view: AppModel['view'] = 'arena') {
    const { createDemoWorkspacePatch } = await import('#lib/demo_workspace');
    return transition(
      initialModel(),
      M.DemoWorkspaceLoaded({ patch: createDemoWorkspacePatch({ view }) })
    ).model;
  }
  async function complete(m: AppModel, message: typeof M.Type) {
    const next = transition(m, message);
    const job = next.jobs[0];
    if (job?._tag !== 'Effect')
      throw Error('Expected an effect for ' + message._tag);
    const result = await Effect.runPromise(job.effect);
    if (!Schema.is(M)(result)) throw Error('Expected an application message');
    return transition(next.model, result);
  }

  it.effect(
    'opens a standalone browser launch screen and shows the failed repository with Retry',
    () =>
      Effect.gen(function* () {
        const scene = yield* HtmlScene.make(Observatory, {});
        scene
          .given(initialModel())
          .expect(Locator.text('Try sample comparison'))
          .toHaveCount(1)
          .expect(Locator.className('rw-composer'))
          .toHaveCount(0)
          .expect(Locator.className('rw-explorer'))
          .toHaveCount(0)
          .expect(Locator.text('Open repository'))
          .toHaveCount(0);
        scene
          .given({
            ...initialModel(),
            openingPath: '/tmp/example',
            loading: true,
          })
          .expect(Locator.text('Opening example…'))
          .toHaveCount(1);
        scene
          .given({ ...initialModel(), openError: 'Permission denied' })
          .expect(Locator.text('Permission denied'))
          .toHaveCount(1)
          .expect(Locator.text('Retry'))
          .toHaveCount(1);
      })
  );

  it.effect(
    'filters the thread queue, expands settled work and manages a background thread',
    () =>
      Effect.gen(function* () {
        yield* Effect.promise(() => import('#lib/demo_workspace'));
        const play = yield* HtmlPlay.make(App, {});
        const button = (name: string) => HtmlLocator.role('button', { name });
        yield* play.click(button('Try sample comparison'));
        yield* Effect.promise(() => new Promise(r => setTimeout(r, 30)));
        const done = 'Reject malformed event IDs',
          old = 'Drop stale retry headers',
          draft = 'Add jitter to 503 backoff';
        const clear = button('Clear thread filter');
        // Status and search sit behind one header icon. Picking a status
        // closes the menu and leaves a single chip that resets the list.
        const show = (status: string) =>
          Effect.gen(function* () {
            yield* play.click(button('Filter threads'));
            yield* play.click(button(status));
            yield* play.expect(button(status)).toBeAbsent();
          });
        yield* play.expect(button(old)).toBeAbsent();
        yield* play.expect(button('Working')).toBeAbsent();
        yield* play.expect(clear).toBeAbsent();
        yield* play.expect(button('New worktree thread')).toExist();
        yield* play.click(button('Settled (1)'));
        yield* play.expect(button(old)).toExist();
        yield* show('Working');
        yield* play.expect(button(draft)).toBeAbsent();
        yield* play.expect(clear).toExist();
        yield* show('Done');
        yield* play.expect(button(done)).toExist();
        yield* play.click(button('Settle ' + done));
        yield* play.expect(button(done)).toBeAbsent();
        yield* show('Settled');
        yield* play.expect(button(old)).toExist();
        yield* play.click(button('Unsettle ' + done));
        yield* play.click(clear);
        yield* play.expect(clear).toBeAbsent();
        yield* play.expect(button(done)).toExist();
        yield* play.click(button('Manage ' + draft));
        yield* play.click(button('Archive thread'));
        yield* play.expect(button(draft)).toBeAbsent();
        yield* show('Archived');
        yield* play.expect(button(draft)).toExist();
        yield* play.click(button('Manage ' + draft));
        yield* play.click(button('Unarchive thread'));
        yield* show('Active');
        yield* play.expect(clear).toBeAbsent();
        yield* play.expect(button(draft)).toExist();
        // Search narrows the same list and reports itself in the chip.
        yield* play.click(button('Filter threads'));
        yield* play.type(HtmlLocator.label('Search threads…'), 'jitter');
        yield* play.expect(button(draft)).toExist();
        yield* play.expect(button(done)).toBeAbsent();
        yield* play.expect(clear).toExist();
        yield* play.click(clear);
        yield* play.expect(button(done)).toExist();
      }).pipe(Effect.provide(TestHost.layer()))
  );

  it.effect(
    'switches workbench artifacts, opens a new thread and restores the compared thread from the rail',
    () =>
      Effect.gen(function* () {
        yield* Effect.promise(() => import('#lib/demo_workspace'));
        const play = yield* HtmlPlay.make(App, {});
        const button = (name: string) => HtmlLocator.role('button', { name });
        yield* play.click(button('Try sample comparison'));
        yield* Effect.promise(() => new Promise(r => setTimeout(r, 30)));
        yield* play.click(button('Workbench'));
        yield* play.click(button('Add jitter to 503 backoff'));
        yield* play.expect(button('Files (2)')).toExist();
        yield* play.expect(button('Open Patch Arena')).toBeAbsent();
        yield* play.click(button('New thread'));
        yield* play.expect(button('Files (0)')).toExist();
        yield* play.click(button('Retry webhook on 504'));
        yield* play.expect(button('Files (3)')).toExist();
        yield* play.click(button('Open Patch Arena'));
        yield* play.expect(HtmlLocator.label('Filter files…')).toBeAbsent();
        yield* play.click(button('Files (3)'));
        yield* play.expect(HtmlLocator.label('Filter files…')).toExist();
        yield* play.click(button('Threads'));
        yield* play.expect(button('Add jitter to 503 backoff')).toBeAbsent();
      }).pipe(Effect.provide(TestHost.layer()))
  );
  it.effect(
    'shows only direct modes until the Settings switch is enabled and hides all manual controls again on opt-out',
    () =>
      Effect.gen(function* () {
        yield* Effect.promise(() => import('#lib/demo_workspace'));
        const play = yield* HtmlPlay.make(App, {});
        const button = (name: string) => HtmlLocator.role('button', { name });
        const toggle = HtmlLocator.role('switch', {
          name: 'Enable legacy Copy & Paste workflow',
        });
        const tick = () =>
          Effect.promise(
            () => new Promise<void>(resolve => setTimeout(resolve, 25))
          );
        yield* play.click(button('Try sample comparison'));
        yield* tick();
        yield* play.click(button('Workbench'));
        for (const label of ['Agent', 'Compare', 'Open Patch Arena'])
          yield* play.expect(button(label)).toExist();
        for (const label of [
          'Legacy copy',
          'Generate & Copy Prompt',
          'Try example',
        ])
          yield* play.expect(button(label)).toBeAbsent();
        yield* play.expect(HtmlLocator.label('Markdown response')).toBeAbsent();
        yield* play.expect(HtmlLocator.label('Response A')).toBeAbsent();
        yield* play.expect(toggle).toBeAbsent();
        yield* play.click(button('Settings'));
        yield* play.click(toggle);
        yield* play.click(button('Save settings'));
        yield* play.expect(button('Legacy copy')).toExist();
        yield* play.click(button('Legacy copy'));
        yield* play.expect(button('Generate & Copy Prompt')).toExist();
        yield* play.expect(HtmlLocator.label('Markdown response')).toExist();
        yield* play.click(button('Try example'));
        yield* play.click(button('Review'));
        yield* tick();
        yield* play.expect(button('Simulate apply')).toExist();
        yield* play.click(button('Finish review…'));
        yield* play.click(button('End simulation'));
        yield* tick();
        yield* play.click(button('Settings'));
        yield* play.click(toggle);
        yield* play.click(button('Save settings'));
        yield* play.expect(button('Open Patch Arena')).toExist();
        yield* play.expect(button('Legacy copy')).toBeAbsent();
        yield* play.expect(HtmlLocator.label('Markdown response')).toBeAbsent();
      }).pipe(Effect.provide(TestHost.layer()))
  );
  it.effect(
    'hides all manual response editors on desktop unless settings allows them',
    () =>
      Effect.gen(function* () {
        const scene = yield* HtmlScene.make(Observatory, {});
        for (const legacyClipboardEnabled of [false, true]) {
          scene
            .given({
              ...initialModel(),
              rootPath: '/repo',
              legacyClipboardEnabled,
            })
            .expectMount(FocusCurrent({}))
            .expectMount(ResizePane({ part: 'selection' }))
            .expectMount(ResizePane({ part: 'explorer' }))
            .expectMount(ResizePane({ part: 'threads' }))
            .expect(Locator.className('rw-paste'))
            .toHaveCount(legacyClipboardEnabled ? 1 : 0)
            .expect(Locator.attr('aria-label', 'Response A'))
            .toHaveCount(legacyClipboardEnabled ? 1 : 0)
            .expect(Locator.text('Legacy copy'))
            .toHaveCount(legacyClipboardEnabled ? 1 : 0)
            .expect(Locator.text('Generate & Copy Prompt'))
            .toHaveCount(0);
        }
      })
  );

  it.effect(
    'chooses A, B and the shared retry file, then simulates apply and revert without native IPC',
    () =>
      Effect.gen(function* () {
        yield* Effect.promise(() => import('#lib/demo_workspace'));
        const ipc = vi.spyOn(api, 'hasTauriIpc');
        const write = vi.spyOn(api, 'writeFileContent');
        const backup = vi.spyOn(api, 'backupFiles');
        const play = yield* HtmlPlay.make(App, {});
        const button = (name: string) => HtmlLocator.role('button', { name });
        const tick = () =>
          Effect.promise(
            () => new Promise<void>(resolve => setTimeout(resolve, 20))
          );
        yield* play.click(button('Try sample comparison'));
        yield* tick();
        ipc.mockClear();
        yield* play.click(button('Use A'));
        yield* play.click(
          button('test/deliver.test.js · Different · Unchosen')
        );
        yield* play.click(button('Use B'));
        yield* play.click(button('src/retry.js · Identical · Unchosen'));
        yield* play.click(button('Use shared version'));
        yield* play.click(button('Review 3 files'));
        yield* tick();
        yield* play.expect(button('Simulate apply')).toExist();
        yield* play.click(button('Simulate apply'));
        yield* tick();
        yield* play.click(button('Workbench'));
        yield* play.click(button('Resume review'));
        yield* play.click(button('src/deliver.js · A · Applied'));
        yield* play.click(button('Simulate revert'));
        yield* tick();
        yield* play.expect(button('Simulate apply')).toExist();
        yield* play.click(button('Finish review…'));
        yield* play.click(button('Continue review'));
        yield* play.expect(button('Simulate apply')).toExist();
        expect(ipc).not.toHaveBeenCalled();
        expect(write).not.toHaveBeenCalled();
        expect(backup).not.toHaveBeenCalled();
      }).pipe(Effect.provide(TestHost.layer()))
  );

  it('blocks repeated writes, composition, editing, unrelated focus and every overlay', async () => {
    const model = await sample('review');
    const focus = { closest: (s: string) => s === '.rw-review' };
    const press = {
      key: 'a',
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
    expect(reviewShortcut(model, press, focus)).toEqual(
      M.ApplyChange({ id: model.review!.activeId })
    );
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
      { confirmation: { _tag: 'Finish' } },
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
    for (const key of ['j', 'k'])
      expect(
        reviewShortcut(model, { ...press, key, repeat: true }, focus)
      ).toEqual(M.StepReviewChange({ delta: key === 'j' ? 1 : -1 }));
    expect(reviewShortcut(model, { ...press, key: 'd' }, focus)).toEqual(
      M.ToggleDiff()
    );
    const applied = await complete(
      model,
      M.ApplyChange({ id: model.review!.activeId })
    );
    const back = transition(
      applied.model,
      M.SelectChange({ id: model.review!.activeId })
    ).model;
    expect(reviewShortcut(back, { ...press, key: 'r' }, focus)).toEqual(
      M.RevertChange({ id: model.review!.activeId })
    );
    expect(
      reviewShortcut(back, { ...press, key: 'r', repeat: true }, focus)
    ).toBeUndefined();
  });

  it('dispatches only the current labeled task action and retains manual context when Compare is selected', () => {
    const active = startTurn('duel');
    const m: AppModel = {
      ...active,
      taskMode: 'compare',
      view: 'workspace',
      runs: [],
      submittedComparison: null,
      verifyCmd: 'pnpm test',
      autoVerify: true,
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
    const primary = (model: AppModel) =>
      paletteItems(model).filter(x => x.action._tag.startsWith('RunAcp'));
    expect(primary(m).map(i => i.title)).toEqual(['Run 2 agents']);
    const choice = paletteChoice(
      m,
      paletteItems(m).findIndex(i => i.title === 'Run 2 agents')
    );
    const chosen = transition({ ...m, modal: 'palette' }, choice);
    expect(chosen.model.preparing).toBe('duel');
    expect(chosen.jobs.map(j => j.name)).toEqual(['RunAcpDuel']);
    expect(chosen.jobs[0]).toMatchObject({
      args: { input: { files: m.context } },
    });
    const single = transition(m, M.SetTaskMode({ mode: 'single' })).model;
    expect(primary(single).map(i => i.title)).toEqual(['Run & Verify']);
    expect(
      transition({ ...single, modal: 'palette' }, choice).jobs
    ).toHaveLength(0);
    const unarmed = { ...single, autoVerify: false };
    const stale = paletteChoice(
      unarmed,
      paletteItems(unarmed).findIndex(i => i.title === 'Generate patch')
    );
    expect(
      transition({ ...single, modal: 'palette' }, stale).jobs
    ).toHaveLength(0);
    expect(primary({ ...single, autoVerify: false }).map(i => i.title)).toEqual(
      ['Generate patch']
    );
    expect(
      primary(transition(single, M.SetTaskMode({ mode: 'ask' })).model).map(
        i => i.title
      )
    ).toEqual(['Ask agent']);
    for (const view of ['review', 'arena', 'constellation', 'tarot'] as const)
      expect(primary({ ...m, view })).toEqual([]);
    expect(primary({ ...m, probes: [] })).toEqual([]);
    expect(
      primary({ ...m, activeFilePath: 'source.ts' }).map(i => i.title)
    ).toEqual(['Run 2 agents']);
    expect(
      paletteItems({ ...m, paletteQuery: 'spellbook' }).filter(
        x => x.section === 'Templates'
      )
    ).toHaveLength(6);
  });

  it('discloses excluded paths, acknowledges bulk actions and preserves review identity across navigation', async () => {
    const m = await sample();
    expect(transition(m, M.StartReviewFromOps()).jobs).toEqual([]);
    const prompt = transition(m, M.PickAll({ id: 'B' })).model;
    expect(prompt.submittedComparison?.selectedWinners).toEqual([]);
    const all = transition(prompt, M.Confirm()).model;
    expect(all.submittedComparison?.selectedWinners).toHaveLength(3);
    const some = transition(m, M.IncludeIdentical()).model;
    const partial = transition(some, M.StartReviewFromOps()).model;
    expect(partial.confirmation?._tag).toBe('ReviewSelection');
    const ready = (await complete(partial, M.Confirm())).model;
    expect(ready.review?.changes).toHaveLength(1);
    const away = transition(ready, M.SetView({ view: 'arena' })).model;
    expect(transition(away, M.StartReviewFromOps()).jobs).toEqual([]);
    expect(transition(away, M.IncludeIdentical()).model.review).toBe(
      ready.review
    );
    expect(transition(away, M.SetView({ view: 'review' })).model.review).toBe(
      ready.review
    );
  });

  it('recovers a partial batch, preserves failed reverts and retries failed backup cleanup', async () => {
    const m = await sample('review'),
      s = m.review!;
    const native: AppModel = {
      ...m,
      rootPath: '/repo',
      review: { ...s, backupId: 'real-backup' },
    };
    const originals = new Map(s.originals),
      paths = s.changes.map(
        c => '/repo/' + ('filePath' in c.operation ? c.operation.filePath : '')
      );
    const files = new Map(
      paths.map((p, i) => [p, originals.get(s.changes[i].id)!])
    );
    vi.spyOn(api, 'hasTauriIpc').mockReturnValue(true);
    vi.spyOn(api, 'readFileContent').mockImplementation(
      async p => files.get(p)!
    );
    let fail = true;
    vi.spyOn(api, 'writeFileContent').mockImplementation(async (p, text) => {
      if (p === paths[1] && fail) throw Error('Blocked write');
      files.set(p, text);
    });
    const restore = vi.spyOn(api, 'revertFileFromBackup').mockResolvedValue();
    const cleanup = vi
      .spyOn(api, 'deleteBackup')
      .mockRejectedValueOnce(Error('Busy backup'))
      .mockResolvedValue();
    const batch = await complete(
      transition(native, M.ApplyAllChanges()).model,
      M.Confirm()
    );
    expect(batch.model.review?.changes.map(c => c.status)).toEqual([
      'applied',
      'error',
      'pending',
    ]);
    expect(batch.model.review?.activeId).toBe(s.changes[1].id);
    expect(batch.toasts).toEqual([{ title: 'Blocked write', type: 'error' }]);
    fail = false;
    const fixed = await complete(
      batch.model,
      M.ApplyChange({ id: s.changes[1].id })
    );
    const revert = M.RevertChange({ id: s.changes[0].id });
    restore.mockRejectedValueOnce(Error('Busy file'));
    const failed = await complete(fixed.model, revert);
    expect(failed.model.review?.changes[0].status).toBe('applied');
    expect(failed.model.review?.errorChangeId).toBe(s.changes[0].id);
    const reverted = await complete(failed.model, revert);
    expect(reverted.model.review?.changes[0].status).toBe('pending');
    const finish = (model: AppModel) =>
      complete(transition(model, M.FinishReview()).model, M.Confirm());
    const blocked = await finish(reverted.model);
    expect(blocked.model.review).toBe(reverted.model.review);
    expect(blocked.model.reviewError).toContain('Busy backup');
    const done = await finish(blocked.model);
    expect(done.model.review).toBeNull();
    expect(transition(done.model, M.FinishReview()).jobs).toHaveLength(0);
    expect(cleanup).toHaveBeenCalledTimes(2);
  });

  it('keeps legacy comparison aliases and rejects filenames without proposals', async () => {
    const { createDemoWorkspacePatch, parseDemoUrlParams } = await import(
      '#lib/demo_workspace'
    );
    for (const [path, target] of [
      ['src/app/state/turns.ts', 'test/deliver.test.js'],
      ['src-tauri/src/harness.rs', 'src/deliver.js'],
      ['package.json', 'src/deliver.js'],
      ['toString', 'src/deliver.js'],
    ])
      expect(
        createDemoWorkspacePatch(
          parseDemoUrlParams('?demo=1&view=arena&compare=' + path)
        ).arenaComparePath
      ).toBe(target);
  });

  it('exports escaped signal evidence and omits an unmeasured age', async () => {
    const m = await sample('tarot');
    const { deal } = await import('./components/TarotView');
    const { buildTarotPosterSvg } = await import('#lib/poster_export');
    const data = deal(m, m.constellation!)!;
    expect(data.cards[0].card.title).toBe('High fan-out');
    expect(data.cards[2].percent).toBeNull();
    const svg = buildTarotPosterSvg({ ...data.poster, repoName: '<a & b>' });
    expect(svg).toContain('width="1200" height="720"');
    expect(svg).toContain('&lt;a &amp; b&gt;');
    expect(svg).not.toMatch(/Tarot|Arcana|100\/100/);
    for (const c of data.cards)
      expect(svg).toContain('<title>' + c.card.targetPath + '</title>');
  });

  it.effect(
    'confirms replacement of a signal task and preserves the draft after cancel',
    () =>
      Effect.gen(function* () {
        const scene = yield* HtmlScene.make(Observatory, {});
        const initial = yield* Effect.promise(() => sample('tarot'));
        scene
          .given(initial)
          .click('Prepare question')
          .expect(Locator.text('Replace task instructions?'))
          .toHaveCount(1)
          .click('Cancel');
        scene
          .expect(Locator.text('Replace task instructions?'))
          .toHaveCount(0)
          .click('Back to task')
          .expectMount(FocusCurrent({}))
          .expectMount(ResizePane({ part: 'selection' }))
          .expectMount(ResizePane({ part: 'explorer' }))
          .expectMount(ResizePane({ part: 'threads' }))
          .expect(Locator.attr('id', 'instructions'))
          .toHaveValue(initial.instructions);
        const next = transition(initial, M.ShuffleTarot()).model;
        const { deal } = yield* Effect.promise(
          () => import('./components/TarotView')
        );
        assert.notDeepEqual(
          deal(initial, initial.constellation!)?.poster.cards,
          deal(next, next.constellation!)?.poster.cards
        );
      })
  );

  it('does not call Git when previewing saved prompt rules in the sample', async () => {
    const model = await sample('workspace');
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

  it('keeps context and templates ready when Run & Verify packs its own files', () => {
    const base = startTurn('single');
    const manual = {
      ...base,
      runs: [],
      modal: null,
      taskMode: 'single' as const,
      verifyCmd: 'node --test',
      contextPending: true,
      context: [
        {
          path: 'x',
          content: 'MANUAL',
          tokens: 3,
          originalTokens: 3,
          isSkeleton: false,
        },
      ],
    };
    const next = transition(manual, M.RunAcpSingle());
    expect(next.jobs).toHaveLength(1);
    expect(next.jobs[0]).toMatchObject({
      name: 'RunHarness',
      args: { prompt: manual.instructions },
    });
    expect(next.model.context).toBe(manual.context);
    expect(
      transition({ ...manual, autoVerify: false }, M.RunAcpSingle()).jobs
    ).toEqual([]);
  });

  it.effect('computes a mixed folder checkbox with Windows separators', () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(Observatory, {});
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
      scene
        .given({
          ...initialModel(),
          rootPath: root.path,
          fileTree: root,
          files: [a.path, b.path],
          selectedFilePaths: [a.path],
        })
        .expectMount(FocusCurrent({}))
        .expectMount(ResizePane({ part: 'selection' }))
        .expectMount(ResizePane({ part: 'explorer' }))
        .expectMount(ResizePane({ part: 'threads' }))
        .expect(Locator.attr('aria-checked', 'mixed'))
        .toHaveCount(1);
    })
  );

  it('does not read remote or desktop tools from the browser palette', async () => {
    const m = await sample('workspace');
    expect(paletteItems(m).map(x => x.action._tag)).not.toContain('RunAcpDuel');
    const actions = paletteItems(m)
      .map(x => x.title)
      .join(' ');
    expect(actions).not.toMatch(
      /launcher|Terminal|Probe|Connect |Run check|Set up agents|Open repository|Grimoire|Cauldron|Spellbook|Tarot|Wizard Duel/
    );
    // The view is named like its header tab, and "compare" still finds it.
    expect(paletteItems({ ...m, paletteQuery: 'arena' })[0].title).toBe(
      'Patch Arena'
    );
    expect(paletteItems({ ...m, paletteQuery: 'compare' })[0].title).toBe(
      'Patch Arena'
    );
    expect(paletteItems({ ...m, paletteQuery: 'tarot' })[0].title).toBe(
      'Repository signals'
    );
  });

  it('suggests changes only after consent and keeps the active pair independent of choices', () => {
    const seed = startTurn('duel'),
      result = seed.submittedComparison!;
    const m = {
      ...seed,
      runs: [],
      submittedComparison: {
        ...result,
        slots: result.slots.map(c => ({
          ...c,
          isStreaming: false,
          analysis: analysis(c.id),
        })),
      },
    };
    const request = transition(m, M.AutoPick()).model;
    expect(request.confirmation?._tag).toBe('SuggestChoices');
    expect(request.submittedComparison?.selectedWinners).toHaveLength(0);
    const picked = transition(request, M.Confirm()).model;
    expect(picked.submittedComparison?.selectedWinners).toHaveLength(2);
    expect(picked.arenaCompareModels).toBe(m.arenaCompareModels);
  });
});

describe('Flow clarity', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  // The Workbench mounts its instructions field and three pane splitters.
  const workbenchMounts = <
    S extends { expectMount: (mount: ReturnType<typeof FocusCurrent>) => S },
  >(
    scene: S
  ) =>
    (
      [
        FocusCurrent({}),
        ResizePane({ part: 'selection' }),
        ResizePane({ part: 'explorer' }),
        ResizePane({ part: 'threads' }),
      ] as ReturnType<typeof FocusCurrent>[]
    ).reduce((s, mount) => s.expectMount(mount), scene);

  it.effect(
    'offers Connect in place of a disabled run button on a cold start',
    () =>
      Effect.gen(function* () {
        const claude = { ...native, id: 'claude', name: 'Claude Code' };
        const cold = transition(
          { ...initialModel(), rootPath: '/repo' },
          M.Discovered({ agents: [claude] })
        ).model;
        const scene = yield* HtmlScene.make(Observatory, {});
        workbenchMounts(scene.given(cold))
          .expect(Locator.text('Connect Claude Code'))
          .toHaveCount(1);
        scene
          .expect(Locator.className('rw-run-hint'))
          .toHaveText(/Starts Claude Code locally to list models\./);
        scene.expect(Locator.text('Run 2 agents')).toHaveCount(0);
        // Prompt attachments are labeled chips, and the reply format has a name.
        scene.expect(Locator.className('rw-chip')).toHaveCount(4);
        scene.expect(Locator.className('rw-format')).toHaveText(/Format/);

        const pressed = transition(cold, M.ConnectAgents()).model;
        const bound = transition(
          pressed,
          M.Probed({ id: 'claude', version: pressed.workspaceVersion, probe })
        ).model;
        const connected = yield* HtmlScene.make(Observatory, {});
        workbenchMounts(connected.given(bound))
          .expect(Locator.text('Connect Claude Code'))
          .toHaveCount(0);
        connected
          .expect(Locator.className('rw-run-hint'))
          .toHaveText(/Write task instructions to run\./);
        connected.expect(Locator.text('Run 2 agents')).toHaveCount(1);

        const none = yield* HtmlScene.make(Observatory, {});
        workbenchMounts(
          none.given(
            transition(
              { ...initialModel(), rootPath: '/repo' },
              M.Discovered({ agents: [{ ...claude, available: false }] })
            ).model
          )
        )
          .expect(Locator.text('Set up an agent'))
          .toHaveCount(1);
        none
          .expect(Locator.className('rw-run-hint'))
          .toHaveText(/No ACP agent found on this machine\./);
      })
  );

  it.effect('reserves the green check state for a pass on applied files', () =>
    Effect.gen(function* () {
      const { createDemoWorkspacePatch } = yield* Effect.promise(
        () => import('#lib/demo_workspace')
      );
      const base = transition(
        initialModel(),
        M.DemoWorkspaceLoaded({
          patch: createDemoWorkspacePatch({ view: 'review' }),
        })
      ).model;
      const session = base.review!;
      const change = session.changes.find(c => c.id === session.activeId)!;
      const operation = change.operation;
      if (operation.type !== 'modify') throw Error('Expected a modify');
      const original = new Map(session.originals).get(change.id)!;
      const ran = (
        state: 'passed' | 'failed' | 'unknown',
        exitCode: number | null,
        appliedIds: string[]
      ) => ({ command: 'pnpm test', token: 'c1', state, exitCode, appliedIds });
      const cases = [
        {
          check: ran('passed', 0, []),
          applied: false,
          green: 0,
          text: /Check passed before applying · pnpm test · 0 of 3 files applied/,
        },
        {
          check: ran('passed', 0, [change.id]),
          applied: true,
          green: 1,
          text: /Check passed · pnpm test · 1 of 3 files applied/,
        },
        {
          check: ran('failed', 1, [change.id]),
          applied: true,
          green: 0,
          text: /Check failed \(exit 1\) · pnpm test · 1 of 3 files applied/,
        },
        {
          check: ran('passed', 0, []),
          applied: true,
          green: 0,
          text: /Files changed since the check passed · Run it again/,
        },
        {
          check: ran('unknown', null, []),
          applied: false,
          green: 0,
          text: /Check ended without an exit code · pnpm test/,
        },
      ];
      for (const item of cases) {
        const scene = yield* HtmlScene.make(Observatory, {});
        scene
          .given({
            ...base,
            rootPath: '/repo',
            verifyCmd: 'pnpm test',
            rightRailOpen: false,
            review: {
              ...session,
              check: item.check,
              changes: session.changes.map(c =>
                c.id === change.id && item.applied
                  ? { ...c, status: 'applied' as const }
                  : c
              ),
            },
          })
          .expectMount(ResizePane({ part: 'threads' }))
          .expectMount(FocusCurrent({}))
          .expectMount(
            AttachMonacoDiff({
              purpose: 'review',
              documentKey: JSON.stringify([session.backupId, change.id]),
              originalAriaLabel: 'Snapshot · ' + operation.filePath,
              modifiedAriaLabel:
                (item.applied ? 'Applied' : 'Selected') +
                ' · ' +
                change.sourceModel +
                ' · ' +
                operation.filePath,
              original,
              modified: operation.content,
              language: 'javascript',
              renderSideBySide: true,
              dark: false,
            })
          )
          .expect(Locator.className('rw-check-line'))
          .toHaveText(item.text);
        scene
          .expect(
            Locator.and(
              Locator.className('rw-verified'),
              Locator.attr('data-state', 'verified')
            )
          )
          .toHaveCount(item.green);
        scene.expect(Locator.text('Run again')).toHaveCount(1);
      }
    })
  );

  it.effect(
    'states each pick on its Arena tab and never claims a check in the sample',
    () =>
      Effect.gen(function* () {
        yield* Effect.promise(() => import('#lib/demo_workspace'));
        const play = yield* HtmlPlay.make(App, {});
        const button = (name: string) => HtmlLocator.role('button', { name });
        const tick = () =>
          Effect.promise(
            () => new Promise<void>(resolve => setTimeout(resolve, 25))
          );
        const pick = (picked: boolean) =>
          Locator.and(
            Locator.className('rw-pick'),
            Locator.attr('data-picked', String(picked))
          );
        yield* play.click(button('Try sample comparison'));
        yield* tick();
        yield* play.expect(pick(true)).toBeAbsent();
        yield* play
          .expect(Locator.text('Pick a version for at least one file'))
          .toExist();
        yield* play.click(button('Use A'));
        yield* play
          .expect(button('src/deliver.js · Different · Using A'))
          .toExist();
        // The picked tab shows what that version changes in the file.
        yield* play.expect(pick(true)).toExist();
        yield* play.click(
          button('test/deliver.test.js · Different · Unchosen')
        );
        yield* play.click(button('Use B'));
        yield* play.click(button('src/retry.js · Identical · Unchosen'));
        yield* play.click(button('Use shared version'));
        yield* play.expect(pick(false)).toBeAbsent();
        yield* play.click(button('Review 3 files'));
        yield* tick();
        yield* play
          .expect(Locator.text('No checks run · Checks run in the desktop app'))
          .toExist();
        yield* play.expect(Locator.className('rw-verified')).toBeAbsent();
        yield* play.expect(button('Run check')).toExist();
      }).pipe(Effect.provide(TestHost.layer()))
  );
});
