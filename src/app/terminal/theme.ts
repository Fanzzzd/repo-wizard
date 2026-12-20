import type { ITheme } from '@xterm/xterm';

/** Typography shared by the shell and the check output. */
export const terminalFont = {
  fontFamily: '"IBM Plex Mono", "SF Mono", Menlo, Consolas, monospace',
  fontSize: 12.5,
  lineHeight: 1.35,
};

// A fixed 16-colour set per scheme. Every entry keeps at least 4.5:1 against
// the card surface it is drawn on (#ffffff light, #171a1e dark).
const ansi = {
  light: {
    black: '#20213a',
    red: '#b3261e',
    green: '#0b6b45',
    yellow: '#855400',
    blue: '#1f55c2',
    magenta: '#8a2fa8',
    cyan: '#0b6f85',
    white: '#60647c',
    brightBlack: '#4a4b65',
    brightRed: '#a8201a',
    brightGreen: '#086641',
    brightYellow: '#7a4d00',
    brightBlue: '#184abd',
    brightMagenta: '#7a2796',
    brightCyan: '#0a6478',
    brightWhite: '#20213a',
  },
  dark: {
    black: '#858f9b',
    red: '#ff9996',
    green: '#7ddbac',
    yellow: '#f6c767',
    blue: '#8fb8ff',
    magenta: '#d7a2ff',
    cyan: '#86d8e8',
    white: '#d0d4d8',
    brightBlack: '#b3bbc5',
    brightRed: '#ffb3b0',
    brightGreen: '#9ee8c2',
    brightYellow: '#ffd98a',
    brightBlue: '#b0ccff',
    brightMagenta: '#e3bdff',
    brightCyan: '#a6e6f2',
    brightWhite: '#ffffff',
  },
} as const;

const fallback = {
  light: {
    card: '#ffffff',
    foreground: '#20213a',
    brand: '#6540dd',
    wash: '#eae5ff',
  },
  dark: {
    card: '#171a1e',
    foreground: '#f1f2ef',
    brand: '#bfaaff',
    wash: '#383055',
  },
} as const;

/** The xterm theme, read from the app's own tokens for the active scheme. */
export function terminalTheme(
  dark: boolean,
  root: Element | null = typeof document === 'undefined'
    ? null
    : document.documentElement
): ITheme {
  const scheme = dark ? 'dark' : 'light';
  const css = root ? getComputedStyle(root) : null;
  const token = (name: string, value: string) =>
    css?.getPropertyValue(name).trim() || value;
  const base = fallback[scheme];
  const background = token('--card', base.card);
  return {
    background,
    foreground: token('--foreground', base.foreground),
    cursor: token('--brand', base.brand),
    cursorAccent: background,
    selectionBackground: token('--brand-wash', base.wash),
    selectionInactiveBackground: token('--brand-wash', base.wash),
    ...ansi[scheme],
  };
}
