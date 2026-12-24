import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { totalStat, verdictIds, verdictSentence } from '../app/state/trial';
import { SAMPLE_RUN_ID } from './demo_sentinel';
import {
  createDemoWorkspacePatch,
  DEMO_FILES,
  DEMO_ROOT,
  demoDeps,
  galleryStates,
  parseDemoUrlParams,
  readDemoFile,
  sampleDelta,
  sampleFiles,
  sampleReceipt,
  sampleRun,
  SAMPLE_RUN,
  SAMPLE_TASKS,
  verdictFixture,
} from './demo_workspace';

const work = mkdtempSync(join(tmpdir(), 'rw-shop-app-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));

/** Writes the sample to disk and runs its own `npm test` command with Node. */
function check(name: string, files: Readonly<Record<string, string>>) {
  const root = join(work, name);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const script = JSON.parse(files['package.json']).scripts.test as string;
  expect(script).toBe('node --test');
  return spawnSync(process.execPath, ['--test'], {
    cwd: root,
    encoding: 'utf8',
  });
}
const changed = () => ({
  ...DEMO_FILES,
  ...Object.fromEntries(sampleFiles().map(f => [f.path, f.after ?? ''])),
});
const sha256 = (text: string) =>
  createHash('sha256').update(text).digest('hex');
function listed(dir: string, base = dir): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory()
      ? listed(path, base)
      : [path.slice(base.length + 1)];
  });
}

