import { Effect, Queue, Schema, Stream } from 'effect';
import { Mount } from 'effect/ui';
import type { editor } from 'monaco-editor/esm/vs/editor/editor.api';

type MonacoApi = typeof import('./monaco_runtime').monaco;
const registered = new WeakSet<MonacoApi>();
type Purpose = 'compare' | 'review' | 'viewer';

const editorArgs = {
  content: Schema.String,
  language: Schema.String,
  dark: Schema.Boolean,
  readOnly: Schema.Boolean,
};
const diffArgs = {
  purpose: Schema.Literals(['compare', 'review']),
  documentKey: Schema.String,
  originalAriaLabel: Schema.String,
  modifiedAriaLabel: Schema.String,
  original: Schema.String,
  modified: Schema.String,
  language: Schema.String,
  dark: Schema.Boolean,
  renderSideBySide: Schema.Boolean,
};
type Viewer = Schema.Struct.Type<typeof editorArgs>;
type Diff = Schema.Struct.Type<typeof diffArgs>;
const themeName = (purpose: Purpose, dark: boolean) =>
  'rw-' + purpose + (dark ? '-dark' : '-paper');

// Monaco paints line then word in sRGB. Solve for translucent source colors
// using the desired composited paper colors, including the line under the word.
function wash(base: string, target: string, alpha: number) {
  const channels = [1, 3, 5].map(i => {
    const b = parseInt(base.slice(i, i + 2), 16),
      t = parseInt(target.slice(i, i + 2), 16);
    return Math.max(0, Math.min(255, Math.round(b + ((t - b) * 255) / alpha)));
  });
  return (
    '#' +
    [...channels, alpha].map(n => n.toString(16).padStart(2, '0')).join('')
  );
}
export function monacoTheme(
  purpose: Purpose,
  dark: boolean
): editor.IStandaloneThemeData {
  const paper = dark ? '#171a1e' : '#ffffff',
    ink = dark ? '#f1f2ef' : '#24243c';
  const muted = dark ? '#b3bbc5' : '#565d64',
    keyword = dark ? '#d7a2ff' : '#9632ae',
    string = dark ? '#96dfcb' : '#067360';
  const selection = dark ? '#a5bfff' : '#184abd';
  const compare = dark ? ['#3a321d', '#534220'] : ['#fff3c9', '#ffdf7a'];
  const add = dark ? ['#193628', '#214833'] : ['#e5f5ec', '#c7ead6'];
  const remove = dark ? ['#402328', '#522b31'] : ['#fcebed', '#f9cfd1'];
  const [insertLine, insertWord] = purpose === 'compare' ? compare : add;
  const [deleteLine, deleteWord] = purpose === 'compare' ? compare : remove;
  return {
    base: dark ? 'vs-dark' : 'vs',
    inherit: false,
    rules: [
      { token: '', foreground: ink.slice(1), background: paper.slice(1) },
      { token: 'comment', foreground: muted.slice(1), fontStyle: '' },
      { token: 'keyword', foreground: keyword.slice(1) },
      { token: 'string', foreground: string.slice(1) },
      { token: 'number', foreground: dark ? 'ffbb85' : 'ad490a' },
      { token: 'type', foreground: dark ? '86cfff' : '0656bf' },
      { token: 'type.identifier', foreground: dark ? '86cfff' : '0656bf' },
      { token: 'delimiter', foreground: dark ? 'c9cbe2' : '54526c' },
      { token: 'identifier', foreground: dark ? 'bed4ff' : '253d72' },
      { token: 'variable', foreground: dark ? 'bed4ff' : '253d72' },
    ],
    colors: {
      'editor.background': paper,
      'editor.foreground': ink,
      ...Object.fromEntries(
        [1, 2, 3, 4, 5, 6].map(i => [
          'editorBracketHighlight.foreground' + i,
          (dark
            ? ['#c7b3ff', '#8fd8ff', '#ffbe95']
            : ['#7342b4', '#167595', '#a64624'])[(i - 1) % 3],
        ])
      ),
      'editorGutter.background': paper,
      'editorLineNumber.foreground': muted,
      'editorLineNumber.activeForeground': muted,
      'editor.selectionBackground': selection,
      'editor.inactiveSelectionBackground': selection,
      'editor.selectionForeground': dark ? '#191c20' : '#ffffff',
      'diffEditor.diagonalFill': '#00000000',
      'diffEditor.insertedLineBackground': wash(paper, insertLine, 60),
      'diffEditor.insertedTextBackground': wash(insertLine, insertWord, 102),
      'diffEditor.removedLineBackground': wash(paper, deleteLine, 60),
      'diffEditor.removedTextBackground': wash(deleteLine, deleteWord, 102),
    },
  };
}
function setTheme(api: MonacoApi, purpose: Purpose, dark: boolean) {
  if (!registered.has(api)) {
    for (const name of ['compare', 'review', 'viewer'] as const)
      for (const scheme of [false, true])
        api.editor.defineTheme(
          themeName(name, scheme),
          monacoTheme(name, scheme)
        );
    registered.add(api);
  }
  const name = themeName(purpose, dark);
  api.editor.setTheme(name);
  return name;
}

