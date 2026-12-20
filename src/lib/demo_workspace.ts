import { Schema as S } from 'effect';
import {
  ThemeName,
  ViewMode,
  type AppModel,
  type HarnessVerification,
  type ReviewSessionState,
  type ReviewItems,
} from '../app/types';
import {
  initialModel,
  compareReviewChanges,
  getOperationTargetPath,
  reviewDelta,
  validateReviewItems,
} from '../app/state/domain';
import type {
  FileNode,
  RepoConstellation,
  ReviewChange,
  SummonedFile,
} from '../types';
import { estimateTokens } from './token_estimator';
import { localTree, makeThread, snapshot } from '../app/state/threads';
import { DEMO_ROOT, SAMPLE_NAME } from './demo_sentinel';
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
export function sampleChange(): typeof ReviewItems.Type {
  const items = [];
  const blocks = /^MODIFY[ \t]+([^\n]+)\n```[^\n]*\n([\s\S]*?)^```[ \t]*$/gm;
  for (const block of change.replaceAll('\r\n', '\n').matchAll(blocks)) {
    const filePath = block[1].trim();
    if (!Object.hasOwn(DEMO_FILES, filePath))
      throw Error('The sample change names an unknown file: ' + filePath);
    let content = DEMO_FILES[filePath];
    const hunks =
      /<<<<<<< SEARCH\n([\s\S]*?)=======\n([\s\S]*?)>>>>>>> REPLACE\n?/g;
    for (const [, search, replace] of block[2].matchAll(hunks)) {
      if (!content.includes(search))
        throw Error('The sample change does not match ' + filePath);
      content = content.replace(search, () => replace);
    }
    items.push({
      sourceModel: 'Sample agent',
      operation: {
        type: 'modify' as const,
        filePath,
        content,
        isNewFile: false,
      },
    });
  }
  return items;
}

/** The verdict of the recorded run. The browser replays it and runs nothing. */
export function recordedVerdict(): HarnessVerification {
  return {
    checked: run.check.executed,
    verified: run.check.executed && run.check.exit_code === 0,
    verifyCmd: run.check.command,
    verifyMs: 0,
    turns: run.turns,
    maxTurns: run.max_turns,
    promptTokens: 0,
    skeletonTokensSaved: 0,
    compactOutput: '',
    packed: run.packed,
    settledAt: 0,
  };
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

export function demoGraph(): RepoConstellation {
  const edges = Object.entries(DEMO_FILES).flatMap(([source, text]) =>
    Array.from(text.matchAll(/from '([.][^']+)'/g), match => ({
      source,
      target: new URL(match[1], 'file:///' + source).pathname.slice(1),
      weight: 1,
    }))
  );
  const nodes = Object.entries(DEMO_FILES).map(([path, text], i) => {
    const fanIn = edges.filter(e => e.target === path).length,
      fanOut = edges.filter(e => e.source === path).length;
    const angle = (i * Math.PI) / 4;
    return {
      id: path,
      path: full(path),
      relativePath: path,
      name: path.split('/').pop()!,
      group: path.includes('/') ? path.split('/')[0] : 'root',
      language: path.endsWith('.js')
        ? 'javascript'
        : path.endsWith('.md')
          ? 'markdown'
          : 'json',
      tokens: estimateTokens(text),
      fanIn,
      fanOut,
      x: 500 + 320 * Math.cos(angle),
      y: 300 + 200 * Math.sin(angle),
      archetype: fanIn ? 'hub' : fanOut ? 'leaf' : 'hermit',
    };
  });
  const hub = nodes.reduce((a, b) => (a.fanIn > b.fanIn ? a : b));
  const whale = nodes.reduce((a, b) => (a.tokens > b.tokens ? a : b));
  return {
    nodes,
    edges,
    totalFiles: nodes.length,
    totalEdges: edges.length,
    totalTokens: nodes.reduce((sum, n) => sum + n.tokens, 0),
    mostHauntedFanIn: hub.fanIn,
    mostHauntedHub: hub.id,
    biggestWhale: whale.id,
    biggestWhaleTokens: whale.tokens,
    hermitCount: nodes.filter(n => !n.fanIn && !n.fanOut).length,
  };
}

