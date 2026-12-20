import { Schema as S } from 'effect';
import {
  ThemeName,
  ViewMode,
  type AppModel,
  type ReviewSessionState,
  type ReviewItems,
  type Slot,
  type SubmittedComparison,
} from '../app/types';
import {
  contestant,
  initialModel,
  compareReviewChanges,
  getOperationTargetPath,
  mergedOperations,
  validateReviewItems,
} from '../app/state/domain';
import type {
  ArenaAnalysis,
  FileNode,
  RepoConstellation,
  ReviewChange,
  SummonedFile,
} from '../types';
import { estimateTokens } from './token_estimator';
import { localTree, makeThread, snapshot } from '../app/state/threads';
import { DEMO_ROOT } from './demo_sentinel';
export { DEMO_ROOT, isDemoPath } from './demo_sentinel';

const taskText =
  'Retry a webhook once on 504. Reuse the idempotency key on retries and queue redelivery. Keep 503 handling. Add a test.';
const deliver = 'src/deliver.js',
  retry = 'src/retry.js',
  test = 'test/deliver.test.js';
const targets = [deliver, test, retry];
const adr = 'evo/decisions/ADR-004-idempotency.md';
const full = (path: string) => DEMO_ROOT + '/' + path;
const relative = (path: string) =>
  path.startsWith(DEMO_ROOT + '/') ? path.slice(DEMO_ROOT.length + 1) : path;
export const DEMO_FILES: Readonly<Record<string, string>> = {
  'package.json':
    '{"name":"outbox","private":true,"type":"module","scripts":{"test":"node --test"}}\n',
  'README.md': `# outbox

Run node --test with Node 22 or later. The sender retries a 503 once.
A gateway timeout can arrive after the receiver has already acted.
The receiver deduplicates by endpoint and Idempotency-Key.
Each event ID names one immutable event, including on queue redelivery.
`,
  [deliver]: `import { shouldRetry } from './retry.js';

export async function deliver(event, post) {
  const body = JSON.stringify(event);

  for (let attempt = 1; ; attempt++) {
    const response = await post({
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': crypto.randomUUID(),
      },
      body,
    });

    if (response.ok) return response;
    if (!shouldRetry(response.status, attempt)) {
      throw new Error(\`HTTP \${response.status}\`);
    }
  }
}
`,
  [retry]: `export function shouldRetry(status, attempt) {
  return attempt < 2 && status === 503;
}
`,
  [test]: `import test from 'node:test';
import assert from 'node:assert/strict';
import { deliver } from '../src/deliver.js';

const event = {
  id: 'evt_41', type: 'order.sent',
};

test('rejects a bad request', async () => {
  const post = async () =>
    new Response(null, { status: 400 });
  await assert.rejects(
    deliver(event, post), /HTTP 400/
  );
});
`,
  'test/retry.test.js': `import test from 'node:test';
import assert from 'node:assert/strict';
import { shouldRetry } from '../src/retry.js';

test('retries 503 only once', () => {
  assert.equal(shouldRetry(503, 1), true);
  assert.equal(shouldRetry(503, 2), false);
});

test('never retries 400', () => {
  assert.equal(shouldRetry(400, 1), false);
});
`,
  'docs/delivery.md': `# Queue redelivery

A worker can stop before acknowledging a delivery. The queue can send
the same event to a new worker. Reuse the original event ID as the key.
Test this by calling deliver twice with copies of the same event.
`,
  [adr]: `# ADR-004 · Idempotency keys

Accepted. Scope keys by endpoint. One event ID always identifies the
same payload. A fresh UUID per deliver call cannot survive redelivery.
`,
};

const tests = {
  A: `test('retries a gateway timeout', async () => {
  const codes = [504, 204];
  const post = async () =>
    new Response(null, {
      status: codes.shift() ?? 400,
    });
  const result = await deliver(event, post);
  assert.equal(result.status, 204);
});
`,
  B: `test('reuses the key after a 504', async () => {
  const keys = [];
  const post = async ({ headers }) => {
    keys.push(headers['Idempotency-Key']);
    const status =
      keys.length === 1 ? 504 : 204;
    return new Response(null, { status });
  };
  await deliver(event, post);
  assert.equal(keys.length, 2);
  assert.ok(keys[0]);
  assert.equal(keys[1], keys[0]);
});
`,
};

function replaceOnce(text: string, match: string, replacement: string) {
  const parts = text.split(match);
  if (parts.length !== 2)
    throw Error('Expected exactly one occurrence of ' + match);
  return parts.join(replacement);
}