const editorOptions: editor.IEditorOptions = {
  automaticLayout: false,
  links: false,
  minimap: { enabled: false },
  scrollBeyondLastLine: false,
  fontSize: 14,
  lineHeight: 22,
  fontFamily: '"IBM Plex Mono", "SF Mono", Menlo, Consolas, monospace',
  fontLigatures: false,
  lineNumbersMinChars: 3,
  lineDecorationsWidth: 8,
  padding: { top: 12, bottom: 16 },
  scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10 },
  renderLineHighlight: 'none',
  renderWhitespace: 'selection',
  roundedSelection: false,
  bracketPairColorization: { enabled: false },
  guides: { indentation: false, bracketPairs: false },
  overviewRulerLanes: 0,
  overviewRulerBorder: false,
  glyphMargin: false,
  stickyScroll: { enabled: false },
  folding: false,
  smoothScrolling: false,
};
function diffOptions(props: Diff) {
  const renderIndicators =
    props.purpose === 'review' || !props.renderSideBySide;
  return {
    originalAriaLabel: props.originalAriaLabel,
    modifiedAriaLabel: props.modifiedAriaLabel,
    renderSideBySide: props.renderSideBySide,
    diffWordWrap: props.renderSideBySide ? ('off' as const) : ('on' as const),
    renderIndicators,
    lineDecorationsWidth: renderIndicators ? 18 : 8,
  };
}

// In Monaco 0.50 the selection overlay is under the diff overlay. An inline
// decoration lives with the glyphs, above both, and includes the selected ink.
function selectionInk(instance: editor.ICodeEditor) {
  const marks = instance.createDecorationsCollection();
  const listener = instance.onDidChangeCursorSelection(e => {
    marks.set(
      [e.selection, ...e.secondarySelections]
        .filter(r => !r.isEmpty())
        .map(range => ({
          range,
          options: { inlineClassName: 'rw-selected-ink' },
        }))
    );
  });
  return () => {
    listener.dispose();
    marks.clear();
  };
}

function observe(node: HTMLElement, api: MonacoApi, layout: () => void) {
  let disposed = false;
  const observer = new ResizeObserver(() => {
    if (!disposed) layout();
  });
  observer.observe(node);
  const frame = requestAnimationFrame(() => {
    if (!disposed) layout();
  });
  const fonts = document.fonts;
  if (fonts)
    void Promise.all([fonts.ready, fonts.load?.('14px "IBM Plex Mono"')])
      .then(() => {
        if (disposed) return;
        api.editor.remeasureFonts();
        layout();
      })
      .catch(() => {
        /* Keep using the system monospace fallback. */
      });
  return () => {
    disposed = true;
    cancelAnimationFrame(frame);
    observer.disconnect();
  };
}

function createViewer(
  api: MonacoApi,
  node: HTMLElement,
  initial: Viewer,
  emit: (value: string) => void
) {
  const instance = api.editor.create(node, {
    ...editorOptions,
    theme: setTheme(api, 'viewer', initial.dark),
    folding: true,
    lineHeight: 21,
    padding: { top: 14, bottom: 8 },
    lineNumbersMinChars: 3,
    lineDecorationsWidth: 10,
    wordWrap: 'on',
    guides: { indentation: true },
    renderLineHighlight: 'line',
    bracketPairColorization: { enabled: true },
    value: initial.content,
    language: initial.language || 'plaintext',
    readOnly: initial.readOnly,
  });
  const stop = observe(node, api, () => instance.layout());
  const clear = selectionInk(instance);
  let suppress = false;
  const listener = instance.onDidChangeModelContent(() => {
    if (!suppress && !instance.getOption(api.editor.EditorOption.readOnly))
      emit(instance.getValue());
  });
  let dark = initial.dark;
  return {
    update(next: Viewer) {
      if (dark !== next.dark) {
        dark = next.dark;
        setTheme(api, 'viewer', dark);
      }
      instance.updateOptions({ readOnly: next.readOnly });
      const model = instance.getModel();
      if (!model) return;
      const language = next.language || 'plaintext';
      if (model.getLanguageId() !== language)
        api.editor.setModelLanguage(model, language);
      if (model.getValue() !== next.content) {
        suppress = true;
        try {
          model.setValue(next.content);
        } finally {
          suppress = false;
        }
      }
    },
    dispose() {
      stop();
      listener.dispose();
      clear();
      instance.dispose();
    },
  };
}

