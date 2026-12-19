import type { Html } from 'effect/ui/html';
import { cn } from '#lib/cn';

interface ClassOption {
  readonly class?: string | undefined;
}

const variants = {
  default: 'border bg-card shadow-sm',
  outline: 'border bg-transparent',
  muted: 'border border-transparent bg-muted',
} as const;

const sizes = {
  default: 'gap-5 py-5',
  sm: 'gap-3.5 py-3.5',
} as const;

export type CardVariant = keyof typeof variants;
export type CardSize = keyof typeof sizes;

const inline = 'px-5 group-data-[size=sm]/card:px-4';

/** The card's classes, for an element that should look like one, such as a link. */
export const cardVariants = (
  options: ClassOption & {
    readonly variant?: CardVariant | undefined;
    readonly size?: CardSize | undefined;
  } = {}
): string =>
  cn(
    'group/card flex flex-col overflow-hidden rounded-lg text-[13px] text-foreground',
    variants[options.variant ?? 'default'],
    sizes[options.size ?? 'default'],
    options.class
  );

/**
 * The card's box. `size: "sm"` tightens the padding of every part inside it:
 * `Card(h).children(CardHeader(h).children(CardTitle(h).children("Team")), CardContent(h).children(...))`.
 */
export const Card = <Msg>(
  h: Html.H<Msg>,
  options: ClassOption & {
    readonly variant?: CardVariant | undefined;
    readonly size?: CardSize | undefined;
  } = {}
) =>
  h.div
    .class(cardVariants(options))
    .attr('data-size', options.size ?? 'default');

/** The title, the description and an optional `CardAction`, which takes the top right corner. */
export const CardHeader = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.div
    .attr('data-slot', 'card-header')
    .class(
      cn(
        'grid auto-rows-min grid-cols-[minmax(0,1fr)] items-start gap-1',
        'has-[>[data-slot=card-action]]:grid-cols-[minmax(0,1fr)_auto]',
        inline,
        options.class
      )
    );

export const CardTitle = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.h3.class(
    cn(
      'm-0 text-[15px] leading-snug font-semibold tracking-tight',
      options.class
    )
  );

export const CardDescription = <Msg>(
  h: Html.H<Msg>,
  options: ClassOption = {}
) =>
  h.p.class(
    cn('m-0 text-[13px] leading-normal text-muted-foreground', options.class)
  );

/** A button or menu in the header's top right corner. */
export const CardAction = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.div
    .attr('data-slot', 'card-action')
    .class(
      cn(
        'col-start-2 row-span-2 row-start-1 flex items-center gap-1 self-start justify-self-end',
        options.class
      )
    );

export const CardContent = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.div.class(cn(inline, options.class));

/** The row at the bottom, usually for actions. `border` draws a line above it. */
export const CardFooter = <Msg>(
  h: Html.H<Msg>,
  options: ClassOption & { readonly border?: boolean | undefined } = {}
) =>
  h.div.class(
    cn(
      'flex items-center gap-2',
      inline,
      options.border === true && 'border-t pt-4 group-data-[size=sm]/card:pt-3',
      options.class
    )
  );

/** An image or illustration that runs to the card's edges. Put it first, and give the card `class: "pt-0"`. */
export const CardMedia = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.div.class(
    cn(
      'overflow-hidden border-b [&>img]:block [&>img]:size-full [&>img]:object-cover',
      options.class
    )
  );
