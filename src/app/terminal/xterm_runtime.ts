// The one module that pulls xterm in. It is reached only through a dynamic
// import on first open, so the terminal never enters the entry bundle and
// never loads in the browser sample.
import '@xterm/xterm/css/xterm.css';

export { Terminal } from '@xterm/xterm';
export { FitAddon } from '@xterm/addon-fit';
export { WebLinksAddon } from '@xterm/addon-web-links';
