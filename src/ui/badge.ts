import type { Html } from 'effect/ui/html';
import { cn } from '#lib/cn';

const base =
  'inline-flex w-fit shrink-0 items-center justify-center gap-1 rounded-full border border-transparent ' +
  'font-medium leading-none whitespace-nowrap tabular-nums no-underline outline-none select-none ' +
  'transition-[background-color,border-color,color] duration-150 [&_svg]:shrink-0 ' +
  'focus-visible:ring-3 focus-visible:ring-ring/20 focus-visible:border-ring';

const variants = {
  default: 'bg-primary text-primary-foreground [a&]:hover:bg-primary/85',
  secondary: 'bg-secondary text-secondary-foreground [a&]:hover:bg-accent',
  outline: 'border-border bg-background text-foreground [a&]:hover:bg-accent',
  brand: 'bg-brand-soft text-brand-soft-foreground [a&]:hover:bg-brand-soft/85',
  destructive:
    'bg-destructive/10 text-destructive [a&]:hover:bg-destructive/15',
  success: 'bg-success/12 text-success [a&]:hover:bg-success/18',
  warning: 'bg-warning/14 text-warning [a&]:hover:bg-warning/20',
} as const;

const sizes = {
  sm: 'h-4.5 px-1.5 text-[10px] [&_svg]:size-2.5',
  default: 'h-5 px-2 text-[11px] [&_svg]:size-3',
  lg: 'h-6 px-2.5 text-xs [&_svg]:size-3.5',
} as const;

export type BadgeVariant = keyof typeof variants;
export type BadgeSize = keyof typeof sizes;

interface BadgeOptions {
  readonly variant?: BadgeVariant | undefined;
  readonly size?: BadgeSize | undefined;
  readonly class?: string | undefined;
}

/** The badge's classes, for an element that should look like one: a link, a count on a button. */
export const badgeVariants = (options: BadgeOptions = {}): string =>
  cn(
    base,
    variants[options.variant ?? 'default'],
    sizes[options.size ?? 'default'],
    options.class
  );

/** A short label: `Badge(h, { variant: "success" }).children("Paid")`. */
export const Badge = <Msg>(h: Html.H<Msg>, options: BadgeOptions = {}) =>
  h.span.class(badgeVariants(options));

/** A dot in the badge's colour, before its label. */
export const BadgeDot = <Msg>(
  h: Html.H<Msg>,
  options: { readonly class?: string | undefined } = {}
) =>
  h.span
    .class(cn('size-1.5 shrink-0 rounded-full bg-current', options.class))
    .attr('aria-hidden', 'true');

/**
 * A small button at the end of the badge that removes it. Chain what a
 * press sends: `BadgeRemove(h, { label: "Remove design" }).on("click", RemovedTag({ tag }))`.
 */
export const BadgeRemove = <Msg>(
  h: Html.H<Msg>,
  options: { readonly label: string; readonly class?: string | undefined }
) =>
  h.button
    .class(
      cn(
        '-mr-1 inline-flex size-3.5 shrink-0 cursor-pointer items-center justify-center rounded-full opacity-60 outline-none',
        'transition-[background-color,opacity] duration-150 hover:bg-current/15 hover:opacity-100',
        'focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/40 [&_svg]:size-2.5',
        options.class
      )
    )
    .attrs({ type: 'button', 'aria-label': options.label })
    .children(
      h
        .el('svg')
        .attrs({
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          'stroke-width': '3',
          'stroke-linecap': 'round',
          'aria-hidden': 'true',
        })
        .children(h.el('path').attr('d', 'M6 6l12 12M18 6L6 18'))
    );
