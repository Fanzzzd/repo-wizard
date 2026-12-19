import type { Html } from 'effect/ui/html';
import { cn } from '#lib/cn';
import { inputVariants } from '#ui/input';

const base =
  'h-auto resize-y py-2 leading-5 disabled:cursor-not-allowed disabled:opacity-50';

const sizes = {
  sm: 'min-h-14 py-1.5 leading-4',
  default: 'min-h-18',
  lg: 'min-h-26 py-2.5 leading-6',
} as const;

export type TextareaSize = keyof typeof sizes;

interface TextareaOptions {
  readonly size?: TextareaSize | undefined;
  /** Grows with its text, between its minimum height and any `max-h-*` you add. */
  readonly autoResize?: boolean | undefined;
  readonly class?: string | undefined;
}

/** The textarea's classes: the input's look, a few lines tall. */
export const textareaVariants = (options: TextareaOptions = {}): string =>
  inputVariants({
    size: options.size,
    class: cn(
      base,
      sizes[options.size ?? 'default'],
      options.autoResize === true && 'field-sizing-content resize-none',
      options.class
    ),
  });

/**
 * A native `<textarea>` with the input's look. Chain its value and what an
 * edit sends: `Textarea(h).value(model.bio).on("input", ({ value }) => UpdatedBio({ value }))`.
 * In a field, wrap it: `field.control(Textarea(h))`.
 */
export const Textarea = <Msg>(h: Html.H<Msg>, options: TextareaOptions = {}) =>
  h.textarea.class(textareaVariants(options));
