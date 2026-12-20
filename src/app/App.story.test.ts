import { assert, describe, it } from '@effect/vitest';
import { Channel } from '@tauri-apps/api/core';
import { mockIPC } from '@tauri-apps/api/mocks';
import { Effect, Fiber, Stream, Schema } from 'effect';
import { HtmlPlay, HtmlLocator, HtmlScene } from 'effect/ui/html/testing';
import { Locator, Story, TestHost } from 'effect/ui/testing';
import { afterEach, expect, vi } from 'vitest';
import { AppError } from '#lib/error';
import { SAMPLE_RUN, SAMPLE_TASKS } from '#lib/demo_workspace';
import {
  applyChange,
  startReviewFromOperations,
} from '../services/reviewService';
import * as api from '../services/tauriApi';
import { App, Observatory, reviewShortcut } from './App';
import { M, type AppModel, type HarnessVerification } from './types';
import {
  initialModel,
  isNativeFastAgent,
  pickDefaultModelId,
  project,
} from './state/domain';
import { localTree } from './state/threads';
import { transition } from './state/AppStore';
import { harnessIdle, liveTurn } from './state/acp';
import { sheetState, type SheetState } from './state/sheet';
import { paletteChoice, paletteItems } from './components/CommandPalette';
import { sampleModel } from './testing';
import type {
  AcpDiscoveredAgent,
  AcpProbeResult,
  HarnessRunResult,
  HarnessStreamEvent,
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
const [HERO, SHIPPING, DECIMALS, EMPTY_CART] = SAMPLE_TASKS;
const button = (name: string) => HtmlLocator.role('button', { name });
const tick = (ms = 25) =>
  Effect.promise(() => new Promise<void>(resolve => setTimeout(resolve, ms)));

/** A connected desktop repository with a goal typed in. */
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
  };
}
const asking = (): AppModel => ({
  ...armed(),
  instructions: 'change',
  taskMode: 'ask',
  composerMode: 'qa',
});
/** A question on the single-shot prompt, after its prompt is packed. */
function startTurn() {
  const started = transition(asking(), M.RunAcpSingle());
  assert.strictEqual(started.model.preparing, 'single');
  return transition(
    started.model,
    M.Prepared({ action: 'single', prompt: 'a', time: 100 })
  ).model;
}
const operation = (filePath = 'src/a.ts', content = 'fixed') => ({
  type: 'modify' as const,
  filePath,
  content,
  isNewFile: false,
});
const packed = [
  { path: 'src/a.ts', mode: 'full' },
  { path: 'src/b.ts', mode: 'skeleton' },
];
const verification: HarnessVerification = {
  verified: true,
  checked: true,
  verifyCmd: 'pnpm test',
  verifyMs: 840,
  turns: 1,
  maxTurns: 2,
  promptTokens: 4200,
  skeletonTokensSaved: 3400,
  compactOutput: '',
  packed,
};
/** A staged one-file change on the desktop, with the loop's verdict. */
const staged = (
  harnessVerification: Partial<HarnessVerification> | null = verification,
  view: AppModel['view'] = 'workspace'
): AppModel => ({
  ...armed(),
  view,
  review: {
    origin: 'task' as const,
    errorChangeId: null,
    backupId: 'b',
    changes: [
      {
        id: 'c1',
        status: 'pending' as const,
        sourceModel: 'Local',
        operation: operation(),
      },
    ],
    activeId: 'c1',
    combo: 0,
    sideBySide: true,
    originals: [['c1', 'old'] as [string, string]],
    error: null,
    ...(harnessVerification
      ? { harnessVerification: { ...verification, ...harnessVerification } }
      : {}),
  },
});

