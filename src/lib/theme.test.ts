import { readFileSync } from 'node:fs';
import { Effect, Schema } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { M, themes } from '../app/types';
import { InitWorkspace } from '../app/state/commands';
import { monacoTheme } from './monaco_mount';
import { buttonVariants } from '../ui/button';

const tokens = readFileSync('src/styles/tokens.css', 'utf8');
const css = readFileSync('src/styles/tailwind.css', 'utf8');
const roles = [
  'brand-hover',
  'brand-pressed',
  'text-secondary',
  'rule-soft',
  'disabled',
  'compare-line',
  'compare-word',
  'add-line',
  'add-word',
  'remove-line',
  'remove-word',
  'syntax-keyword',
  'syntax-string',
];
const rgb = (hex: string) =>
  [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
function overlay(base: number[], source: string) {
  const channels = rgb(source);
  const alpha = source.length === 9 ? parseInt(source.slice(7), 16) / 255 : 1;
  return base.map((c, i) => Math.round(c * (1 - alpha) + channels[i] * alpha));
}
function luminance(color: number[]) {
  return color
    .map(n => n / 255)
    .map(n => (n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4))
    .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
}
function contrast(a: number[], b: number[]) {
  const [low, high] = [luminance(a), luminance(b)].sort((a, b) => a - b);
  return (high + 0.05) / (low + 0.05);
}

// Resolve the declarations that apply on the app root, including the scheme
// defaults. Fail closed if a color uses an unsupported or translucent value.
function palette(name: string, dark: boolean) {
  const props = new Map<string, string>();
  const attr = "[data-theme='" + name + "']";
  const active = [
    ':root',
    attr,
    ...(dark ? [':root.dark', attr + '.dark'] : []),
  ];
  for (const [, selector, body] of tokens
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .matchAll(/([^{}]+)\{([^{}]+)\}/g)) {
    if (!selector.split(',').some(s => active.includes(s.trim()))) continue;
    for (const [, key, value] of body.matchAll(/--([a-z-]+):\s*([^;]+);/g))
      props.set(key, value.trim());
  }
  function resolve(key: string): number[] {
    const value = props.get(key) ?? '';
    if (/^#[a-f\d]{6}$/i.test(value)) return rgb(value);
    const alias = value.match(/^var\(--([\w-]+)\)$/);
    if (alias) return resolve(alias[1]);
    const mix = value.match(
      /^color-mix\(in srgb,\s*var\(--([\w-]+)\) (\d+)%,\s*(#[\da-f]{6})\)$/
    );
    if (!mix)
      throw Error(
        'Missing or non-opaque ' + key + ' for ' + name + ' · ' + value
      );
    const alpha = Number(mix[2]) / 100;
    return resolve(mix[1]).map((c, i) =>
      Math.round(c * alpha + rgb(mix[3])[i] * (1 - alpha))
    );
  }
  return resolve;
}

describe('semantic colors', () => {
  it.each(
    themes.flatMap(name => [false, true].map(dark => [name, dark] as const))
  )('resolves %s dark=%s and keeps readable states', (name, dark) => {
    const color = palette(name, dark);
    for (const role of roles) {
      expect(color(role)).toHaveLength(3);
      expect(css).toContain('--color-' + role + ': var(--' + role + ')');
    }
    for (const state of ['brand-soft', 'brand-hover', 'brand-pressed']) {
      expect(
        contrast(color(state), color('brand-soft-foreground'))
      ).toBeGreaterThanOrEqual(4.5);
    }
    expect(color('brand-hover')).not.toEqual(color('brand-soft'));
    expect(buttonVariants({ variant: 'brand' })).toContain(
      'hover:bg-brand-hover'
    );
  });
  for (const dark of [false, true])
    for (const purpose of ['compare', 'review'] as const) {
      it(
        'keeps selection visible over ' +
          purpose +
          (dark ? ' dark' : ' paper') +
          ' diff words',
        () => {
          const paper = palette('paper', dark);
          const { colors } = monacoTheme(purpose, dark);
          for (const side of ['inserted', 'removed']) {
            const role =
              purpose === 'compare'
                ? 'compare'
                : side === 'inserted'
                  ? 'add'
                  : 'remove';
            const line = overlay(
              paper('card'),
              colors['diffEditor.' + side + 'LineBackground']
            );
            const word = overlay(
              line,
              colors['diffEditor.' + side + 'TextBackground']
            );
            expect(line).toEqual(paper(role + '-line'));
            expect(word).toEqual(paper(role + '-word'));
            // The inline decoration is above the two Monaco decoration overlays.
            const selection = overlay(
              word,
              colors['editor.selectionBackground']
            );
            expect(contrast(selection, word)).toBeGreaterThanOrEqual(3);
            expect(contrast(selection, line)).toBeGreaterThanOrEqual(3);
            expect(
              contrast(selection, rgb(colors['editor.selectionForeground']))
            ).toBeGreaterThanOrEqual(4.5);
          }
          expect(css).toMatch(
            /\.rw-selected-ink\s*\{\s*background-color:\s*var\(--vscode-editor-selectionBackground\)/
          );
          expect(css).toMatch(
            /\.char-delete\[style\*='width:100%'\]\s*\{\s*background-color:\s*transparent/
          );
        }
      );
    }
});

describe('theme startup', () => {
  afterEach(() => vi.unstubAllGlobals());
  it.each([
    ['paper', false],
    ['cornflower', true],
    ['effect', false],
  ] as const)('restores %s dark=%s', async (theme, dark) => {
    const storage =
      theme === 'paper'
        ? {}
        : theme === 'effect'
          ? { 'repo-wizard.theme': theme, 'repo-wizard.scheme': 'light' }
          : { 'app-settings.json': JSON.stringify({ theme, dark }) };
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (key: keyof typeof storage) => storage[key] ?? null,
      },
    });
    const result = await Effect.runPromise(InitWorkspace.make().effect);
    if (!Schema.is(M)(result) || result._tag !== 'Initialized')
      throw Error('Expected initialization');
    expect(result.preferences).toMatchObject({
      theme,
      dark,
      letterShortcutsEnabled: true,
    });
  });
});
