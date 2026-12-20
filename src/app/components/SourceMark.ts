import type { H, Slot } from '../types';

export const SourceMark = (h: H, letter: Slot, chosen = false) =>
  h.span
    .class('rw-source-mark')
    .attrs({
      'data-chosen': String(chosen),
      'data-slot': letter,
      'aria-label': chosen ? 'Using ' + letter : letter,
    })
    .children(letter);
