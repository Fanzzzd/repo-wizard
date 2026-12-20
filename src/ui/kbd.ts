import type { Html } from 'effect/ui/html';
import { cn } from '#lib/cn';

const base =
  'inline-flex h-5 min-w-5 items-center justify-center gap-0.5 rounded-xs border border-border bg-muted px-1 ' +
  'font-mono text-[12px] leading-none font-medium text-muted-foreground shadow-[inset_0_-1px_0_var(--border)] select-none';

const sizes = {
  sm: 'h-4.5 min-w-4.5 px-0.5 text-[12px]',
  default: '',
  lg: 'h-6 min-w-6 px-1.5 text-xs',
} as const;

export type KbdSize = keyof typeof sizes;

/** A key's classes, for an element that should look like one. */
export const kbdVariants = (
  options: {
    readonly size?: KbdSize | undefined;
    readonly class?: string | undefined;
  } = {}
): string => cn(base, sizes[options.size ?? 'default'], options.class);

/** A keyboard key: `Kbd(h).children("⌘")`. */
export const Kbd = <Msg>(
  h: Html.H<Msg>,
  options: {
    readonly size?: KbdSize | undefined;
    readonly class?: string | undefined;
  } = {}
) => h.kbd.class(kbdVariants(options));

/** Keys pressed together, drawn side by side: `KbdGroup(h, ["⌘", "K"])`. */
export const KbdGroup = <Msg>(
  h: Html.H<Msg>,
  keys: ReadonlyArray<string>,
  options: {
    readonly size?: KbdSize | undefined;
    readonly class?: string | undefined;
  } = {}
) =>
  h.span
    .class(cn('inline-flex items-center gap-1', options.class))
    .children(...keys.map(key => Kbd(h, { size: options.size }).children(key)));
