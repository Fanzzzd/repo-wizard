import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDiff, lazySurface } from './monaco_mount';

type Api = Parameters<typeof createDiff>[0];
const initial = {
  purpose: 'compare' as const,
  documentKey: 'file-1',
  originalAriaLabel: 'Proposal A',
  modifiedAriaLabel: 'Proposal B',
  original: 'old',
  modified: 'new',
  dark: false,
  language: 'javascript',
  renderSideBySide: true,
};
const change = {
  originalStartLineNumber: 5,
  originalEndLineNumber: 6,
  modifiedStartLineNumber: 6,
  modifiedEndLineNumber: 7,
};

function pane() {
  const collections = Array.from({ length: 2 }, () => ({
    set: vi.fn(),
    clear: vi.fn(),
  }));
  const [ink, gutter] = collections;
  const dispose = vi.fn();
  const dom = { inert: false, setAttribute: vi.fn(), removeAttribute: vi.fn() };
  let onSelect: (event: unknown) => void = () => {};
  return {
    ink,
    dom,
    getDomNode: () => dom,
    gutter,
    dispose,
    updateOptions: vi.fn(),
    revealLineInCenter: vi.fn(),
    createDecorationsCollection: () => collections.shift(),
    onDidChangeCursorSelection: (fn: typeof onSelect) => {
      onSelect = fn;
      return { dispose };
    },
    select: () =>
      onSelect({
        selection: { isEmpty: () => false },
        secondarySelections: [],
      }),
  };
}

