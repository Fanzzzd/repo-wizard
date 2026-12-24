import recording from '../../samples/shop-app/demo_task.json';
import type { TrialTask, TaskStep } from '../types';
import { Schema as S } from 'effect';
import {
  ThemeName,
  type AppModel,
  type ReviewSessionState,
  type Run,
} from '../app/types';
import { idle, initialModel } from '../app/state/domain';
import {
  appliedLocally,
  totalStat,
  verdictIds,
  verdictSentence,
} from '../app/state/trial';
import type {
  CheckClass,
  FileNode,
  SummonedFile,
  TrialFile,
  TrialReceipt,
  VerdictId,
} from '../types';
import { estimateTokens } from './token_estimator';
import { localTree, makeThread, snapshot } from '../app/state/threads';
import { DEMO_ROOT, SAMPLE_NAME, SAMPLE_RUN_ID } from './demo_sentinel';
// One source of truth, shared with `rw tui --demo`: the sample project, the
// prepared agent reply, and the run the real binary recorded from them.
import change from '../../samples/shop-app/change.md?raw';
import run from '../../samples/shop-app/run.json';
export { DEMO_ROOT } from './demo_sentinel';

const PROJECT = '../../samples/shop-app/project/';
const full = (path: string) => DEMO_ROOT + '/' + path;
const relative = (path: string) =>
  path.startsWith(DEMO_ROOT + '/') ? path.slice(DEMO_ROOT.length + 1) : path;

export const DEMO_FILES: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(
    import.meta.glob<string>('../../samples/shop-app/project/**/*', {
      query: '?raw',
      import: 'default',
      eager: true,
    })
  )
    .map(([path, text]) => [path.slice(PROJECT.length), text] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
);

/** The recorded run, as the real `rw` binary wrote it. */
export const SAMPLE_RUN = run;
/** The four sample tasks. The first one carries the recorded run. */
export const SAMPLE_TASKS = [
  {
    id: 'sample-discount',
    title: '10% off orders over $100',
    goal: 'Give customers 10% off when their order is over $100.',
  },
  {
    id: 'sample-shipping',
    title: 'Free shipping over $50',
    goal: 'Make shipping free when the order is over $50.',
  },
  {
    id: 'sample-decimals',
    title: 'Show prices with two decimals',
    goal: 'Show every price with two decimals, like $12.50.',
  },
  {
    id: 'sample-empty-cart',
    title: 'Fix total for an empty cart',
    goal: 'Return a total of zero for an empty cart.',
  },
] as const;
const [HERO] = SAMPLE_TASKS;

/**
 * Applies the prepared reply (MODIFY plus SEARCH/REPLACE blocks) to the
 * sample files. Every count on screen derives from this result.
 */
export function sampleFiles(): TrialFile[] {
  const after = new Map<string, string>();
  const blocks = /^MODIFY[ \t]+([^\n]+)\n```[^\n]*\n([\s\S]*?)^```[ \t]*$/gm;
  for (const block of change.replaceAll('\r\n', '\n').matchAll(blocks)) {
    const path = block[1].trim();
    if (!Object.hasOwn(DEMO_FILES, path))
      throw Error('The sample change names an unknown file: ' + path);
    let content = DEMO_FILES[path];
    const hunks =
      /<<<<<<< SEARCH\n([\s\S]*?)=======\n([\s\S]*?)>>>>>>> REPLACE\n?/g;
    for (const [, search, replace] of block[2].matchAll(hunks)) {
      if (!content.includes(search))
        throw Error('The sample change does not match ' + path);
      content = content.replace(search, () => replace);
    }
    after.set(path, content);
  }
  // The recorded receipt fixes the order, as the engine does for a real run.
  return run.operations.map(op => {
    const text = after.get(op.path);
    if (text === undefined)
      throw Error('The recorded run names an unprepared file: ' + op.path);
    return { path: op.path, before: DEMO_FILES[op.path], after: text };
  });
}