function gutterRanges(
  lines: editor.ILineChange[],
  side: 'original' | 'modified'
) {
  return lines.flatMap(change => {
    const start =
      side === 'original'
        ? change.originalStartLineNumber
        : change.modifiedStartLineNumber;
    const end =
      side === 'original'
        ? change.originalEndLineNumber
        : change.modifiedEndLineNumber;
    if (start < 1 || end === 0 || end < start) return [];
    return [
      {
        range: {
          startLineNumber: start,
          startColumn: 1,
          endLineNumber: end,
          endColumn: 1,
        },
        options: {
          isWholeLine: true,
          linesDecorationsClassName: 'rw-compare-rule',
        },
      },
    ];
  });
}

export function createDiff(api: MonacoApi, node: HTMLElement, initial: Diff) {
  const diff = api.editor.createDiffEditor(node, {
    ...editorOptions,
    ...diffOptions(initial),
    theme: setTheme(api, initial.purpose, initial.dark),
    readOnly: true,
    originalEditable: false,
    renderOverviewRuler: false,
    renderMarginRevertIcon: false,
    renderGutterMenu: false,
    enableSplitViewResizing: false,
    useInlineViewWhenSpaceIsLimited: false,
    ignoreTrimWhitespace: false,
    scrollBeyondLastLine: false,
  });
  const left = diff.getOriginalEditor(),
    right = diff.getModifiedEditor();
  const clearInk = [selectionInk(left), selectionInk(right)];
  const leftMarks = left.createDecorationsCollection(),
    rightMarks = right.createDecorationsCollection();
  let current = initial,
    revealed: string | null = null;
  let models: editor.IDiffEditorModel | null = null;
  function layout() {
    // Without an explicit dimension Monaco reads its own last fixed height.
    diff.layout({ width: node.clientWidth, height: node.clientHeight });
    if (
      revealed === current.documentKey ||
      !node.clientWidth ||
      !node.clientHeight
    )
      return;
    const lines = diff.getLineChanges();
    if (!lines) return;
    revealed = current.documentKey;
    const first = lines[0];
    if (!first) return;
    if (first.modifiedEndLineNumber === 0 && current.renderSideBySide)
      left.revealLineInCenter(Math.max(1, first.originalStartLineNumber));
    else right.revealLineInCenter(Math.max(1, first.modifiedStartLineNumber));
  }
  let refreshed: editor.IDiffEditorModel | null = null;
  function refreshDeletions(lines: editor.ILineChange[]) {
    const pair = models;
    if (!pair || current.renderSideBySide || refreshed === pair) return;
    const last = lines.reduce(
      (end, line) => Math.max(end, line.originalEndLineNumber),
      0
    );
    if (!last) return;
    refreshed = pair;
    // Monaco snapshots the deleted lines before lazy language loading and
    // background tokenization necessarily finish. Tokenize through the final
    // deletion, then refresh the view zones with the same two text models.
    void api.editor.colorize('', pair.original.getLanguageId(), {}).then(
      () => {
        if (models !== pair) return;
        if (current.renderSideBySide) {
          refreshed = null;
          return;
        }
        api.editor.colorizeModelLine(pair.original, last, 4);
        diff.setModel(pair);
        syncPaneOptions(current);
      },
      () => {
        /* Keep the plain-text diff when a language fails to load. */
      }
    );
  }
  const listener = diff.onDidUpdateDiff(() => {
    const lines = diff.getLineChanges() ?? [];
    refreshDeletions(lines);
    if (current.purpose === 'compare') {
      leftMarks.set(gutterRanges(lines, 'original'));
      rightMarks.set(gutterRanges(lines, 'modified'));
    }
    layout();
  });
  function detach() {
    leftMarks.clear();
    rightMarks.clear();
    if (!models) return;
    diff.setModel(null);
    models.original.dispose();
    models.modified.dispose();
    models = null;
    refreshed = null;
  }
  function syncPaneOptions(props: Diff) {
    // The diff widget resets the original glyph margin on split changes. It also
    // clears each pane's accessible name on its first pass, so set that here.
    const { lineDecorationsWidth } = diffOptions(props);
    const original = left.getDomNode();
    if (original) {
      original.inert = !props.renderSideBySide;
      if (props.renderSideBySide) original.removeAttribute('aria-hidden');
      else original.setAttribute('aria-hidden', 'true');
    }
    for (const [pane, ariaLabel] of [
      [left, props.originalAriaLabel],
      [right, props.modifiedAriaLabel],
    ] as const)
      pane.updateOptions({
        glyphMargin: false,
        lineDecorationsWidth,
        overviewRulerLanes: 0,
        overviewRulerBorder: false,
        tabIndex: pane === left && !props.renderSideBySide ? -1 : 0,
        ariaLabel,
      });
  }
  function attach(props: Diff) {
    const lang = props.language || 'plaintext';
    models = {
      original: api.editor.createModel(props.original, lang),
      modified: api.editor.createModel(props.modified, lang),
    };
    diff.setModel(models);
    syncPaneOptions(props);
    layout();
  }
  attach(initial);
  const stop = observe(node, api, layout);
  return {
    update(next: Diff) {
      const prior = current;
      const replace =
        next.documentKey !== prior.documentKey ||
        next.purpose !== prior.purpose ||
        next.original !== prior.original ||
        next.modified !== prior.modified ||
        next.language !== prior.language;
      if (replace) detach();
      current = next;
      if (next.dark !== prior.dark || next.purpose !== prior.purpose)
        setTheme(api, next.purpose, next.dark);
      if (
        next.renderSideBySide !== prior.renderSideBySide ||
        next.originalAriaLabel !== prior.originalAriaLabel ||
        next.modifiedAriaLabel !== prior.modifiedAriaLabel ||
        next.purpose !== prior.purpose
      ) {
        diff.updateOptions(diffOptions(next));
        if (!replace) {
          syncPaneOptions(next);
          refreshDeletions(diff.getLineChanges() ?? []);
        }
      }
      if (replace) attach(next);
    },
    dispose() {
      stop();
      listener.dispose();
      for (const clear of clearInk) clear();
      detach();
      diff.dispose();
    },
  };
}