function setup() {
  const left = pane(),
    right = pane();
  const node = { clientWidth: 944, clientHeight: 596 } as HTMLElement;
  let changed = () => {},
    resize = () => {};
  const disconnect = vi.fn(),
    disposeListener = vi.fn();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(fn: () => void) {
        resize = fn;
      }
      observe() {}
      disconnect = disconnect;
    }
  );
  vi.stubGlobal('requestAnimationFrame', () => 11);
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  vi.stubGlobal('document', {
    fonts: { ready: Promise.resolve(), load: vi.fn() },
  });
  const diff = {
    getOriginalEditor: () => left,
    getModifiedEditor: () => right,
    layout: vi.fn(),
    dispose: vi.fn(),
    setModel: vi.fn<(_: unknown) => void>(),
    updateOptions: vi.fn(),
    getLineChanges: vi.fn<() => (typeof change)[] | null>(() => null),
    onDidUpdateDiff: (fn: () => void) => {
      changed = fn;
      return { dispose: disposeListener };
    },
  };
  const editor = {
    colorize: vi.fn(async () => ''),
    colorizeModelLine: vi.fn(),
    defineTheme: vi.fn(),
    setTheme: vi.fn(),
    createDiffEditor: vi.fn(() => diff),
    createModel: vi.fn(() => ({
      dispose: vi.fn(),
      getLanguageId: () => 'javascript',
    })),
    remeasureFonts: vi.fn(),
  };
  const api = { editor } as unknown as Api;
  const surface = createDiff(api, node, initial);
  return {
    node,
    left,
    right,
    diff,
    editor,
    surface,
    disposeListener,
    disconnect,
    resize: () => resize(),
    ready: (lines: (typeof change)[]) => {
      diff.getLineChanges.mockReturnValue(lines);
      changed();
    },
  };
}
afterEach(() => vi.unstubAllGlobals());
describe('Monaco diff lifetime', () => {
  it('aligns split panes, labels the sources, paints selections above changes and remeasures after font loading', async () => {
    const { left, right, editor, surface } = setup();
    expect(editor.createDiffEditor).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        theme: 'rw-compare-paper',
        readOnly: true,
        originalEditable: false,
        renderIndicators: false,
        lineDecorationsWidth: 8,
        ignoreTrimWhitespace: false,
        originalAriaLabel: 'Proposal A',
        modifiedAriaLabel: 'Proposal B',
        renderOverviewRuler: false,
        renderMarginRevertIcon: false,
        renderGutterMenu: false,
        diffWordWrap: 'off',
        enableSplitViewResizing: false,
        useInlineViewWhenSpaceIsLimited: false,
        scrollBeyondLastLine: false,
        fontSize: 14,
        lineHeight: 22,
        fontLigatures: false,
      })
    );
    for (const [pane, ariaLabel] of [
      [left, 'Proposal A'],
      [right, 'Proposal B'],
    ] as const) {
      // The diff widget drops the names given at creation, so each pane gets its own.
      expect(pane.updateOptions).toHaveBeenCalledWith(
        expect.objectContaining({
          lineDecorationsWidth: 8,
          overviewRulerLanes: 0,
          overviewRulerBorder: false,
          ariaLabel,
        })
      );
      pane.select();
      expect(pane.ink.set).toHaveBeenCalledWith([
        expect.objectContaining({
          options: { inlineClassName: 'rw-selected-ink' },
        }),
      ]);
    }
    await Promise.resolve();
    await Promise.resolve();
    expect(editor.remeasureFonts).toHaveBeenCalledOnce();
    expect(editor.defineTheme.mock.calls.map(call => call[0])).toEqual([
      'rw-compare-paper',
      'rw-compare-dark',
      'rw-review-paper',
      'rw-review-dark',
      'rw-viewer-paper',
      'rw-viewer-dark',
    ]);
    surface.dispose();
  });
  it('only exposes the original pane in Split and ignores late language loads', async () => {
    const { editor, left, right, ready, surface } = setup();
    const inline = { ...initial, renderSideBySide: false };
    surface.update(inline);
    expect(left.dom.inert).toBe(true);
    expect(left.dom.setAttribute).toHaveBeenCalledWith('aria-hidden', 'true');
    expect(left.updateOptions).toHaveBeenLastCalledWith(
      expect.objectContaining({ tabIndex: -1 })
    );
    expect(right.updateOptions).toHaveBeenLastCalledWith(
      expect.objectContaining({ tabIndex: 0 })
    );
    surface.update(initial);
    expect(left.dom.inert).toBe(false);
    expect(left.dom.removeAttribute).toHaveBeenCalledWith('aria-hidden');
    expect(left.updateOptions).toHaveBeenLastCalledWith(
      expect.objectContaining({ tabIndex: 0 })
    );
    surface.update({ ...inline, documentKey: 'old' });
    ready([change]);
    surface.update({ ...inline, documentKey: 'latest' });
    ready([change]);
    expect(editor.colorize).toHaveBeenCalledWith('', 'javascript', {});
    await Promise.resolve();
    expect(editor.colorizeModelLine).toHaveBeenCalledOnce();
    expect(editor.colorizeModelLine).toHaveBeenCalledWith(
      editor.createModel.mock.results.at(-2)?.value,
      6,
      4
    );
    surface.dispose();
  });

  it('reserves space on both panes for inline and review indicators only', async () => {
    const { diff, left, right, surface } = setup();
    for (const [purpose, renderSideBySide, renderIndicators, width] of [
      ['compare', false, true, 18],
      ['compare', true, false, 8],
      ['review', true, true, 18],
      ['review', false, true, 18],
      ['compare', true, false, 8],
    ] as const) {
      surface.update({ ...initial, purpose, renderSideBySide });
      await Promise.resolve();
      expect(diff.updateOptions).toHaveBeenLastCalledWith(
        expect.objectContaining({
          renderIndicators,
          lineDecorationsWidth: width,
        })
      );
      for (const pane of [left, right])
        expect(pane.updateOptions).toHaveBeenLastCalledWith(
          expect.objectContaining({
            glyphMargin: false,
            lineDecorationsWidth: width,
          })
        );
    }
    surface.dispose();
  });
  it('reveals once after layout, retaining position across theme, status, and split changes', () => {
    const { node, editor, diff, left, right, ready, resize, surface } = setup();
    Object.assign(node, { clientWidth: 0 });
    ready([change]);
    expect(right.revealLineInCenter).not.toHaveBeenCalled();
    Object.assign(node, { clientWidth: 944, clientHeight: 596 });
    resize();
    expect(diff.layout).toHaveBeenLastCalledWith({ width: 944, height: 596 });
    expect(right.revealLineInCenter).toHaveBeenCalledWith(6);
    surface.update({
      ...initial,
      dark: true,
      renderSideBySide: false,
      modifiedAriaLabel: 'Using B',
    });
    expect(editor.setTheme).toHaveBeenLastCalledWith('rw-compare-dark');
    expect(diff.updateOptions).toHaveBeenLastCalledWith(
      expect.objectContaining({
        renderIndicators: true,
        renderSideBySide: false,
      })
    );
    ready([change]);
    resize();
    expect(right.revealLineInCenter).toHaveBeenCalledOnce();
    expect(editor.createModel).toHaveBeenCalledTimes(2);
    diff.getLineChanges.mockReturnValue(null);
    surface.update({ ...initial, documentKey: 'file-2', purpose: 'review' });
    ready([{ ...change, modifiedEndLineNumber: 0 }]);
    expect(left.revealLineInCenter).toHaveBeenCalledWith(5);
    expect(editor.setTheme).toHaveBeenLastCalledWith('rw-review-paper');
    expect(editor.defineTheme).toHaveBeenCalledTimes(6);
    expect(left.gutter.clear).toHaveBeenCalled();
    surface.dispose();
  });
  it('skips zero and reversed ranges and handles identical documents', () => {
    const { left, right, ready, surface } = setup();
    ready([]);
    expect(right.revealLineInCenter).not.toHaveBeenCalled();
    ready([
      { ...change, originalEndLineNumber: 0 },
      { ...change, modifiedEndLineNumber: 0 },
      { ...change, originalStartLineNumber: 8, modifiedStartLineNumber: 0 },
    ]);
    for (const pane of [left, right])
      expect(pane.gutter.set).toHaveBeenLastCalledWith([
        expect.objectContaining({
          options: {
            isWholeLine: true,
            linesDecorationsClassName: 'rw-compare-rule',
          },
        }),
      ]);
    surface.dispose();
  });
  it('disposes models, collections and listeners after 20 switches and cancels pending layout', async () => {
    const { editor, diff, left, right, disconnect, disposeListener, surface } =
      setup();
    for (let i = 2; i <= 21; i++)
      surface.update({ ...initial, documentKey: 'file-' + i });
    surface.dispose();
    for (const { value } of editor.createModel.mock.results)
      expect(value.dispose).toHaveBeenCalledOnce();
    for (const pane of [left, right]) {
      expect(pane.dispose).toHaveBeenCalledOnce();
      expect(pane.gutter.clear).toHaveBeenCalledTimes(21);
      expect(pane.ink.clear).toHaveBeenCalledOnce();
    }
    expect(diff.setModel).toHaveBeenLastCalledWith(null);
    for (const fn of [disconnect, disposeListener, diff.dispose])
      expect(fn).toHaveBeenCalledOnce();
    expect(cancelAnimationFrame).toHaveBeenCalledWith(11);
    await Promise.resolve();
    await Promise.resolve();
    expect(editor.remeasureFonts).not.toHaveBeenCalled();
  });
});