function proposal(slot: keyof typeof tests) {
  const key = slot === 'A' ? 'event.id' : 'crypto.randomUUID()';
  const sender = replaceOnce(
    replaceOnce(
      DEMO_FILES[deliver],
      "'Idempotency-Key': crypto.randomUUID(),",
      "'Idempotency-Key': key,"
    ),
    '  for (let attempt',
    '  const key = ' + key + ';\n\n  for (let attempt'
  );
  const policy = replaceOnce(
    DEMO_FILES[retry],
    'status === 503',
    '[503, 504].includes(status)'
  );
  const content = [sender, DEMO_FILES[test] + '\n' + tests[slot], policy];
  const operations = targets.map((filePath, i) => ({
    type: 'modify' as const,
    filePath,
    isNewFile: false,
    content: content[i],
  }));
  const appended = (text: string) => text.split('\n').length - 1;
  const totalRemovedLines = 2; // The request header and the retry condition.
  const analysis: ArenaAnalysis = {
    operations,
    fileCount: operations.length,
    totalRemovedLines,
    totalAddedLines:
      totalRemovedLines +
      operations.reduce(
        (sum, op) =>
          sum + appended(op.content) - appended(DEMO_FILES[op.filePath]),
        0
      ),
    avgConfidence: 0,
    fuzzyHunkFiles: 0,
    errors: [],
    warnings: [],
  };
  return {
    ...contestant(slot, 'Proposal ' + slot),
    analysis,
    rawMarkdown: operations
      .map(op => '## ' + op.filePath + '\n```js\n' + op.content + '```\n')
      .join('\n'),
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
    name: 'outbox',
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
  enabled: true,
  profile: 'outbox',
  counts: { decision: 1 },
  records: [
    {
      id: 'ADR-004',
      kind: 'decision',
      title: 'Idempotency keys',
      status: 'Accepted',
      relativePath: adr,
    },
  ],
};

export function stageDemoReview(
  items: typeof ReviewItems.Type,
  comparisonGeneration: number | null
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
    origin: comparisonGeneration === null ? 'task' : 'compare',
    comparisonGeneration,
    backupId: 'demo-backup',
    changes,
    originals,
    activeId: changes[0].id,
    combo: 0,
    sideBySide: true,
    error: null,
    errorChangeId: null,
  };
}

const aliases = new Map([
  ['src-tauri/src/harness.rs', deliver],
  ['src/app/state/turns.ts', test],
]);
function comparePath(path: string) {
  const resolved = aliases.get(path) ?? path;
  return targets.includes(resolved) ? resolved : deliver;
}
export interface DemoUrlOverrides {
  demo: boolean;
  view?: ViewMode;
  theme?: ThemeName;
  dark?: boolean;
  file?: string;
  lens?: AppModel['lens'];
  compare?: string;
}
export function parseDemoUrlParams(search: string): DemoUrlOverrides {
  const params = new URLSearchParams(search);
  const view = params.get('view'),
    theme = params.get('theme'),
    scheme = params.get('scheme'),
    lens = params.get('lens'),
    file = params.get('file'),
    compare = params.get('compare');
  return {
    demo: ['1', 'true'].includes(params.get('demo') ?? ''),
    ...(S.is(ViewMode)(view) ? { view } : {}),
    ...(S.is(ThemeName)(theme) ? { theme } : {}),
    ...(scheme === 'light' || scheme === 'dark'
      ? { dark: scheme === 'dark' }
      : {}),
    ...(lens === 'gravity' || lens === 'hotspots' || lens === 'ghosts'
      ? { lens }
      : {}),
    ...(file && Object.hasOwn(DEMO_FILES, file) ? { file } : {}),
    ...(compare ? { compare: comparePath(compare) } : {}),
  };
}