export function demoDeps(paths: readonly string[]): SummonedFile[] {
  const selected = new Set(paths.map(relative));
  const graph = demoGraph();
  return graph.nodes.flatMap(n => {
    const edge = graph.edges.find(
      e => selected.has(e.source) && e.target === n.id
    );
    return !edge || selected.has(n.id)
      ? []
      : [
          {
            path: n.path,
            relativePath: n.id,
            score: 1,
            hopDistance: 1,
            reason: 'Imported by ' + edge.source,
            estimatedTokens: n.tokens,
            skeletonTokens: skeletonizeDemoFile(n.id).skeletonTokens,
            language: n.language,
          },
        ];
  });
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

export const demoHistory = {
  isGitRepo: false,
  commitsScanned: 0,
  hotspots: [],
  coChangePairs: [],
  forgottenTombs: [],
};
export const demoEvo = {
  enabled: false,
  profile: SAMPLE_NAME,
  counts: {},
  records: [],
};

/** Stages a change over the in-memory sample files. Nothing is written. */
export function stageDemoReview(
  items: typeof ReviewItems.Type,
  verdict: HarnessVerification | null = null
): ReviewSessionState {
  validateReviewItems(items);
  const changes: ReviewChange[] = items.map((item, i) => ({
    ...item,
    id: 'demo-staged-' + (i + 1),
    status: 'pending',
  }));
  changes.sort(compareReviewChanges);
  const originals = changes.map(c => {
    const op = c.operation;
    const text =
      'isNewFile' in op && op.isNewFile
        ? ''
        : readDemoFile(getOperationTargetPath(op));
    if (text === null) throw Error('Sample file unavailable');
    return [c.id, text] as const;
  });
  return {
    origin: 'task',
    backupId: 'demo-backup',
    changes,
    originals,
    activeId: changes[0].id,
    combo: 0,
    sideBySide: true,
    error: null,
    errorChangeId: null,
    harnessVerification: verdict,
  };
}

/**
 * Run in the sample: the recorded result for the recorded goal, or nothing.
 * No progress is faked and no other goal gets a made-up answer.
 */
export function sampleRun(instructions: string): ReviewSessionState | null {
  return instructions.trim() === HERO.goal
    ? stageDemoReview(sampleChange(), recordedVerdict())
    : null;
}

const states = ['draft', 'ready', 'applied', 'diff', 'running'] as const;
type SampleState = (typeof states)[number];
interface DemoUrlOverrides {
  demo: boolean;
  view?: ViewMode;
  state?: SampleState;
  theme?: ThemeName;
  dark?: boolean;
  file?: string;
  lens?: AppModel['lens'];
}
export function parseDemoUrlParams(search: string): DemoUrlOverrides {
  const params = new URLSearchParams(search);
  const view = params.get('view'),
    state = states.find(s => s === params.get('state')),
    theme = params.get('theme'),
    scheme = params.get('scheme'),
    lens = params.get('lens'),
    file = params.get('file');
  // The running fixture is for QA only and never a public capture.
  const allowed = state !== 'running' || params.get('qa') === '1';
  return {
    demo: ['1', 'true'].includes(params.get('demo') ?? ''),
    // Unknown views, including the removed arena, fall back to the task.
    ...(S.is(ViewMode)(view) && view !== 'review' ? { view } : {}),
    ...(state && allowed ? { state } : {}),
    ...(S.is(ThemeName)(theme) ? { theme } : {}),
    ...(scheme === 'light' || scheme === 'dark'
      ? { dark: scheme === 'dark' }
      : {}),
    ...(lens === 'gravity' || lens === 'hotspots' || lens === 'ghosts'
      ? { lens }
      : {}),
    ...(file && Object.hasOwn(DEMO_FILES, file) ? { file } : {}),
  };
}

export function createDemoWorkspacePatch(
  options: Partial<DemoUrlOverrides> = {}
): Partial<AppModel> {
  const { state = 'ready', theme, dark, lens, file } = options;
  const view: ViewMode =
    state === 'diff' ? 'review' : (options.view ?? 'workspace');
  const staged =
    state === 'ready' || state === 'diff' || state === 'applied'
      ? stageDemoReview(sampleChange(), recordedVerdict())
      : null;
  const review =
    staged && state === 'applied'
      ? {
          ...staged,
          changes: staged.changes.map(c => ({
            ...c,
            status: 'applied' as const,
          })),
        }
      : staged;
  const patch: Partial<AppModel> = {
    rootPath: DEMO_ROOT,
    projectRoot: DEMO_ROOT,
    view,
    fileTree: demoTree(),
    files: Object.keys(DEMO_FILES).map(full),
    expanded: ['src', 'test', 'docs'].map(full),
    selectedFilePaths: [],
    skeletonFilePaths: [],
    context: [],
    instructions: HERO.goal,
    composerMode: 'edit',
    taskMode: 'single',
    autoVerify: true,
    verifyCmd: run.check.command,
    maxTurns: run.max_turns,
    constellation: demoGraph(),
    archaeology: demoHistory,
    evo: demoEvo,
    review,
    ...(state === 'running'
      ? {
          // QA fixture: a frozen frame of a run in its check step.
          preparing: 'harness' as const,
          harness: {
            stage: 'verify' as const,
            turn: run.turns,
            maxTurns: run.max_turns,
            files: run.packed.length,
            skeletonFiles: run.packed.filter(f => f.mode === 'skeleton').length,
            packed: run.packed,
            promptTokens: 0,
            skeletonTokensSaved: 0,
            command: run.check.command,
            repairStage: null,
            diagnostic: '',
            verified: null,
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
    ...(lens ? { lens } : {}),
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
      verifyCmd: run.check.command,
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

/** Lines the sample change adds and removes, derived from the fixture. */
export const sampleDelta = () =>
  reviewDelta(stageDemoReview(sampleChange(), recordedVerdict()));

// Browser samples deliberately accept only whole-file edits to known fixtures.
// Real repositories always use the Rust parser and its backup service.
export function sampleResponse(markdown: string, sourceModel: string) {
  const input = markdown.replaceAll('\r\n', '\n').trim();
  const items = [];
  const blocks =
    /^(?:REWRITE|#{1,6})[ \t]+([^\n]+)\n```[^\n]*\n([\s\S]*?)^```[ \t]*$/gm;
  let end = 0;
  for (const match of input.matchAll(blocks)) {
    const filePath = match[1].trim();
    if (
      input.slice(end, match.index).trim() ||
      !Object.hasOwn(DEMO_FILES, filePath)
    )
      throw Error('Use a whole-file response for an existing sample file.');
    items.push({
      sourceModel,
      operation: {
        type: 'modify' as const,
        filePath,
        content: match[2],
        isNewFile: false,
      },
    });
    end = match.index + match[0].length;
  }
  if (input.slice(end).trim() || !items.length)
    throw Error('The sample accepts REWRITE path and a fenced code block.');
  return items;
}