describe('ACP completion', () => {
  afterEach(() => vi.unstubAllGlobals());

  async function resolveTurn(
    terminalEvents: (
      | { stopReason?: unknown }
      | { error: string; afterMs?: number }
    )[],
    delayMs = 0,
    ipcResponse: string | Promise<string> = delayMs ? 'IPC response' : 'answer'
  ) {
    const active = startTurn();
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
              data: { fullText: 'answer', ...fields },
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

  it('reports an error without waiting for unresolved IPC', async () => {
    const { model, jobs } = await resolveTurn(
      [{ error: 'Agent stopped' }],
      0,
      new Promise<string>(() => {})
    );
    assert.isEmpty(jobs);
    assert.strictEqual(model.single.streamStatus, 'Agent stopped');
    assert.strictEqual(sheetState(model), 'Failed');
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
  ])('rejects a resolved turn with $name', async ({ done }) => {
    const { model, jobs, toasts } = await resolveTurn(done);
    assert.isEmpty(jobs);
    assert.isFalse(model.reviewBusy);
    assert.isNull(model.review);
    assert.match(model.single.streamStatus, /Incomplete ACP turn/);
    assert.strictEqual(toasts[0].type, 'error');
    // An incomplete reply is never shown as an answer.
    assert.strictEqual(sheetState(model), 'Failed');
  });

  it.each([
    { event: { error: 'Agent interrupted' }, message: /Agent interrupted/ },
    { event: { stopReason: 'max_tokens' }, message: /max_tokens/ },
  ])(
    'rejects a late failure ($message) even if followed by a valid done',
    async ({ event, message }) => {
      const { model, jobs } = await resolveTurn(
        [event, { stopReason: 'end_turn' }],
        10
      );
      assert.isEmpty(jobs);
      assert.match(model.single.streamStatus, message);
      assert.strictEqual(sheetState(model), 'Failed');
    }
  );

  it.each([
    { delayMs: 0, afterMs: 0 },
    { delayMs: 10, afterMs: 0 },
    { delayMs: 0, afterMs: 40 },
    { delayMs: 180, afterMs: 40 },
  ])(
    'rejects an error $afterMs ms after valid done (channel delay $delayMs ms)',
    async ({ delayMs, afterMs }) => {
      const { model, jobs } = await resolveTurn(
        [{ stopReason: 'end_turn' }, { error: 'Agent interrupted', afterMs }],
        delayMs
      );
      assert.isEmpty(jobs);
      assert.isFalse(model.reviewBusy);
      assert.isNull(model.review);
      assert.strictEqual(model.single.streamStatus, 'Agent interrupted');
      assert.strictEqual(sheetState(model), 'Failed');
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
    'shows the answer after $stopReason (channel delay $delayMs ms)',
    async ({ stopReason, delayMs }) => {
      const { model, jobs, toasts } = await resolveTurn(
        [{ stopReason }],
        delayMs
      );
      // A question stages nothing and writes nothing.
      assert.isEmpty(jobs);
      assert.isFalse(model.reviewBusy);
      assert.isNull(model.review);
      assert.strictEqual(model.single.streamStatus, 'Complete');
      assert.strictEqual(model.single.rawMarkdown, 'answer');
      assert.strictEqual(sheetState(model), 'Answer');
      assert.deepEqual(
        toasts.map(t => t.title),
        ['Answer ready']
      );
    }
  );
});

describe('Review preconditions', () => {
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

describe('Change details', () => {
  it('opens match information from Details in both preference modes', () => {
    const base = staged(null, 'review');
    const matched: AppModel = {
      ...base,
      rightRailOpen: false,
      review: {
        ...base.review!,
        changes: [
          {
            ...base.review!.changes[0],
            operation: {
              ...operation('file.ts', 'patch'),
              matchInfo: {
                strategy: 'fuzzy',
                confidence: 0.94,
                hunksApplied: 1,
                addedLines: 1,
                removedLines: 1,
                warnings: ['Inspect offset'],
                canonicalHash: 'ab12cd34ef56ab78',
                entropy: {
                  meanBits: 7,
                  baselineBits: 3,
                  zScore: 2.35,
                  curseLevel: 'cursed',
                  suspiciousLines: [],
                },
              },
            },
          },
        ],
      },
    };
    for (const arcaneQuipsEnabled of [false, true]) {
      const scene = show({ ...matched, arcaneQuipsEnabled, drawer: 'file' });
      scene
        .expect(Locator.className('rw-details-body'))
        .toHaveText(
          /Fuzzy.*1 hunk.*ab12cd34ef56ab78.*Line surprisal · z 2\.35/
        );
      scene.expect(Locator.text('Cursed')).toHaveCount(0);
      scene
        .expect(Locator.className('rw-warning'))
        .toHaveText(/Inspect offset · Fuzzy match/);
    }
  });
});

describe('Observatory', () => {
  it('renders three repository signals with metric explanations', () => {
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
    const scene = show({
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
  });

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

  it.effect('navigates between views and opens and closes the palette', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(Observatory, {});
      s.given(sampleModel())
        .send(M.SetView({ view: 'tarot' }))
        .send(M.TogglePalette());
      assert.strictEqual(s.model.modal, 'palette');
      s.send(M.MovePalette({ delta: 1 }));
      assert.strictEqual(s.model.paletteIndex, 1);
      s.send(M.CloseModal());
      assert.isNull(s.model.modal);
      assert.strictEqual(s.model.view, 'tarot');
    })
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

  it('updates the live run and drops late deltas after cancellation', () => {
    const active = startTurn();
    assert.strictEqual(active.runs.length, 1);
    const id = active.runs[0].id;
    const frame = {
      elapsed: 2,
      rawMarkdown: 'abc',
      thought: 'progress',
      streamStatus: 'Live',
    };
    const chunk = M.AcpChunk({ id, frame });
    const streaming = transition(active, chunk).model;
    assert.strictEqual(streaming.single.rawMarkdown, 'abc');
    assert.strictEqual(sheetState(streaming), 'Running');
    // A delta for a run this task does not own changes nothing.
    assert.strictEqual(
      transition(active, M.AcpChunk({ id: 'other', frame })).model.single
        .rawMarkdown,
      ''
    );
    const stopped = transition(streaming, M.CancelAcpRun({ id })).model;
    assert.isEmpty(stopped.runs);
    assert.strictEqual(stopped.single.streamStatus, 'Canceled');
    assert.strictEqual(
      transition(stopped, chunk).model.single.streamStatus,
      'Canceled'
    );
    assert.strictEqual(sheetState(stopped), 'Draft');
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

  it('answers a question on the single-shot prompt and runs every edit through the loop', () => {
    const ask = transition(asking(), M.RunAcpSingle());
    assert.strictEqual(ask.model.preparing, 'single');
    assert.deepEqual(
      ask.jobs.map(job => job.name),
      ['RunAcpSingle']
    );
    // Without a check the loop still reads, edits and stages. The result
    // is then unchecked, never passed.
    for (const m of [
      armed(),
      { ...armed(), autoVerify: false },
      { ...armed(), verifyCmd: '   ' },
    ]) {
      const { model, jobs } = transition(m, M.RunAcpSingle());
      assert.strictEqual(model.preparing, 'harness');
      assert.deepEqual(
        jobs.map(job => job.name),
        ['RunHarness']
      );
    }
  });

  it('streams pack, patch, verify, repair and done into a verified review', async () => {
    const active = startHarness();
    const run = active.runs[0];
    assert.deepEqual(run.harness, {
      verifyCmd: 'pnpm test',
      autoVerify: true,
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
    expect(model.pendingVerification).toMatchObject({
      checked: true,
      verified: true,
      verifyCmd: 'pnpm test',
      verifyMs: 840,
      turns: 2,
      maxTurns: 2,
      promptTokens: 4200,
      skeletonTokensSaved: 3400,
      compactOutput: '',
    });
    // The files the harness read stay with the change for the Files list.
    assert.deepEqual(
      model.pendingVerification?.packed?.map(f => [f.path, f.mode]),
      [
        ['src/a.ts', 'full'],
        ['src/b.ts', 'skeleton'],
      ]
    );
    const reviewed = transition(
      model,
      M.ReviewReady({
        review: {
          origin: 'task' as const,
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
    // A change with run facts opens on the task, as the Ready card.
    assert.strictEqual(reviewed.view, 'workspace');
    assert.strictEqual(sheetState(reviewed), 'Ready');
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
    // The card states the outcome once the change is staged, not before.
    assert.isEmpty(done.toasts);
    assert.deepEqual(
      done.jobs.map(job => job.name),
      ['StartReviewFromOps']
    );
    assert.strictEqual(
      done.model.pendingVerification?.compactOutput,
      'FAIL cache.test.ts\nexpected 2, got 3'
    );
    const stagedFailure = transition(
      done.model,
      M.ReviewReady({ review: staged(null).review! })
    );
    assert.deepEqual(stagedFailure.toasts, [
      {
        title: 'The check still fails. The change is staged.',
        type: 'warning',
      },
    ]);
    assert.strictEqual(sheetState(stagedFailure.model), 'CheckFailed');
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

  it('shows Run, the plan and four pending steps before a run', () => {
    const scene = show(armed());
    scene.expect(primary).toHaveCount(1).expect(primary).toHaveText(/^Run/);
    scene
      .expect(Locator.className('rw-plan'))
      .toHaveText(
        /OpenCode reads the repo, makes the change, then runs pnpm test\./
      );
    const steps = Locator.inside(
      Locator.className('rw-steps'),
      Locator.tag('li')
    );
    scene.expect(steps).toHaveCount(4);
    scene
      .expect(Locator.and(steps, Locator.attr('data-state', 'pending')))
      .toHaveCount(4);
    scene
      .expect(Locator.className('rw-steps'))
      .toHaveText(/Read.*Edit.*Check.*Result/);
    scene
      .expect(Locator.className('rw-disclosure'))
      .toHaveText(
        'Your agent reads the files the harness picks. The check runs on this machine.'
      );
    // A question has no pipeline and names its files.
    const ask = show(asking());
    ask.expect(primary).toHaveCount(1).expect(primary).toHaveText(/^Ask/);
    ask.expect(Locator.className('rw-steps')).toHaveCount(0);
    ask
      .expect(Locator.className('rw-plan'))
      .toHaveText(/answers from the files you select\. No file is changed\./);
    // No check: the plan says so before the run.
    show({ ...armed(), autoVerify: false })
      .expect(Locator.className('rw-plan'))
      .toHaveText(/The check is off, so the result will be unchecked\./);
  });

  it('shows one live step with its fact while the loop runs', () => {
    const active = startHarness();
    const live = (patch: Partial<NonNullable<AppModel['harness']>>) =>
      show({
        ...active,
        harness: {
          ...active.harness!,
          packed,
          files: 2,
          ...patch,
        },
      });
    const current = Locator.and(
      Locator.tag('li'),
      Locator.attr('aria-current', 'step')
    );
    const reading = live({ stage: 'pack' });
    reading.expect(sheet).toHaveAttribute('data-state', 'Running');
    reading.expect(current).toHaveCount(1).expect(current).toHaveText(/Read/);
    const editing = live({ stage: 'patch', turn: 1 });
    editing.expect(current).toHaveText(/Edit.*writing the change · try 1 of 2/);
    const repairing = live({
      stage: 'patch',
      turn: 2,
      repairStage: 'verify',
      diagnostic: 'expected 2, got 3',
    });
    repairing
      .expect(current)
      .toHaveText(/Edit.*fixing what the check found · try 2 of 2/);
    const checking = live({ stage: 'verify', turn: 2, command: 'pnpm test' });
    checking.expect(current).toHaveCount(1);
    checking.expect(current).toHaveText(/Check.*pnpm test/);
    checking
      .expect(
        Locator.text(
          'The change is tried in your folder for the check, then put back.'
        )
      )
      .toHaveCount(1);
    // Cancel is the only action, and the goal can no longer be edited.
    checking.expect(primary).toHaveCount(1);
    checking.expect(primary).toHaveText(/Cancel/);
    checking.expect(Locator.attr('id', 'instructions')).toHaveCount(0);
    checking
      .expect(Locator.className('rw-goal-text'))
      .toHaveText('fix the flaky cache');
  });

  it('states the outcome on one card and keeps emerald for a passed check', () => {
    const tone = (value: string) =>
      Locator.and(card, Locator.attr('data-tone', value));
    const title = Locator.attr('id', 'outcome-title');
    const passed = show(staged());
    passed.expect(sheet).toHaveAttribute('data-state', 'Ready');
    passed.expect(tone('success')).toHaveCount(1);
    passed.expect(title).toHaveText('The change passed your check.');
    passed
      .expect(Locator.className('rw-facts'))
      .toHaveText(
        /Changed.*1 file.*\+1 -1.*Check.*pnpm test.*passed.*Tries.*1 of 2/
      );
    passed
      .expect(Locator.className('rw-note'))
      .toHaveText('Your files are unchanged. Accept writes the change.');
    passed.expect(primary).toHaveCount(1).expect(primary).toHaveText('Accept');
    passed.expect(Locator.text('Discard', { exact: true })).toHaveCount(1);
    passed.expect(Locator.text('View diff', { exact: true })).toHaveCount(1);

    const failed = show(
      staged({ verified: false, turns: 2, compactOutput: 'expected 2, got 3' })
    );
    failed.expect(sheet).toHaveAttribute('data-state', 'CheckFailed');
    failed.expect(tone('danger')).toHaveCount(1);
    failed.expect(tone('success')).toHaveCount(0);
    failed.expect(title).toHaveText('The check still fails after 2 tries.');
    failed
      .expect(Locator.className('rw-diagnostic'))
      .toHaveText(/expected 2, got 3/);
    failed
      .expect(primary)
      .toHaveCount(1)
      .expect(primary)
      .toHaveText('View diff');
    failed.expect(Locator.text('Run again', { exact: true })).toHaveCount(1);
    failed.expect(Locator.text('Accept', { exact: true })).toHaveCount(0);

    const unchecked = show(staged({ checked: false, verifyCmd: '' }));
    unchecked.expect(sheet).toHaveAttribute('data-state', 'Unchecked');
    unchecked.expect(tone('warning')).toHaveCount(1);
    unchecked.expect(title).toHaveText('Ready, not checked.');
    unchecked.expect(primary).toHaveCount(1);
    unchecked.expect(primary).toHaveText('View diff');
    unchecked
      .expect(Locator.text('Accept without a check', { exact: true }))
      .toHaveCount(1);
    unchecked.expect(Locator.text('Check now', { exact: true })).toHaveCount(1);

    const stale = show(staged({ stale: true }));
    stale.expect(tone('warning')).toHaveCount(1);
    stale.expect(title).toHaveText('Files changed since the check.');
    stale
      .expect(primary)
      .toHaveCount(1)
      .expect(primary)
      .toHaveText('Check again');
  });

  it('heads the diff with its size and offers Accept anyway only without a pass', () => {
    const anyway = Locator.text('Accept anyway', { exact: true });
    const passed = show(staged(verification, 'review'));
    passed
      .expect(
        Locator.inside(Locator.className('rw-diff-head'), Locator.tag('h1'))
      )
      .toHaveText('Diff · 1 file · +1 -1');
    passed.expect(Locator.text('Back to task', { exact: true })).toHaveCount(1);
    passed.expect(anyway).toHaveCount(0);
    passed
      .expect(
        Locator.and(
          Locator.className('rw-verified'),
          Locator.attr('data-state', 'verified')
        )
      )
      .toHaveText('The change passed pnpm test');
    const failed = show(
      staged(
        { verified: false, turns: 2, compactOutput: 'expected 2, got 3' },
        'review'
      )
    );
    failed.expect(anyway).toHaveCount(1);
    failed
      .expect(
        Locator.and(
          Locator.className('rw-verified'),
          Locator.attr('data-state', 'failed'),
          Locator.attr('open', '')
        )
      )
      .toHaveText(/Check failed · 2 tries · pnpm test[\s\S]*expected 2, got 3/);
    failed
      .expect(
        Locator.and(
          Locator.className('rw-verified'),
          Locator.attr('data-state', 'verified')
        )
      )
      .toHaveCount(0);
    show(staged({ checked: false }, 'review'))
      .expect(anyway)
      .toHaveCount(1);
    show(staged(null, 'review'))
      .expect(Locator.className('rw-check-line'))
      .toHaveText(/No check has run/);
  });
});

describe('UX Craft, State Reliability & Sample', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('defaults arcaneQuipsEnabled to false and blocks SetVerifyCmd while busy', () => {
    const base = initialModel();
    assert.isFalse(base.arcaneQuipsEnabled);
    const active = startTurn();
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
        yield* play.expect(button('Simulate accept')).toExist();
      }).pipe(Effect.provide(TestHost.layer()))
  );

  it('shows a write error on its file only, and steps between files', () => {
    const base = staged(null, 'review');
    const matched = (filePath: string, content: string) => ({
      ...operation(filePath, content),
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
      rightRailOpen: false,
      review: {
        ...base.review!,
        errorChangeId: 'c1',
        backupId: 'demo-backup',
        originals: [
          ['c1', 'old1'],
          ['c2', 'old2'],
        ],
        error: 'Write failed for a.ts',
        changes: [
          { id: 'c1', status: 'error', operation: matched('a.ts', 'new1') },
          { id: 'c2', status: 'pending', operation: matched('b.ts', 'new2') },
        ],
      },
    };
    assert.strictEqual(sheetState(reviewModel), 'Unchecked');
    const scene = show(reviewModel);
    scene.expect(Locator.text('Combo ×0')).toHaveCount(0);
    scene
      .expect(
        Locator.and(
          Locator.className('rw-warning'),
          Locator.attr('role', 'alert')
        )
      )
      .toHaveText('Write failed for a.ts');
    show({ ...reviewModel, drawer: 'file' })
      .expect(Locator.text('Line surprisal · z 0.12'))
      .toHaveCount(1);
    const stepped = transition(
      reviewModel,
      M.StepReviewChange({ delta: 1 })
    ).model;
    assert.strictEqual(stepped.review?.activeId, 'c2');
    show(stepped).expect(Locator.text('Write failed for a.ts')).toHaveCount(0);
    const toggled = transition(stepped, M.ToggleDiff()).model;
    assert.isFalse(toggled.review?.sideBySide);
  });

  it('bootstraps the sample with URL overrides for state, theme and scheme', async () => {
    const { parseDemoUrlParams, createDemoWorkspacePatch, DEMO_ROOT } =
      await import('#lib/demo_workspace');
    const overrides = parseDemoUrlParams(
      '?demo=1&state=diff&theme=ember&scheme=light'
    );
    assert.deepEqual(overrides, {
      demo: true,
      state: 'diff',
      theme: 'ember',
      dark: false,
    });
    const loaded = transition(
      initialModel(),
      M.DemoWorkspaceLoaded({ patch: createDemoWorkspacePatch(overrides) })
    ).model;
    assert.strictEqual(loaded.rootPath, DEMO_ROOT);
    assert.strictEqual(loaded.view, 'review');
    assert.strictEqual(loaded.theme, 'ember');
    assert.isFalse(loaded.dark);
    assert.isNotNull(loaded.constellation);
    assert.isNotNull(loaded.archaeology);
    // The verdict is the recording. Nothing is applied until the user says so.
    assert.strictEqual(
      loaded.review?.harnessVerification?.checked,
      SAMPLE_RUN.check.executed
    );
    assert.deepEqual(
      loaded.review?.changes.map(c => c.status),
      Array(SAMPLE_RUN.files_changed).fill('pending')
    );
    // The removed compare view and its parameters fall back to the task.
    const old = createDemoWorkspacePatch(
      parseDemoUrlParams('?demo=1&view=arena&compare=src/cart.js')
    );
    assert.strictEqual(old.view, 'workspace');
    assert.strictEqual(old.taskMode, 'single');
  });

  it('exposes dependency map controls and defined signal meters', () => {
    const sample = sampleModel();
    show({ ...sample, view: 'constellation' })
      .expect(
        Locator.and(
          Locator.attr('role', 'group'),
          Locator.attr('aria-label', 'Dependency map')
        )
      )
      .toHaveCount(1)
      .expect(
        Locator.and(
          Locator.className('rw-node'),
          Locator.attr('role', 'button'),
          Locator.attr('tabindex', '0')
        )
      )
      .toHaveCount(sample.constellation!.nodes.length);
    show({ ...sample, view: 'tarot' })
      .expect(Locator.attr('role', 'meter'))
      .toHaveCount(2);
  });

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

describe('Task and Review interactions', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  const sample = (state: 'draft' | 'ready' | 'applied' | 'diff' = 'ready') =>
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
      .toHaveText(/Read.*Edit.*Check.*Result/);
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
        yield* play.expect(button('Simulate accept')).toExist();
        yield* play.expect(HtmlLocator.label('Filter files…')).toBeAbsent();
        yield* play.click(button('Files'));
        yield* play.expect(HtmlLocator.label('Filter files…')).toExist();
        yield* play.expect(Locator.text('Read by the harness')).toExist();
        yield* play.expect(Locator.text('Changed', { exact: true })).toExist();
        yield* play.click(button('Files'));
        yield* play.expect(HtmlLocator.label('Filter files…')).toBeAbsent();
        // A draft task shows the goal field and no outcome.
        yield* play.click(button(SHIPPING.title));
        yield* play.expect(HtmlLocator.label('Goal')).toExist();
        yield* play.expect(button('Simulate accept')).toBeAbsent();
        yield* play.click(button('New task'));
        yield* play.expect(HtmlLocator.label('Goal')).toExist();
        yield* play.click(button(HERO.title));
        yield* play.expect(button('Simulate accept')).toExist();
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
          name: 'Enable legacy Copy & Paste workflow',
        });
        const more = button('More ways to run');
        const legacyRow = button('Legacy copy and paste');
        const openSettings = Effect.gen(function* () {
          yield* play.click(button('More'));
          yield* play.click(button('Settings'));
        });
        yield* play.click(button('Try the sample project'));
        yield* tick();
        yield* play.click(button(SHIPPING.title));
        yield* play.click(more);
        yield* play.expect(button('Ask a question (no edits)')).toExist();
        yield* play.expect(legacyRow).toBeAbsent();
        yield* play.press('Escape');
        for (const label of ['Generate & Copy Prompt', 'Stage the change'])
          yield* play.expect(button(label)).toBeAbsent();
        yield* play.expect(HtmlLocator.label('Paste the reply')).toBeAbsent();
        yield* play.expect(toggle).toBeAbsent();
        yield* openSettings;
        yield* play.click(toggle);
        yield* play.click(button('Save settings'));
        yield* play.click(more);
        yield* play.expect(legacyRow).toExist();
        yield* play.click(legacyRow);
        yield* play.expect(button('Generate & Copy Prompt')).toExist();
        yield* play.expect(HtmlLocator.label('Paste the reply')).toExist();
        yield* openSettings;
        yield* play.click(toggle);
        yield* play.click(button('Save settings'));
        yield* play.expect(button('Generate & Copy Prompt')).toBeAbsent();
        yield* play.expect(HtmlLocator.label('Paste the reply')).toBeAbsent();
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
        .expect(Locator.className('rw-paste'))
        .toHaveCount(legacyClipboardEnabled ? 1 : 0)
        .expect(Locator.text('Generate & Copy Prompt'))
        .toHaveCount(legacyClipboardEnabled ? 1 : 0)
        .expect(primary)
        .toHaveCount(1);
    }
    // The switch alone changes nothing on an edit task.
    show({ ...armed(), legacyClipboardEnabled: true })
      .expect(Locator.className('rw-paste'))
      .toHaveCount(0)
      .expect(Locator.text('Generate & Copy Prompt'))
      .toHaveCount(0);
  });

  it.effect(
    'simulates accept, undo and discard in the sample without native IPC',
    () =>
      Effect.gen(function* () {
        const ipc = vi.spyOn(api, 'hasTauriIpc');
        const write = vi.spyOn(api, 'writeFileContent');
        const backup = vi.spyOn(api, 'backupFiles');
        const play = yield* HtmlPlay.make(App, {});
        const title = Locator.attr('id', 'outcome-title');
        yield* play.click(button('Try the sample project'));
        yield* tick();
        ipc.mockClear();
        yield* play
          .expect(title)
          .toHaveText('Recorded run: the change passed the check.');
        yield* play.click(button('Simulate accept'));
        yield* tick();
        yield* play
          .expect(title)
          .toHaveText(
            'Simulated: ' + SAMPLE_RUN.files_changed + ' files written to main.'
          );
        yield* play.expect(button('Done')).toExist();
        yield* play.click(button('Simulate undo'));
        yield* tick();
        yield* play
          .expect(title)
          .toHaveText('Recorded run: the change passed the check.');
        // The diff is one click away and applies one file at a time.
        yield* play.click(button('View diff'));
        yield* play.expect(button('Simulate apply file')).toExist();
        yield* play.click(button('Simulate apply file'));
        yield* tick();
        yield* play.click(button('Back to task'));
        yield* play
          .expect(title)
          .toHaveText('Simulated: 1 file written to main.');
        yield* play.click(button('Simulate undo'));
        yield* tick();
        yield* play
          .expect(title)
          .toHaveText('Recorded run: the change passed the check.');
        // Discarding a change that was never written asks first.
        yield* play.click(button('Discard'));
        yield* play.expect(Locator.text('Discard this change?')).toExist();
        yield* play.click(button('Keep the change'));
        yield* play.expect(button('Simulate accept')).toExist();
        expect(ipc).not.toHaveBeenCalled();
        expect(write).not.toHaveBeenCalled();
        expect(backup).not.toHaveBeenCalled();
      }).pipe(Effect.provide(TestHost.layer()))
  );

  it('blocks repeated writes, composition, editing, unrelated focus and every overlay', async () => {
    const model = sample('diff');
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
    expect(chosen.model.preparing).toBe('harness');
    expect(chosen.jobs.map(j => j.name)).toEqual(['RunHarness']);
    // Files picked by hand stay picked while the loop packs its own.
    expect(chosen.model.context).toBe(m.context);
    // Asking is the same goal run as a question, on the single-shot prompt.
    const asked = transition(m, M.AskQuestion());
    expect(asked.model).toMatchObject({
      taskMode: 'ask',
      composerMode: 'qa',
      preparing: 'single',
    });
    expect(asked.jobs.map(j => j.name)).toEqual(['RunAcpSingle']);
    const ask: AppModel = { ...m, taskMode: 'ask', composerMode: 'qa' };
    expect(run(ask).map(i => i.title)).toEqual(['Ask']);
    // A stale palette choice from the edit task cannot run the question.
    expect(transition({ ...ask, modal: 'palette' }, choice).jobs).toHaveLength(
      0
    );
    for (const view of ['review', 'constellation', 'tarot'] as const)
      expect(run({ ...m, view })).toEqual([]);
    expect(run({ ...m, probes: [] })).toEqual([]);
    expect(run({ ...m, instructions: '  ' })).toEqual([]);
    expect(
      paletteItems({ ...m, paletteQuery: 'spellbook' }).filter(
        x => x.section === 'Templates'
      )
    ).toHaveLength(6);
  });

  it('recovers a partial batch, preserves failed reverts and retries failed backup cleanup', async () => {
    const m = sample('diff'),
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
    const untouched = new Map(files);
    const restore = vi
      .spyOn(api, 'revertFileFromBackup')
      .mockImplementation(async (root, _backup, relative) => {
        const path = root + '/' + relative;
        files.set(path, untouched.get(path)!);
      });
    const cleanup = vi
      .spyOn(api, 'deleteBackup')
      .mockRejectedValueOnce(Error('Busy backup'))
      .mockResolvedValue();
    // Accept is all or nothing: one blocked file puts the others back.
    const batch = await complete(native, M.ApplyAllChanges());
    expect(batch.model.review?.changes.map(c => c.status)).toEqual([
      'pending',
      'error',
    ]);
    expect(batch.model.review?.error).toBe(
      'Blocked write Nothing was written.'
    );
    // A failed write leaves the earlier verdict in doubt, so it goes stale.
    expect(sheetState(batch.model)).toBe('Stale');
    show({ ...batch.model, view: 'workspace' })
      .expect(
        Locator.and(
          Locator.className('rw-card-sub'),
          Locator.attr('role', 'alert')
        )
      )
      .toHaveText('Blocked write Nothing was written.');
    expect(batch.model.review?.activeId).toBe(s.changes[1].id);
    expect(batch.toasts).toEqual([
      { title: 'Blocked write Nothing was written.', type: 'error' },
    ]);
    fail = false;
    const fixed = await complete(batch.model, M.ApplyAllChanges());
    expect(fixed.model.review?.changes.map(c => c.status)).toEqual([
      'applied',
      'applied',
    ]);
    expect(sheetState(fixed.model)).toBe('Applied');
    const revert = M.RevertChange({ id: s.changes[0].id });
    restore.mockRejectedValueOnce(Error('Busy file'));
    const failed = await complete(fixed.model, revert);
    expect(failed.model.review?.changes[0].status).toBe('applied');
    expect(failed.model.review?.errorChangeId).toBe(s.changes[0].id);
    expect(sheetState(failed.model)).toBe('Partial');
    const reverted = await complete(failed.model, revert);
    expect(reverted.model.review?.changes[0].status).toBe('pending');
    // One file is still written, so Done needs no confirmation.
    const finish = (model: AppModel) => complete(model, M.FinishReview());
    const blocked = await finish(reverted.model);
    expect(blocked.model.review).toBe(reverted.model.review);
    expect(blocked.model.reviewError).toContain('Busy backup');
    const done = await finish(blocked.model);
    expect(done.model.review).toBeNull();
    expect(transition(done.model, M.FinishReview()).jobs).toHaveLength(0);
    expect(cleanup).toHaveBeenCalledTimes(2);
  });

  it('exports escaped signal evidence and omits an unmeasured age', async () => {
    const m = { ...sample('draft'), view: 'tarot' as const };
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

  it('confirms replacement of a signal task and preserves the draft after cancel', async () => {
    const initial = { ...sample('draft'), view: 'tarot' as const };
    const scene = show(initial);
    scene
      .click('Prepare question')
      .expect(Locator.text('Replace the goal?'))
      .toHaveCount(1)
      .click('Cancel');
    scene.expect(Locator.text('Replace the goal?')).toHaveCount(0);
    scene
      .click('Back to task')
      .expect(Locator.attr('id', 'instructions'))
      .toHaveValue(initial.instructions);
    const next = transition(initial, M.ShuffleTarot()).model;
    const { deal } = await import('./components/TarotView');
    assert.notDeepEqual(
      deal(initial, initial.constellation!)?.poster.cards,
      deal(next, next.constellation!)?.poster.cards
    );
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

  it('keeps hand-picked context ready while the loop packs its own files', () => {
    const manual: AppModel = {
      ...armed(),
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
    // A question needs its files read first.
    expect(
      transition(
        { ...manual, taskMode: 'ask', composerMode: 'qa' },
        M.RunAcpSingle()
      ).jobs
    ).toEqual([]);
  });

  it('computes a mixed folder checkbox with Windows separators for a question', () => {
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
    show({ ...base, taskMode: 'ask', composerMode: 'qa' })
      .expect(mixed)
      .toHaveCount(1);
    // An edit picks its own files: the tree has no checkboxes at all.
    const edit = show(base);
    edit.expect(mixed).toHaveCount(0);
    edit.expect(Locator.attr('role', 'checkbox')).toHaveCount(0);
    edit
      .expect(Locator.text('The harness picks the files when the task runs.'))
      .toHaveCount(1);
  });

  it('does not read remote or desktop tools from the browser palette', () => {
    const m = sample('draft');
    const actions = paletteItems(m)
      .map(x => x.title)
      .join(' ');
    expect(actions).not.toMatch(
      /launcher|Probe|Connect |Run check|Set up agents|Open repository|Grimoire|Cauldron|Spellbook|Tarot|Wizard Duel|Patch Arena|Compare/
    );
    // The removed view is not reachable by any of its old names.
    for (const paletteQuery of ['arena', 'compare', 'duel'])
      expect(
        paletteItems({ ...m, paletteQuery }).map(x => x.title)
      ).not.toContain('Patch Arena');
    expect(paletteItems({ ...m, paletteQuery: 'tarot' })[0].title).toBe(
      'Repository signals'
    );
    expect(paletteItems({ ...m, paletteQuery: 'terminal' })[0].title).toBe(
      'Terminal'
    );
  });
});

describe('Flow clarity', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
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

    const pressed = transition(cold, M.ConnectAgents()).model;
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
      .toHaveText(/Write a goal to run\./);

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

  it('reserves the green check line for a pass on applied files', () => {
    const base = sampleModel({ state: 'diff' });
    const session = base.review!;
    const change = session.changes.find(c => c.id === session.activeId)!;
    const total = session.changes.length;
    const ran = (
      state: 'passed' | 'failed' | 'unknown',
      exitCode: number | null,
      appliedIds: string[]
    ) => ({
      command: 'pnpm test',
      runId: 'check-1',
      state,
      exitCode,
      elapsedMs: 1200,
      appliedIds,
    });
    const cases = [
      {
        check: ran('passed', 0, []),
        applied: false,
        green: 0,
        text: new RegExp(
          'Check passed before applying · pnpm test · 0 of ' +
            total +
            ' files applied'
        ),
      },
      {
        check: ran('passed', 0, [change.id]),
        applied: true,
        green: 1,
        text: new RegExp(
          'Check passed · pnpm test · 1 of ' + total + ' files applied'
        ),
      },
      {
        check: ran('failed', 1, [change.id]),
        applied: true,
        green: 0,
        text: new RegExp(
          'Check failed \\(exit 1\\) · pnpm test · 1 of ' +
            total +
            ' files applied'
        ),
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
      const scene = show({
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
      });
      scene.expect(Locator.className('rw-check-line')).toHaveText(item.text);
      scene
        .expect(
          Locator.and(
            Locator.className('rw-verified'),
            Locator.attr('data-state', 'verified')
          )
        )
        .toHaveCount(item.green);
      scene.expect(Locator.text('Run again', { exact: true })).toHaveCount(1);
    }
  });
});

describe('Task sheet', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  const ready = sampleModel({ state: 'ready' });
  const draft = sampleModel();
  const verdict = ready.review!.harnessVerification!;
  const judged = (patch: Partial<typeof verdict>) => ({
    ...ready,
    review: {
      ...ready.review!,
      harnessVerification: { ...verdict, ...patch },
    },
  });
  const written = (...statuses: ('applied' | 'error')[]) => ({
    ...ready,
    review: {
      ...ready.review!,
      changes: ready.review!.changes.map((c, i) => ({
        ...c,
        status: statuses[i],
      })),
    },
  });
  const states: [SheetState, AppModel, string | RegExp][] = [
    ['Draft', draft, /^Run/],
    ['Running', sampleModel({ state: 'running' }), /Cancel/],
    ['Ready', ready, 'Simulate accept'],
    ['Unchecked', judged({ checked: false }), 'View diff'],
    ['Stale', judged({ stale: true }), 'Check again'],
    ['CheckFailed', judged({ verified: false }), 'View diff'],
    ['Applied', sampleModel({ state: 'applied' }), 'Done'],
    ['Partial', written('applied', 'error'), 'Simulate undo'],
    [
      'NoChange',
      { ...draft, harness: { ...harnessIdle(2), stage: 'empty' } },
      'Edit goal',
    ],
    [
      'Failed',
      {
        ...draft,
        harness: {
          ...harnessIdle(2),
          stage: 'failed',
          diagnostic: 'agent offline',
        },
      },
      'Run again',
    ],
    [
      'Answer',
      {
        ...draft,
        taskMode: 'ask',
        composerMode: 'qa',
        single: { ...draft.single, rawMarkdown: 'It sums the line totals.' },
      },
      'New task',
    ],
  ];

  it.each(states)(
    'shows exactly one primary button in %s',
    (state, model, label) => {
      assert.strictEqual(sheetState(model), state);
      const scene = show(model);
      scene.expect(sheet).toHaveAttribute('data-state', state);
      scene.expect(primary).toHaveCount(1);
      scene.expect(primary).toHaveText(label);
    }
  );

  it('points a held or blocked folder at the task that holds it', () => {
    // Two tasks on one real folder. The first has a staged change.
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
    const owner = transition(
      { ...opened, reviewBusy: true },
      M.ReviewReady({ review: staged().review! })
    ).model;
    assert.strictEqual(sheetState(owner), 'Ready');
    const second = transition(owner, M.NewThread()).model;
    assert.strictEqual(second.threads.length, 2);
    assert.strictEqual(sheetState(second), 'Held');
    const scene = show(second);
    scene.expect(sheet).toHaveAttribute('data-state', 'Held');
    scene
      .expect(Locator.className('rw-held'))
      .toHaveText('Another task is working in this folder.');
    scene.expect(primary).toHaveCount(1);
    scene.expect(primary).toHaveText('Open that task');
    const run = transition(
      { ...second, instructions: 'second change' },
      M.RunAcpSingle()
    );
    assert.isEmpty(run.jobs);
    assert.strictEqual(
      run.toasts[0].title,
      'Another task is working in this folder.'
    );
    // Open that task goes to the holder.
    const holder = second.threads.find(s => s.id !== second.activeThreadId)!;
    const back = transition(second, M.SelectThread({ id: holder.id })).model;
    assert.strictEqual(back.activeThreadId, holder.id);
    show(back).expect(sheet).toHaveAttribute('data-state', 'Ready');
  });

  it('carries no compare, format, attach, turns or auto-verify control in any state', () => {
    const banned = [
      'Compare',
      'Patch Arena',
      'Format',
      'Attach',
      'Turns',
      'Auto-verify',
    ];
    const screens: AppModel[] = [
      ...states.map(([, model]) => model),
      sampleModel({ state: 'diff' }),
      { ...ready, rightRailOpen: true },
      { ...draft, rightRailOpen: true, terminalOpen: true },
      { ...draft, menu: 'change' },
      { ...draft, menu: 'run' },
      { ...draft, menu: 'studio' },
      armed(),
      staged(),
    ];
    for (const model of screens) {
      const scene = show(model);
      for (const word of banned)
        scene.expect(Locator.text(word)).toHaveCount(0);
      // A task is a sheet, not a chat.
      scene.expect(Locator.attr('role', 'log')).toHaveCount(0);
      scene.expect(Locator.className('rw-bubble')).toHaveCount(0);
    }
  });

  it('offers five settings behind Change and one extra way to run', () => {
    const settings = show({ ...armed(), menu: 'change' });
    const rows = Locator.inside(
      Locator.className('rw-set'),
      Locator.className('rw-set-label')
    );
    settings.expect(rows).toHaveCount(3);
    settings
      .expect(Locator.className('rw-set'))
      .toHaveText(
        /Agent.*Model.*Check command.*Reset.*Run the check.*Try again once if the check fails/
      );
    settings
      .expect(
        Locator.inside(
          Locator.className('rw-set'),
          Locator.attr('role', 'switch')
        )
      )
      .toHaveCount(2);
    settings
      .expect(Locator.attr('aria-label', 'Check command'))
      .toHaveValue('pnpm test');
    const more = show({ ...armed(), menu: 'run' });
    more.expect(Locator.text('Ask a question (no edits)')).toHaveCount(1);
    more.expect(Locator.text('Legacy copy and paste')).toHaveCount(0);
    // The switches change the plan, and nothing else.
    const off = transition(armed(), M.ToggleAutoVerify()).model;
    assert.isFalse(off.autoVerify);
    const once = transition(armed(), M.SetMaxTurns({ value: 1 })).model;
    assert.strictEqual(once.maxTurns, 1);
    assert.strictEqual(
      transition(once, M.SetMaxTurns({ value: 2 })).model.maxTurns,
      2
    );
  });

  it('lists what the harness read and what changed, without checkboxes, for an edit', () => {
    const scene = show({ ...ready, rightRailOpen: true });
    const lists = Locator.className('rw-runfiles');
    scene
      .expect(lists)
      .toHaveText(
        new RegExp(
          'Read by the harness.*' +
            SAMPLE_RUN.packed.map(f => f.path.split('/').pop()).join('.*') +
            '.*Changed.*'
        )
      );
    scene
      .expect(Locator.inside(lists, Locator.tag('li')))
      .toHaveCount(SAMPLE_RUN.files_read + SAMPLE_RUN.files_changed);
    scene.expect(Locator.attr('role', 'checkbox')).toHaveCount(0);
    // Closed by default.
    show(ready).expect(lists).toHaveCount(0);
    assert.isFalse(ready.rightRailOpen);
  });
});

describe('Sample honesty', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  const ready = sampleModel({ state: 'ready' });
  const recorded = SAMPLE_RUN.check.command;

  it('labels the recording and keeps the card neutral', () => {
    const scene = show(ready);
    scene
      .expect(Locator.className('rw-sample'))
      .toHaveText('Sample · recorded');
    scene
      .expect(Locator.attr('id', 'outcome-title'))
      .toHaveText('Recorded run: the change passed the check.');
    scene.expect(card).toHaveAttribute('data-tone', 'neutral');
    scene
      .expect(Locator.and(card, Locator.attr('data-tone', 'success')))
      .toHaveCount(0);
    scene
      .expect(Locator.className('rw-facts'))
      .toHaveText(
        new RegExp(
          'Changed.*' +
            SAMPLE_RUN.files_changed +
            ' files.*\\+' +
            SAMPLE_RUN.added +
            ' -' +
            SAMPLE_RUN.removed +
            '.*Check.*' +
            recorded +
            '.*passed \\(recorded\\)'
        )
      );
    scene
      .expect(Locator.className('rw-note'))
      .toHaveText(
        'Sample: nothing is written. The buttons show the next step.'
      );
    for (const label of ['Simulate accept', 'Discard', 'View diff'])
      scene.expect(Locator.text(label, { exact: true })).toHaveCount(1);
    scene.expect(Locator.text('Accept', { exact: true })).toHaveCount(0);
    // The diff states the same recording and offers no check to run.
    const diff = show(sampleModel({ state: 'diff' }));
    diff
      .expect(Locator.className('rw-check-line'))
      .toHaveText(
        'Recorded: the change passed ' +
          recorded +
          ' · Checks run in the desktop app. Nothing ran here.'
      );
    diff.expect(Locator.className('rw-verified')).toHaveCount(0);
    diff.expect(Locator.text('Run check')).toHaveCount(0);
    // After the simulated write the title says it is simulated.
    show(sampleModel({ state: 'applied' }))
      .expect(Locator.attr('id', 'outcome-title'))
      .toHaveText(/^Simulated: /);
  });

  it('runs nothing: Run replays the recording and a check answers plainly', () => {
    const draft = sampleModel();
    assert.strictEqual(draft.instructions, HERO.goal);
    const run = transition(draft, M.RunAcpSingle());
    // No run, no agent, no step in progress: the sheet stays as it is until
    // the recording is on screen.
    assert.isEmpty(run.model.runs);
    assert.isNull(run.model.preparing);
    assert.isNull(run.model.harness);
    assert.strictEqual(sheetState(run.model), 'Draft');
    assert.deepEqual(
      run.jobs.map(job => job.name),
      ['SampleRun']
    );
    const shown = transition(
      run.model,
      M.ReviewReady({ review: ready.review! })
    );
    assert.deepEqual(
      shown.toasts.map(t => [t.title, t.type]),
      [['Sample: recorded result. Nothing ran here.', 'info']]
    );
    assert.strictEqual(sheetState(shown.model), 'Ready');
    // A second Run on the recording, and a rerun, answer the same way.
    for (const message of [M.RunAcpSingle(), M.RunAgain()]) {
      const again = transition(ready, message);
      assert.isEmpty(again.jobs);
      assert.strictEqual(
        again.toasts[0].title,
        'Sample: recorded result. Nothing ran here.'
      );
    }
    const check = transition(ready, M.CheckAgain());
    assert.isEmpty(check.jobs);
    assert.isNull(check.model.checkRun);
    assert.deepEqual(
      check.toasts.map(t => t.title),
      ['Checks run in the desktop app. Nothing ran here.']
    );
    const review = transition(
      sampleModel({ state: 'diff' }),
      M.RunReviewCheck()
    );
    assert.isEmpty(review.jobs);
    assert.deepEqual(
      review.toasts.map(t => t.title),
      ['Checks run in the desktop app. Nothing ran here.']
    );
  });

  it.effect('shows the toast and the recorded result, with no progress', () =>
    Effect.gen(function* () {
      const ipc = vi.spyOn(api, 'hasTauriIpc');
      const play = yield* HtmlPlay.make(App, {});
      const active = Locator.attr('aria-current', 'step');
      yield* play.click(button('Try the sample project'));
      yield* tick();
      ipc.mockClear();
      yield* play.expect(Locator.text('Sample · recorded')).toExist();
      // Back to the goal, then Run.
      yield* play.click(button('Discard'));
      yield* play.click(button('End simulation'));
      yield* tick();
      yield* play.expect(HtmlLocator.label('Goal')).toExist();
      yield* play.click(HtmlLocator.role('button', { name: /^Run/ }));
      yield* play.expect(active).toBeAbsent();
      yield* play
        .expect(Locator.text('Sample: recorded result. Nothing ran here.'))
        .toExist();
      yield* tick();
      yield* play.expect(active).toBeAbsent();
      yield* play
        .expect(Locator.attr('id', 'outcome-title'))
        .toHaveText('Recorded run: the change passed the check.');
      yield* play.click(button('Simulate accept'));
      yield* tick();
      yield* play.click(button('Check again'));
      yield* play
        .expect(
          Locator.text('Checks run in the desktop app. Nothing ran here.')
        )
        .toExist();
      expect(ipc).not.toHaveBeenCalled();
    }).pipe(Effect.provide(TestHost.layer()))
  );

  it('opens the terminal frame without a shell in the browser', () => {
    const scene = show({ ...ready, terminalOpen: true });
    const panel = Locator.className('rw-term');
    scene.expect(panel).toHaveCount(1);
    scene
      .expect(Locator.className('rw-term-note'))
      .toHaveText('The terminal runs in the desktop app.');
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