/** The receipt of the recorded run. The browser replays it and runs nothing. */
export function sampleReceipt(): TrialReceipt {
  return {
    schema: 'repo-wizard.trial.v1',
    run_id: SAMPLE_RUN_ID,
    verdict_id: 'passed',
    verdict_sentence: verdictSentence('passed'),
    base_commit: null,
    base_fingerprint: 'sample',
    diff_sha256: run.diff_sha256,
    operations: run.operations,
    check_command: run.check.command,
    check_source: run.check_source,
    evidence_class: 'tests',
    exit_code: run.check.exit_code,
    tests_run: run.tests_run,
    setup_command: run.setup_command,
    protected_edits: run.protected_edits,
    tries: run.turns,
    max_tries: run.max_turns,
    agent_timeout_secs: 900,
    check_timeout_secs: 600,
    agent_id: run.agent,
    env: run.env,
    stale_paths: [],
    ignored_omitted: 0,
    refused_reason: null,
    partial: false,
    started_at: 0,
    finished_at: 0,
    rw_version: 'sample',
    prior_verdict: null,
    reason: null,
    check_ran: true,
    // The recording keeps the check's facts, not its text.
    check_output: '',
    green: true,
    applied: false,
    apply_status: 'not_applied',
    apply_error: null,
    recovery_backups: [],
  };
}

const FAILED_OUTPUT = [
  'not ok 2 - cartTotal applies the discount',
  '  expected: 9000',
  '  actual: 10000',
  '',
  '# tests ' + run.tests_run,
  '# pass ' + (run.tests_run - 1),
  '# fail 1',
  '',
].join('\n');

/**
 * One typed receipt per verdict, for the state gallery. `passed` is the
 * recorded run. The others are examples: they change only the fields that
 * verdict is made of, word their sentence the way the engine does, and are
 * labelled as examples on screen.
 */
export function verdictFixture(id: VerdictId): ReviewSessionState {
  const base = sampleReceipt(),
    files = sampleFiles();
  const made = (
    facts: Partial<TrialReceipt>,
    kept: readonly TrialFile[] = files
  ): ReviewSessionState => {
    const receipt: TrialReceipt = {
      ...base,
      run_id: 'sample-' + id,
      verdict_id: id,
      green: false,
      ...facts,
    };
    return {
      receipt: {
        ...receipt,
        verdict_sentence: verdictSentence(id, {
          reason: receipt.reason ?? receipt.refused_reason ?? '',
          protected: receipt.protected_edits,
          stale: receipt.stale_paths,
          count: receipt.operations.length,
          class: receipt.evidence_class,
          partial: receipt.partial,
        }),
      },
      files: kept,
      activeId: kept[0]?.path ?? '',
      sideBySide: false,
      error: null,
      answer: '',
      sample: true,
    };
  };
  const none = {
    check_ran: false,
    check_command: null,
    check_source: 'none',
    evidence_class: 'none' as CheckClass,
    exit_code: null,
    tests_run: null,
    check_output: '',
  };
  const empty = { ...none, operations: [], diff_sha256: '', tries: 1 };
  switch (id) {
    case 'passed':
      return made({ run_id: base.run_id, green: true });
    case 'passed_protected':
      return made({ protected_edits: ['package.json'] });
    case 'no_tests_ran':
      return made({ tests_run: 0, check_output: '# tests 0\n# pass 0\n' });
    case 'non_test_check':
      return made({
        check_command: 'npx tsc --noEmit',
        evidence_class: 'type_check',
        tests_run: null,
        check_output: '',
      });
    case 'not_checked':
      return made(none);
    case 'check_failed':
      return made({
        exit_code: 1,
        tries: 2,
        check_output: FAILED_OUTPUT,
      });
    case 'check_not_run':
      return made({
        exit_code: null,
        tests_run: null,
        evidence_class: 'none',
        check_output: 'sh: npm: command not found\n',
        reason: 'The check command was not found.',
      });
    case 'stale':
      return made({ stale_paths: ['src/cart.js'] });
    case 'no_change':
      return made(empty, []);
    case 'run_stopped':
      return made({ ...empty, reason: 'You stopped the run.' }, []);
    case 'refused':
      return made({
        ...none,
        tries: 1,
        reason: 'It replaces src/cart.js with a symlink.',
        refused_reason: 'It replaces src/cart.js with a symlink.',
      });
    case 'applied': {
      const session = verdictFixture('passed');
      return { ...session, receipt: appliedLocally(session.receipt, null) };
    }
  }
}

