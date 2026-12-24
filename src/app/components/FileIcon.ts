import type { H } from '../types';
import { basename } from '../state/domain';

// Only ship the original Material Icon Theme artwork we reference.
const files = new Map(
  Object.entries({
    'package.json': 'nodejs',
    'readme.md': 'readme',
    'cargo.toml': 'rust',
    'tsconfig.json': 'tsconfig',
    'tauri.conf.json': 'tauri',
    'pnpm-lock.yaml': 'pnpm',
    'package-lock.json': 'npm',
    '.gitignore': 'git',
    '.gitattributes': 'git',
    dockerfile: 'docker',
    makefile: 'makefile',
    js: 'javascript',
    mjs: 'javascript',
    cjs: 'javascript',
    ts: 'typescript',
    tsx: 'react_ts',
    jsx: 'react',
    rs: 'rust',
    py: 'python',
    go: 'go',
    html: 'html',
    md: 'markdown',
    mdx: 'mdx',
    json: 'json',
    jsonc: 'json',
    yaml: 'yaml',
    yml: 'yaml',
    toml: 'toml_light',
    css: 'css',
    scss: 'sass',
    svg: 'svg',
    vue: 'vue',
    sh: 'console',
    zsh: 'console',
    bash: 'console',
    swift: 'swift',
    java: 'java',
    kt: 'kotlin',
    xml: 'xml',
    c: 'c',
    h: 'h',
    cpp: 'cpp',
    hpp: 'hpp',
    cs: 'csharp',
    rb: 'ruby',
    php: 'php',
    sql: 'database',
    lock: 'lock',
    txt: 'document',
    png: 'image',
    jpg: 'image',
    jpeg: 'image',
    webp: 'image',
    gif: 'image',
    vite: 'vite',
    svelte: 'svelte',
    zig: 'zig',
    dart: 'dart',
    lua: 'lua',
    pdf: 'pdf',
    diff: 'diff',
  })
);
const folders = new Set([
  'src',
  'test',
  'docs',
  'scripts',
  'public',
  'config',
  'lib',
  'app',
  'api',
  'images',
  'dist',
  'components',
  'github',
  'git',
  'vscode',
  'core',
  'utils',
  'views',
]);
export function iconName(path: string, open?: boolean) {
  const name = basename(path).toLowerCase();
  if (open !== undefined) {
    const dir = name.replace(/^\./, '').replace(/^(__tests__|tests)$/, 'test');
    return (
      'folder' + (folders.has(dir) ? '-' + dir : '') + (open ? '-open' : '')
    );
  }
  if (/\.(test|spec)\.[jt]sx?$/.test(name)) return 'vitest';
  if (name.startsWith('vite.config.')) return 'vite';
  return files.get(name) ?? files.get(name.split('.').pop()!) ?? 'file';
}
export function fileIcon(h: H, path: string, open?: boolean) {
  return h.img.class('rw-type-icon').attrs({
    src: '/icons/' + iconName(path, open) + '.svg',
    alt: '',
    width: '17',
    height: '17',
    loading: 'lazy',
  });
}
