import { Effect, Queue, Schema, Stream } from 'effect';
import { Mount } from 'effect/ui';

let monacoConfigured = false;

type MonacoApi = typeof import('./monaco_runtime').monaco;

function ensureMonacoThemes(monaco: MonacoApi) {
  if (monacoConfigured) return;
  monacoConfigured = true;

  monaco.editor.defineTheme('rw-obsidian', {
    base: 'vs-dark',
    inherit: true,
    rules: [
      { token: 'comment', foreground: '8b92a5', fontStyle: 'italic' },
      { token: 'keyword', foreground: 'c084fc' },
      { token: 'string', foreground: '86efac' },
      { token: 'number', foreground: 'fbbf24' },
      { token: 'type', foreground: '67e8f9' },
    ],
    colors: {
      'editor.background': '#0c0c0d',
      'editor.foreground': '#e4e4e7',
      'editor.lineHighlightBackground': '#161618',
      'editorLineNumber.foreground': '#8b8f9c',
      'editorLineNumber.activeForeground': '#e4e4e7',
      'editor.selectionBackground': '#4f46e544',
      'editorGutter.background': '#0c0c0d',
      'diffEditor.insertedTextBackground': '#10b98142',
      'diffEditor.insertedLineBackground': '#10b98124',
      'diffEditor.removedTextBackground': '#f43f5e44',
      'diffEditor.removedLineBackground': '#f43f5e24',
    },
  });

  monaco.editor.defineTheme('rw-alabaster', {
    base: 'vs',
    inherit: true,
    rules: [{ token: 'comment', foreground: '64748b', fontStyle: 'italic' }],
    colors: {
      'editor.background': '#ffffff',
      'editor.foreground': '#18181b',
      'editor.lineHighlightBackground': '#f4f4f5',
      'editorGutter.background': '#ffffff',
      'diffEditor.insertedTextBackground': '#10b98124',
      'diffEditor.insertedLineBackground': '#10b98114',
      'diffEditor.removedTextBackground': '#f43f5e24',
      'diffEditor.removedLineBackground': '#f43f5e14',
    },
  });
}

export const AttachMonacoEditor = Mount.makeStream(
  'AttachMonacoEditor',
  {
    args: {
      content: Schema.String,
      language: Schema.String,
      dark: Schema.Boolean,
      readOnly: Schema.Boolean,
    },
  },
  (node: HTMLElement, initial, changes) =>
    Stream.callback<string>(
      Effect.fnUntraced(function* (queue) {
        const { monaco } = yield* Effect.promise(
          () => import('./monaco_runtime')
        );
        ensureMonacoThemes(monaco);
        const themeName = initial.dark ? 'rw-obsidian' : 'rw-alabaster';
        const editor = yield* Effect.acquireRelease(
          Effect.sync(() => {
            const instance = monaco.editor.create(node, {
              value: initial.content,
              language: initial.language || 'plaintext',
              theme: themeName,
              readOnly: initial.readOnly,
              automaticLayout: false,
              links: false,
              minimap: { enabled: false },
              scrollBeyondLastLine: false,
              fontSize: 12.5,
              lineHeight: 20,
              fontFamily:
                "'JetBrains Mono', 'Geist Mono', 'SF Mono', ui-monospace, Menlo, Consolas, monospace",
              fontLigatures: true,
              padding: { top: 12, bottom: 16 },
              renderWhitespace: 'selection',
              smoothScrolling: true,
              cursorSmoothCaretAnimation: 'on',
            });
            return instance;
          }),
          instance =>
            Effect.sync(() => {
              instance.dispose();
            })
        );

        const resizeObserver = yield* Effect.acquireRelease(
          Effect.sync(() => {
            const ro = new ResizeObserver(() => {
              editor.layout();
            });
            ro.observe(node);
            requestAnimationFrame(() => editor.layout());
            return ro;
          }),
          ro => Effect.sync(() => ro.disconnect())
        );
        void resizeObserver;

        let suppressEmit = false;
        const changeSub = editor.onDidChangeModelContent(() => {
          if (
            suppressEmit ||
            editor.getOption(monaco.editor.EditorOption.readOnly)
          )
            return;
          Queue.offerUnsafe(queue, editor.getValue());
        });
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => changeSub.dispose())
        );

        yield* Stream.runForEach(changes, next =>
          Effect.sync(() => {
            monaco.editor.setTheme(next.dark ? 'rw-obsidian' : 'rw-alabaster');
            editor.updateOptions({ readOnly: next.readOnly });
            const model = editor.getModel();
            if (model) {
              const targetLang = next.language || 'plaintext';
              if (model.getLanguageId() !== targetLang) {
                monaco.editor.setModelLanguage(model, targetLang);
              }
              if (model.getValue() !== next.content) {
                suppressEmit = true;
                model.setValue(next.content);
                suppressEmit = false;
              }
            }
            editor.layout();
          })
        ).pipe(Effect.forkScoped);
      })
    )
);