interface Surface<P> {
  update(next: P): void;
  dispose(): void;
}
function fallback(node: HTMLElement, props: Diff | Viewer, retry: () => void) {
  const panel = document.createElement('div');
  panel.className = 'rw-editor-fallback';
  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  status.textContent = 'Editor unavailable. Showing read-only text.';
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = 'Retry';
  button.onclick = retry;
  panel.append(status, button);
  const sources =
    'content' in props
      ? [['File', props.content]]
      : [
          [props.originalAriaLabel, props.original],
          [props.modifiedAriaLabel, props.modified],
        ];
  for (const [label, text] of sources) {
    const title = document.createElement('strong'),
      code = document.createElement('pre');
    title.textContent = label;
    code.textContent = text;
    panel.append(title, code);
  }
  node.replaceChildren(panel);
  return () => {
    button.onclick = null;
    panel.remove();
  };
}

// Subscribe immediately. A slow chunk must never show an old path after a switch.
export function lazySurface<P extends Diff | Viewer>(
  node: HTMLElement,
  initial: P,
  create: (api: MonacoApi, props: P) => Surface<P>,
  load = () => import('./monaco_runtime')
): Surface<P> {
  let props = initial,
    surface: Surface<P> | undefined,
    disposed = false;
  let removeFallback: (() => void) | undefined;
  function showFallback() {
    removeFallback?.();
    removeFallback = fallback(node, props, () => void start());
  }
  async function start() {
    removeFallback?.();
    removeFallback = undefined;
    node.textContent = 'Loading editor…';
    try {
      const { monaco } = await load();
      if (disposed) return;
      node.replaceChildren();
      surface = create(monaco, props);
    } catch {
      if (!disposed) showFallback();
    }
  }
  void start();
  return {
    update(next) {
      props = next;
      if (surface) surface.update(next);
      else if (removeFallback) showFallback();
    },
    dispose() {
      disposed = true;
      removeFallback?.();
      surface?.dispose();
      node.replaceChildren();
    },
  };
}

export const AttachMonacoEditor = Mount.makeStream(
  'AttachMonacoEditor',
  { args: editorArgs },
  (node: HTMLElement, initial, changes) =>
    Stream.callback<string>(
      Effect.fnUntraced(function* (queue) {
        const surface = lazySurface(node, initial, (api, props) =>
          createViewer(api, node, props, text => Queue.offerUnsafe(queue, text))
        );
        yield* Effect.addFinalizer(() => Effect.sync(() => surface.dispose()));
        yield* Stream.runForEach(changes, next =>
          Effect.sync(() => surface.update(next))
        ).pipe(Effect.forkScoped);
      })
    )
);

export const AttachMonacoDiff = Mount.makeStream(
  'AttachMonacoDiff',
  { args: diffArgs },
  (node: HTMLElement, initial, changes) =>
    Stream.callback<never>(
      Effect.fnUntraced(function* () {
        const surface = lazySurface(node, initial, (api, props) =>
          createDiff(api, node, props)
        );
        yield* Effect.addFinalizer(() => Effect.sync(() => surface.dispose()));
        yield* Stream.runForEach(changes, next =>
          Effect.sync(() => surface.update(next))
        ).pipe(Effect.forkScoped);
      })
    )
);