export function createDemoWorkspacePatch(
  options: Partial<DemoUrlOverrides> = {}
): Partial<AppModel> {
  const {
    view = 'arena',
    theme,
    dark,
    lens,
    file = view === 'workspace' ? deliver : undefined,
  } = options;
  const selected = [deliver, retry, test];
  const selectedWinners: [string, Slot][] =
    view === 'review'
      ? [
          [deliver, 'A'],
          [test, 'B'],
          [retry, 'A'],
        ]
      : [];
  const submittedComparison: SubmittedComparison = {
    taskText,
    generation: 1,
    slots: [proposal('A'), proposal('B')],
    selectedWinners,
  };
  const path = comparePath(options.compare ?? deliver);
  const patch: Partial<AppModel> = {
    rootPath: DEMO_ROOT,
    projectRoot: DEMO_ROOT,
    view,
    fileTree: demoTree(),
    files: Object.keys(DEMO_FILES).map(full),
    expanded: ['src', 'test', 'docs', 'evo', 'evo/decisions'].map(full),
    selectedFilePaths: selected.map(full),
    skeletonFilePaths: [],
    context: selected.map(path => {
      const content = DEMO_FILES[path],
        tokens = estimateTokens(content);
      return {
        path,
        content,
        tokens,
        originalTokens: tokens,
        isSkeleton: false,
      };
    }),
    instructions: taskText,
    composerMode: 'edit',
    taskMode: 'compare',
    enabledMetaPromptIds: ['starter-tree', 'starter-reviewer'],
    autoVerify: false,
    verifyCmd: '',
    constellation: demoGraph(),
    archaeology: demoHistory,
    evo: demoEvo,
    submittedComparison,
    arenaComparePath: path,
    arenaCompareModels: path === retry ? null : ['A', 'B'],
    review:
      view === 'review'
        ? stageDemoReview(
            mergedOperations({ submittedComparison }),
            submittedComparison.generation
          )
        : null,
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
  const fix = localTree(
    full('worktrees/fix-webhook-504'),
    'wt/fix-webhook-504',
    true
  );
  const jitter = localTree(
    full('worktrees/backoff-jitter'),
    'wt/backoff-jitter',
    true
  );
  const first = makeThread(sample, fix, 'Retry webhook on 504', 'sample-retry');
  function draft(
    title: string,
    instructions: string,
    paths: string[],
    tree: typeof main,
    id: string,
    focus = paths[0]
  ) {
    const model = {
      ...initialModel(),
      rootPath: DEMO_ROOT,
      projectRoot: DEMO_ROOT,
      expanded: sample.expanded,
      autoVerify: false,
      instructions,
      selectedFilePaths: paths.map(full),
      activeFilePath: full(focus),
      content: DEMO_FILES[focus],
      context: paths.map(path => {
        const content = DEMO_FILES[path],
          tokens = estimateTokens(content);
        return {
          path,
          content,
          tokens,
          originalTokens: tokens,
          isSkeleton: false,
        };
      }),
    };
    return snapshot(model, makeThread(model, tree, title, id));
  }
  const second = draft(
    'Add jitter to 503 backoff',
    'Add bounded exponential backoff with jitter on 503 responses and cover it in retry.test.js.',
    [retry, 'test/retry.test.js'],
    jitter,
    'sample-jitter'
  );
  const third = draft(
    'Reject malformed event IDs',
    'Validate non-empty event.id before dispatching a webhook request.',
    [deliver, test],
    main,
    'sample-validate',
    test
  );
  const fourth = draft(
    'Drop stale retry headers',
    'Clear retry headers after a successful delivery.',
    [deliver, test],
    main,
    'sample-headers'
  );
  const now = Date.now();
  return {
    ...patch,
    worktrees: [main, fix, jitter],
    activeThreadId: first.id,
    threads: [
      snapshot(sample, first),
      { ...second, createdAt: now - 120000, updatedAt: now - 120000 },
      {
        ...third,
        createdAt: now - 7200000,
        updatedAt: now - 3600000,
        rounds: [
          {
            ...third.rounds[0],
            status: 'applied',
            summary: 'Validated event IDs before dispatch',
            touchedFiles: [deliver, test],
            addedLines: 8,
          },
        ],
      },
      {
        ...fourth,
        createdAt: now - 14400000,
        updatedAt: now - 10800000,
        settled: true,
        rounds: [
          {
            ...fourth.rounds[0],
            status: 'applied',
            summary: 'Removed stale headers after delivery',
            touchedFiles: [deliver, test],
            addedLines: 5,
            removedLines: 2,
          },
        ],
      },
    ],
  };
}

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
    throw Error(
      'The sample accepts REWRITE path and a fenced code block. Try the example response.'
    );
  return items;
}

// Like the sample review, this only accepts whole-file replacements of known
// fixtures. Count each replacement as the removal and insertion of a file.
export function analyzeSampleResponse(
  markdown: string,
  id: string
): ArenaAnalysis {
  const items = sampleResponse(markdown, id);
  validateReviewItems(items);
  const operations = items.map(item => item.operation);
  const lines = (s: string) =>
    s ? s.replace(/\n$/, '').split('\n').length : 0;
  return {
    operations,
    fileCount: operations.length,
    totalAddedLines: operations.reduce((n, o) => n + lines(o.content), 0),
    totalRemovedLines: operations.reduce(
      (n, o) => n + lines(DEMO_FILES[o.filePath]),
      0
    ),
    avgConfidence: 0,
    fuzzyHunkFiles: 0,
    errors: [],
    warnings: [],
  };
}