export const AttachMonacoDiff = Mount.makeStream(
  'AttachMonacoDiff',
  {
    args: {
      original: Schema.String,
      modified: Schema.String,
      language: Schema.String,
      dark: Schema.Boolean,
      renderSideBySide: Schema.Boolean,
    },
  },
  (node: HTMLElement, initial, changes) =>
    Stream.callback<never>(
      Effect.fnUntraced(function* () {
        const { monaco } = yield* Effect.promise(
          () => import('./monaco_runtime')
        );
        ensureMonacoThemes(monaco);
        const themeName = initial.dark ? 'rw-obsidian' : 'rw-alabaster';

        const resources = yield* Effect.acquireRelease(
          Effect.sync(() => {
            const diffEditor = monaco.editor.createDiffEditor(node, {
              theme: themeName,
              readOnly: true,
              originalEditable: false,
              automaticLayout: false,
              links: false,
              renderSideBySide: initial.renderSideBySide,
              useInlineViewWhenSpaceIsLimited: false,
              scrollBeyondLastLine: false,
              minimap: { enabled: false },
              fontSize: 12.5,
              lineHeight: 20,
              fontFamily:
                "'JetBrains Mono', 'Geist Mono', 'SF Mono', ui-monospace, Menlo, Consolas, monospace",
              padding: { top: 10, bottom: 16 },
              smoothScrolling: true,
              diffWordWrap: 'off',
              ignoreTrimWhitespace: false,
            });
            const lang = initial.language || 'plaintext';
            const origModel = monaco.editor.createModel(initial.original, lang);
            const modModel = monaco.editor.createModel(initial.modified, lang);
            const revealFirstChange = () => {
              const lineChanges = diffEditor.getLineChanges();
              if (!lineChanges || lineChanges.length === 0) return;
              const first = lineChanges[0];
              const targetLine = Math.max(
                1,
                first.modifiedStartLineNumber || first.originalStartLineNumber
              );
              diffEditor.getModifiedEditor().revealLineInCenter(targetLine);
            };
            const diffListener = diffEditor.onDidUpdateDiff(revealFirstChange);
            diffEditor.setModel({ original: origModel, modified: modModel });
            return { diffEditor, origModel, modModel, diffListener };
          }),
          ({ diffEditor, origModel, modModel, diffListener }) =>
            Effect.sync(() => {
              diffListener.dispose();
              diffEditor.setModel(null);
              diffEditor.dispose();
              origModel.dispose();
              modModel.dispose();
            })
        );

        const resizeObserver = yield* Effect.acquireRelease(
          Effect.sync(() => {
            const ro = new ResizeObserver(() => {
              resources.diffEditor.layout();
            });
            ro.observe(node);
            requestAnimationFrame(() => resources.diffEditor.layout());
            return ro;
          }),
          ro => Effect.sync(() => ro.disconnect())
        );
        void resizeObserver;

        yield* Stream.runForEach(changes, next =>
          Effect.sync(() => {
            monaco.editor.setTheme(next.dark ? 'rw-obsidian' : 'rw-alabaster');
            resources.diffEditor.updateOptions({
              renderSideBySide: next.renderSideBySide,
            });
            const targetLang = next.language || 'plaintext';
            if (resources.origModel.getLanguageId() !== targetLang) {
              monaco.editor.setModelLanguage(resources.origModel, targetLang);
            }
            if (resources.modModel.getLanguageId() !== targetLang) {
              monaco.editor.setModelLanguage(resources.modModel, targetLang);
            }
            if (resources.origModel.getValue() !== next.original) {
              resources.origModel.setValue(next.original);
            }
            if (resources.modModel.getValue() !== next.modified) {
              resources.modModel.setValue(next.modified);
            }
            resources.diffEditor.layout();
          })
        ).pipe(Effect.forkScoped);
      })
    )
);
