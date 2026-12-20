import { spawnSync } from 'node:child_process';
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
import { getOperationTargetPath, reviewDelta } from '../app/state/domain';
import {
  createDemoWorkspacePatch,
  DEMO_FILES,
  DEMO_ROOT,
  demoDeps,
  demoGraph,
  parseDemoUrlParams,
  readDemoFile,
  recordedVerdict,
  sampleChange,
  sampleDelta,
  sampleRun,
  SAMPLE_RUN,
  SAMPLE_TASKS,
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
  ...Object.fromEntries(
    sampleChange().map(item => [
      getOperationTargetPath(item.operation),
      item.operation.type === 'modify' ? item.operation.content : '',
    ])
  ),
});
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

  it('shows the counts of the recorded run and derives none of its own', () => {
    const items = sampleChange(),
      delta = sampleDelta(),
      verdict = recordedVerdict();
    expect(items).toHaveLength(SAMPLE_RUN.files_changed);
    expect(delta.addedLines).toBe(SAMPLE_RUN.added);
    expect(delta.removedLines).toBe(SAMPLE_RUN.removed);
    expect(SAMPLE_RUN.packed).toHaveLength(SAMPLE_RUN.files_read);
    for (const file of SAMPLE_RUN.packed)
      expect(Object.hasOwn(DEMO_FILES, file.path)).toBe(true);
    expect(verdict).toMatchObject({
      checked: SAMPLE_RUN.check.executed,
      verified: SAMPLE_RUN.check.exit_code === 0,
      verifyCmd: SAMPLE_RUN.check.command,
      turns: SAMPLE_RUN.turns,
      maxTurns: SAMPLE_RUN.max_turns,
      packed: SAMPLE_RUN.packed,
    });
    const patch = createDemoWorkspacePatch();
    expect(patch.verifyCmd).toBe(SAMPLE_RUN.check.command);
    expect(patch.maxTurns).toBe(SAMPLE_RUN.max_turns);
    expect(reviewDelta(patch.review!)).toEqual(delta);
    expect(patch.review!.harnessVerification).toEqual(verdict);
    // No count is typed into the fixture source.
    const source = readFileSync('src/lib/demo_workspace.ts', 'utf8');
    expect(source).not.toMatch(/files_read\s*[:=]\s*\d|addedLines:\s*[1-9]/);
  });

  it('opens on the task, in Edit mode, with the recorded result staged', () => {
    const patch = createDemoWorkspacePatch();
    expect(patch).toMatchObject({
      rootPath: DEMO_ROOT,
      view: 'workspace',
      taskMode: 'single',
      instructions: SAMPLE_TASKS[0].goal,
      selectedFilePaths: [],
    });
    expect(patch.activeFilePath).toBeUndefined();
    expect(patch.review?.origin).toBe('task');
    expect(patch.review?.changes.every(c => c.status === 'pending')).toBe(true);
    expect(patch.threads?.map(t => t.title)).toEqual(
      SAMPLE_TASKS.map(t => t.title)
    );
    expect(demoGraph().totalEdges).toBeGreaterThan(0);
    expect(demoDeps(['test/cart.test.js']).map(f => f.relativePath)).toEqual([
      'src/cart.js',
    ]);
  });

  it.each([
    ['draft', 'workspace', false, 'pending'],
    ['ready', 'workspace', true, 'pending'],
    ['applied', 'workspace', true, 'applied'],
    ['diff', 'review', true, 'pending'],
  ] as const)('maps state=%s to the %s view', (state, view, staged, status) => {
    const patch = createDemoWorkspacePatch(
      parseDemoUrlParams('?demo=1&state=' + state)
    );
    expect(patch.view).toBe(view);
    expect(!!patch.review).toBe(staged);
    if (staged)
      expect(patch.review!.changes.every(c => c.status === status)).toBe(true);
    expect(patch.preparing ?? null).toBeNull();
  });

  it('keeps the running fixture behind qa=1', () => {
    expect(parseDemoUrlParams('?demo=1&state=running').state).toBeUndefined();
    const qa = parseDemoUrlParams('?demo=1&state=running&qa=1');
    expect(qa.state).toBe('running');
    const patch = createDemoWorkspacePatch(qa);
    expect(patch).toMatchObject({
      preparing: 'harness',
      review: null,
      harness: { stage: 'verify', command: SAMPLE_RUN.check.command },
    });
    // A frozen frame: no live run that a subscription could drive.
    expect(patch.runs ?? []).toEqual([]);
  });

  it.each([
    '?demo=1&view=arena',
    '?demo=1&compare=src/cart.js',
    '?demo=1&view=arena&compare=src/cart.js&file=__proto__',
    '?demo=1&view=review',
    '?demo=1&state=compare',
  ])('drops the removed compare parameters in %s', search => {
    const options = parseDemoUrlParams(search);
    expect(options).toEqual({ demo: true });
    const patch = createDemoWorkspacePatch(options);
    expect(patch.view).toBe('workspace');
    expect(patch.taskMode).toBe('single');
    expect(patch).not.toHaveProperty('arenaComparePath');
    expect(patch).not.toHaveProperty('submittedComparison');
    expect(patch.activeFilePath).toBeUndefined();
  });

  it('replays the recording only for the recorded goal', () => {
    expect(sampleRun(SAMPLE_TASKS[0].goal)?.changes).toHaveLength(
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