export function readDemoFile(path: string) {
  const key = relative(path);
  return Object.hasOwn(DEMO_FILES, key) ? DEMO_FILES[key] : null;
}
export function skeletonizeDemoFile(path: string) {
  const content = readDemoFile(path);
  if (content === null) throw Error('Sample file unavailable');
  const outline = content
    .split('\n')
    .filter(line => /^(import |export |test\(|#)/.test(line));
  const skeleton = outline.length ? outline.join('\n') + '\n' : content;
  return {
    skeleton,
    originalTokens: estimateTokens(content),
    skeletonTokens: estimateTokens(skeleton),
  };
}

export function demoTree() {
  const root: FileNode = {
    name: SAMPLE_NAME,
    path: DEMO_ROOT,
    isDirectory: true,
    children: [],
  };
  for (const path of Object.keys(DEMO_FILES)) {
    let node = root;
    const parts = path.split('/');
    for (const [i, name] of parts.entries()) {
      const isDirectory = i < parts.length - 1;
      let child: FileNode | undefined = node.children?.find(
        c => c.name === name
      );
      if (!child) {
        child = {
          name,
          path: node.path + '/' + name,
          isDirectory,
          ...(isDirectory ? { children: [] } : {}),
        };
        node.children!.push(child);
      }
      node = child;
    }
  }
  root.children?.sort(
    (a, b) =>
      Number(b.isDirectory) - Number(a.isDirectory) ||
      a.name.localeCompare(b.name)
  );
  return root;
}

/** Files the selected sample files import, for the legacy file picker. */
export function demoDeps(paths: readonly string[]): SummonedFile[] {
  const selected = new Set(paths.map(relative));
  const found = new Map<string, string>();
  for (const source of selected)
    for (const match of (DEMO_FILES[source] ?? '').matchAll(
      /from '([.][^']+)'/g
    )) {
      const target = new URL(match[1], 'file:///' + source).pathname.slice(1);
      if (Object.hasOwn(DEMO_FILES, target) && !selected.has(target))
        if (!found.has(target)) found.set(target, source);
    }
  return [...found].map(([path, source]) => ({
    path: full(path),
    relativePath: path,
    score: 1,
    hopDistance: 1,
    reason: 'Imported by ' + source,
    estimatedTokens: estimateTokens(DEMO_FILES[path]),
    skeletonTokens: skeletonizeDemoFile(path).skeletonTokens,
    language: path.endsWith('.js') ? 'javascript' : 'json',
  }));
}

export function demoContext(prompt: string) {
  const terms = [...new Set(prompt.toLowerCase().match(/[a-z0-9]+/g) ?? [])];
  const matches = Object.entries(DEMO_FILES)
    .map(([path, content]) => {
      const body = (path + ' ' + content).toLowerCase();
      return {
        path,
        terms: terms.filter(term => term.length > 2 && body.includes(term)),
      };
    })
    .filter(m => m.terms.length)
    .sort((a, b) => b.terms.length - a.terms.length);
  return {
    full: matches.slice(0, 3).map(m => full(m.path)),
    skeleton: matches.slice(3, 5).map(m => full(m.path)),
    terms: [...new Set(matches.flatMap(m => m.terms))],
  };
}

/**
 * Run in the sample: the recorded result for the recorded goal, or nothing.
 * No progress is faked and no other goal gets a made-up answer.
 */
export function sampleRun(instructions: string): ReviewSessionState | null {
  return instructions.trim() === HERO.goal ? verdictFixture('passed') : null;
}

/** Lines the recorded change adds and removes, derived from the fixture. */
export const sampleDelta = () => totalStat(sampleFiles());

/** Every state of the task sheet, each at its own URL. */
export const galleryStates = [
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
] as const;
export type GalleryState = (typeof galleryStates)[number];
interface DemoUrlOverrides {
  demo: boolean;
  state?: GalleryState;
  theme?: ThemeName;
  dark?: boolean;
  file?: string;
}
export function parseDemoUrlParams(search: string): DemoUrlOverrides {
  const params = new URLSearchParams(search);
  const wanted = params.get('state'),
    // `ready` was the name of the passed result before verdicts had ids.
    state = galleryStates.find(
      s => s === (wanted === 'ready' ? 'passed' : wanted)
    ),
    theme = params.get('theme'),
    scheme = params.get('scheme'),
    file = params.get('file');
  return {
    demo: ['1', 'true'].includes(params.get('demo') ?? ''),
    ...(state ? { state } : {}),
    ...(S.is(ThemeName)(theme) ? { theme } : {}),
    ...(scheme === 'light' || scheme === 'dark'
      ? { dark: scheme === 'dark' }
      : {}),
    ...(file && Object.hasOwn(DEMO_FILES, file) ? { file } : {}),
  };
}

/** The frozen frame of a run in its check step. No subscription drives it. */
const frozenRun = (): Run => ({
  id: 'sample-frozen-run',
  target: 'single',
  rootPath: DEMO_ROOT,
  config: { id: run.agent, name: 'Sample agent', command: '', args: [] },
  modelId: '',
  prompt: HERO.goal,
  mode: 'edit',
  label: 'Sample agent',
  verifyCmd: '',
  setupCommand: '',
  autoVerify: true,
  maxTries: run.max_turns,
  agentTimeoutSecs: 900,
  checkTimeoutSecs: 600,
  promptPermissions: true,
});

export function createDemoWorkspacePatch(
  options: Partial<DemoUrlOverrides> = {}
): Partial<AppModel> {
  const { state = 'passed', theme, dark, file } = options;
  const many = [
    'diff',
    'steps3',
    'followup_running',
    'viewing_earlier',
    'set_aside',
    'applied_continue',
    'draft_pending',
  ].includes(state);
  const recordings = recording.steps.map(
    ({ files, receipt, delta, ask }): ReviewSessionState => ({
      files,
      delta,
      ask,
      receipt: receipt as TrialReceipt,
      activeId: files[0].path,
      sideBySide: false,
      sample: true,
      answer: '',
      error: null,
    })
  );
  const steering = state === 'steering';
  const partial = state === 'partial';
  const running =
    state === 'running' || state === 'followup_running' || steering;
  const count =
    state === 'draft' || state === 'running' || steering
      ? 0
      : state === 'followup_running'
        ? 2
        : many
          ? 3
          : 1;
  const pointer = state === 'set_aside' ? 2 : count;
  const viewing = state === 'viewing_earlier' ? '2' : null;
  const applied =
    state === 'applied_continue' || state === 'applied' || partial;
  let review = !count
    ? null
    : many
      ? recordings[viewing ? 1 : pointer - 1]
      : verdictFixture(partial ? 'passed' : (state as VerdictId));
  if (!many && review && !applied) {
    recordings[0] = { ...review, ask: HERO.goal, delta: review.files };
  }
  if (state === 'applied_continue' && review)
    review = { ...review, receipt: appliedLocally(review.receipt, null) };
  if (partial && review) {
    const files = review.files.slice(0, 1);
    review = {
      ...review,
      files,
      activeId: files[0].path,
      receipt: appliedLocally(review.receipt, [files[0].path]),
    };
  }
  const steps = recording.steps
    .slice(0, count)
    .map(({ ask, delta, receipt }, i): TaskStep => {
      const r =
        !many && review && !applied
          ? review.receipt
          : (receipt as TrialReceipt);
      return {
        id: String(i + 1),
        ordinal: i + 1,
        parent: i ? String(i) : null,
        epoch: 0,
        ask,
        amendments: [],
        bundle_id: r.run_id,
        diff_sha256: r.diff_sha256,
        verdict_at_publish: r.verdict_id,
        touched: delta,
        state: 'published',
        omitted: 0,
        replayed: [],
      };
    });
  const active = steering
    ? {
        step_id: '1',
        run_id: frozenRun().id,
        generation: 1,
        checking: false,
        amendments: ['Keep the discount in cents.'],
      }
    : null;
  if (active)
    steps.push({
      id: active.step_id,
      ordinal: 1,
      parent: null,
      epoch: 0,
      ask: HERO.goal,
      amendments: active.amendments,
      bundle_id: active.run_id,
      diff_sha256: '',
      verdict_at_publish: 'run_stopped',
      touched: [],
      state: 'running',
      omitted: 0,
      replayed: [],
    });
  const failed = ['no_change', 'refused', 'run_stopped'].includes(state);
  if (failed) steps[0].state = 'failed';
  const task: TrialTask = {
    id: HERO.id,
    root: DEMO_ROOT,
    generation: steps.length,
    next_ordinal: steps.length + 1,
    steps,
    pointer: count && !applied && !failed ? String(pointer) : null,
    redo: state === 'set_aside' ? ['3'] : [],
    folder_line: {
      epoch: applied ? 1 : 0,
      context_head: applied && !partial ? String(count) : null,
      at: applied ? recording.steps[count - 1].receipt.finished_at : null,
      file_count: applied ? review!.files.length : 0,
      write_id: applied ? 'demo-write' : null,
    },
    writes: applied
      ? [{ id: 'demo-write', step_id: String(count), partial }]
      : [],
    last_attempt: failed
      ? {
          verdict_id: review!.receipt.verdict_id,
          ask: HERO.goal,
          run_id: review!.receipt.run_id,
          reason: review!.receipt.reason,
        }
      : null,
  };
  const patch: Partial<AppModel> = {
    rootPath: DEMO_ROOT,
    projectRoot: DEMO_ROOT,
    view: state === 'diff' ? 'review' : 'workspace',
    fileTree: demoTree(),
    files: Object.keys(DEMO_FILES).map(full),
    expanded: ['src', 'test', 'docs'].map(full),
    selectedFilePaths: [],
    skeletonFilePaths: [],
    context: [],
    instructions:
      state === 'draft' || state === 'no_change' || state === 'refused'
        ? HERO.goal
        : steering
          ? 'Add a test for rounding.'
          : state === 'draft_pending'
            ? 'Add a test for a mixed cart.'
            : '',
    task,
    recordings,
    viewing,
    storedReview: viewing ? recordings[2] : null,
    marks: Object.fromEntries(
      recordings.map((s, i) => [String(i + 1), s.receipt.verdict_sentence])
    ),
    composerMode: 'edit',
    taskMode: 'single',
    autoVerify: true,
    verifyCmd: '',
    maxTurns: run.max_turns,
    detected: { command: run.check.command, class: 'tests' },
    review,
    ...(running
      ? {
          activeStep: active,
          runs: [{ ...frozenRun(), prompt: recording.steps[count].ask }],
          harness: {
            steps: [
              'Preparing a private copy.',
              'Agent attempt ' + run.turns + '.',
              ...(steering ? [] : ['Check in a fresh copy.']),
            ],
            pinned: { command: run.check.command, class: 'tests' as const },
            permissions: [],
            checking: !steering,
          },
          single: {
            ...idle,
            streamStatus: steering
              ? 'Restarted from the clean parent.'
              : 'Check in a fresh copy.',
          },
        }
      : {}),
    ...(file && Object.hasOwn(DEMO_FILES, file)
      ? {
          activeFilePath: full(file),
          content: DEMO_FILES[file],
          fileLoading: false,
        }
      : {}),
    ...(theme ? { theme } : {}),
    ...(dark !== undefined ? { dark } : {}),
  };
  const sample = { ...initialModel(), ...patch };
  const main = localTree(DEMO_ROOT);
  const shipping = localTree(
    full('worktrees/free-shipping'),
    'wt/free-shipping',
    true
  );
  const [, second, third, fourth] = SAMPLE_TASKS;
  const hero = makeThread(sample, main, HERO.title, HERO.id);
  function draft(task: (typeof SAMPLE_TASKS)[number], tree: typeof main) {
    const model = {
      ...initialModel(),
      rootPath: DEMO_ROOT,
      projectRoot: DEMO_ROOT,
      expanded: sample.expanded,
      autoVerify: true,
      verifyCmd: '',
      instructions: task.goal,
    };
    return snapshot(model, makeThread(model, tree, task.title, task.id));
  }
  const done = (
    task: (typeof SAMPLE_TASKS)[number],
    touchedFiles: string[],
    addedLines: number,
    removedLines: number
  ) => {
    const thread = draft(task, main);
    return {
      ...thread,
      rounds: [
        {
          ...thread.rounds[0],
          status: 'applied' as const,
          summary: 'Applied ' + touchedFiles.length + ' file',
          touchedFiles,
          addedLines,
          removedLines,
        },
      ],
    };
  };
  const now = Date.now();
  return {
    ...patch,
    worktrees: [main, shipping],
    activeThreadId: hero.id,
    threads: [
      snapshot(sample, hero),
      {
        ...draft(second, shipping),
        createdAt: now - 120000,
        updatedAt: now - 120000,
      },
      {
        ...done(third, ['src/format.js'], 1, 1),
        createdAt: now - 7200000,
        updatedAt: now - 3600000,
      },
      {
        ...done(fourth, ['src/cart.js'], 1, 1),
        createdAt: now - 14400000,
        updatedAt: now - 10800000,
        settled: true,
      },
    ],
  };
}