describe('shop-app', () => {
  it('ships the files of samples/shop-app byte for byte', () => {
    const root = 'samples/shop-app/project';
    expect(Object.keys(DEMO_FILES)).toEqual(listed(root).sort());
    for (const [path, text] of Object.entries(DEMO_FILES))
      expect(text).toBe(readFileSync(join(root, path), 'utf8'));
    expect(readDemoFile('constructor')).toBeNull();
    expect(readDemoFile('__proto__')).toBeNull();
  });

  it('fails the discount test before the change and passes after it', () => {
    const before = check('before', DEMO_FILES);
    expect(before.status, before.stdout + before.stderr).toBe(1);
    expect(before.stdout + before.stderr).toMatch(/discounts\.test\.js|10%/);
    const after = check('after', changed());
    expect(after.status, after.stdout + after.stderr).toBe(0);
  });

  it('shows the facts of the recorded run and derives none of its own', () => {
    const files = sampleFiles(),
      delta = sampleDelta(),
      receipt = sampleReceipt();
    expect(files).toHaveLength(SAMPLE_RUN.files_changed);
    expect(delta).toEqual({
      added: SAMPLE_RUN.added,
      removed: SAMPLE_RUN.removed,
    });
    // The file text on screen hashes to what the recorded receipt names.
    for (const [i, op] of SAMPLE_RUN.operations.entries()) {
      expect(files[i].path).toBe(op.path);
      expect(sha256(files[i].before ?? '')).toBe(op.before_sha256);
      expect(sha256(files[i].after ?? '')).toBe(op.after_sha256);
    }
    expect(receipt).toMatchObject({
      run_id: SAMPLE_RUN_ID,
      verdict_id: SAMPLE_RUN.verdict_id,
      verdict_sentence: 'The check passed in a fresh copy.',
      green: true,
      check_command: SAMPLE_RUN.check.command,
      exit_code: SAMPLE_RUN.check.exit_code,
      tests_run: SAMPLE_RUN.tests_run,
      tries: SAMPLE_RUN.turns,
      max_tries: SAMPLE_RUN.max_turns,
      diff_sha256: SAMPLE_RUN.diff_sha256,
      operations: SAMPLE_RUN.operations,
      // The recording keeps the facts of the check, not its text.
      check_output: '',
    });
    const patch = createDemoWorkspacePatch();
    expect(patch.detected).toEqual({
      command: SAMPLE_RUN.check.command,
      class: 'tests',
    });
    expect(patch.maxTurns).toBe(SAMPLE_RUN.max_turns);
    expect(totalStat(patch.review!.files)).toEqual(delta);
    expect(patch.review!.receipt).toEqual(receipt);
    // No count is typed into the fixture source.
    const source = readFileSync('src/lib/demo_workspace.ts', 'utf8');
    expect(source).not.toMatch(/files_read\s*[:=]\s*\d|tests_run:\s*[1-9]/);
  });

  it('opens on the task, in Edit mode, with the recorded result on the card', () => {
    const patch = createDemoWorkspacePatch();
    expect(patch).toMatchObject({
      rootPath: DEMO_ROOT,
      view: 'workspace',
      taskMode: 'single',
      instructions: '',
      selectedFilePaths: [],
    });
    expect(patch.activeFilePath).toBeUndefined();
    expect(patch.review).toMatchObject({
      sample: true,
      receipt: { verdict_id: 'passed', run_id: SAMPLE_RUN_ID },
    });
    expect(patch.threads?.map(t => t.title)).toEqual(
      SAMPLE_TASKS.map(t => t.title)
    );
    expect(demoDeps(['test/cart.test.js']).map(f => f.relativePath)).toEqual([
      'src/cart.js',
    ]);
  });

  it('gives every sheet state its own URL', () => {
    expect(galleryStates).toEqual([
      'draft',
      'running',
      ...verdictIds,
      'diff',
      'steps3',
      'followup_running',
      'viewing_earlier',
      'set_aside',
      'applied_continue',
      'draft_pending',
      'partial',
      'steering',
    ]);
    for (const state of galleryStates) {
      const options = parseDemoUrlParams('?demo=1&state=' + state);
      expect(options).toEqual({ demo: true, state });
      const patch = createDemoWorkspacePatch(options);
      expect(patch.view).toBe(state === 'diff' ? 'review' : 'workspace');
      expect(patch.preparing ?? null).toBeNull();
      if (state === 'draft') expect(patch.review).toBeNull();
      else if (state === 'steering') {
        expect(patch.review).toBeNull();
        expect(patch.activeStep?.amendments).toEqual([
          'Keep the discount in cents.',
        ]);
        expect(patch.task?.steps[0].state).toBe('running');
        expect(patch.instructions).toBeTruthy();
      } else if (state === 'partial') {
        expect(patch.review?.receipt).toMatchObject({
          partial: true,
          green: false,
          verdict_id: 'applied',
        });
        expect(patch.review?.files).toHaveLength(1);
        expect(patch.task?.writes[0].partial).toBe(true);
      } else if (state === 'running') {
        expect(patch.review).toBeNull();
        expect(patch.runs).toHaveLength(1);
        expect(patch.harness).toMatchObject({
          checking: true,
          pinned: { command: SAMPLE_RUN.check.command },
        });
      } else
        expect(patch.review?.receipt.verdict_id).toBe(
          state === 'applied_continue'
            ? 'applied'
            : verdictIds.some(id => id === state)
              ? state
              : 'passed'
        );
    }
    // The old name of the passed result still opens it.
    expect(parseDemoUrlParams('?demo=1&state=ready').state).toBe('passed');
    // The URL is the only switch: no extra flag unlocks a state.
    expect(parseDemoUrlParams('?demo=1&state=running&qa=1').state).toBe(
      'running'
    );
  });

  it('words every verdict fixture the way the engine does, and marks only the recording as recorded', () => {
    for (const id of verdictIds) {
      const { receipt, sample, files } = verdictFixture(id);
      expect(sample, id).toBe(true);
      expect(receipt.verdict_id).toBe(id);
      expect(receipt.verdict_sentence).toBe(
        verdictSentence(id, {
          reason: receipt.reason ?? receipt.refused_reason ?? '',
          protected: receipt.protected_edits,
          stale: receipt.stale_paths,
          count: receipt.operations.length,
          class: receipt.evidence_class,
          partial: receipt.partial,
        })
      );
      expect(receipt.verdict_sentence).not.toMatch(/undefined|null|\s$/);
      // Only the passed check, and the change applied from it, are green.
      expect(receipt.green, id).toBe(id === 'passed' || id === 'applied');
      expect(receipt.run_id === SAMPLE_RUN_ID, id).toBe(
        id === 'passed' || id === 'applied'
      );
      expect(files.length, id).toBe(receipt.operations.length);
    }
    expect(verdictFixture('passed_protected').receipt.protected_edits).toEqual([
      'package.json',
    ]);
    expect(verdictFixture('stale').receipt.stale_paths).toEqual([
      'src/cart.js',
    ]);
    expect(verdictFixture('non_test_check').receipt.evidence_class).toBe(
      'type_check'
    );
    expect(verdictFixture('refused').receipt.refused_reason).toBeTruthy();
    expect(verdictFixture('applied').receipt.prior_verdict).toBe('passed');
  });

  it.each([
    '?demo=1&view=arena',
    '?demo=1&compare=src/cart.js',
    '?demo=1&view=arena&compare=src/cart.js&file=__proto__',
    '?demo=1&view=review',
    '?demo=1&state=compare',
    '?demo=1&state=constellation',
  ])('drops the removed view parameters in %s', search => {
    const options = parseDemoUrlParams(search);
    expect(options).toEqual({ demo: true });
    const patch = createDemoWorkspacePatch(options);
    expect(patch.view).toBe('workspace');
    expect(patch.taskMode).toBe('single');
    expect(patch.activeFilePath).toBeUndefined();
  });

  it('shows the recording only for the recorded goal', () => {
    expect(sampleRun(SAMPLE_TASKS[0].goal)?.files).toHaveLength(
      SAMPLE_RUN.files_changed
    );
    expect(sampleRun('  ' + SAMPLE_TASKS[0].goal + '\n')).not.toBeNull();
    expect(sampleRun('Rewrite the cart in Rust.')).toBeNull();
    expect(sampleRun('')).toBeNull();
  });

  it('names no part of the retired sample', () => {
    const texts = [
      readFileSync('src/lib/demo_workspace.ts', 'utf8'),
      JSON.stringify(createDemoWorkspacePatch()),
      ...Object.values(DEMO_FILES),
    ];
    const old = new RegExp(['out', 'box|deliver\\.js'].join(''), 'i');
    for (const text of texts) expect(text).not.toMatch(old);
  });
});