describe('lazy Monaco', () => {
  it('shows selectable source text and retries against the latest document', async () => {
    const elements: {
      type: string;
      textContent: string;
      onclick?: () => void;
    }[] = [];
    vi.stubGlobal('document', {
      createElement: (tag: string) => {
        const element = {
          type: tag,
          textContent: '',
          setAttribute: vi.fn(),
          append: vi.fn(),
          remove: vi.fn(),
        };
        elements.push(element);
        return element;
      },
    });
    const node = { replaceChildren: vi.fn() } as unknown as HTMLElement;
    const load = vi
      .fn()
      .mockRejectedValueOnce(Error('chunk unavailable'))
      .mockResolvedValue({ monaco: {} });
    const create = vi.fn(() => ({ update: vi.fn(), dispose: vi.fn() }));
    const surface = lazySurface(node, initial, create, load);
    await Promise.resolve();
    const latest = {
      ...initial,
      documentKey: 'other',
      original: '<b>source</b>',
      modified: 'next',
    };
    surface.update(latest);
    expect(
      elements
        .filter(e => e.type === 'pre')
        .slice(-2)
        .map(e => e.textContent)
    ).toEqual([latest.original, latest.modified]);
    expect(
      elements
        .filter(e => e.type === 'strong')
        .slice(-2)
        .map(e => e.textContent)
    ).toEqual(['Proposal A', 'Proposal B']);
    elements.filter(e => e.textContent === 'Retry').at(-1)!.onclick!();
    await Promise.resolve();
    expect(create).toHaveBeenCalledWith({}, latest);
    surface.dispose();
    expect(create.mock.results[0].value.dispose).toHaveBeenCalledOnce();
  });
  it('does not create a late editor after unmount', async () => {
    const create = vi.fn();
    const node = { replaceChildren: vi.fn() } as unknown as HTMLElement;
    lazySurface(
      node,
      initial,
      create,
      vi.fn().mockResolvedValue({ monaco: {} })
    ).dispose();
    await Promise.resolve();
    expect(create).not.toHaveBeenCalled();
  });
});
