import type { Component } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import type { ScrollArea, ScrollAreaOrientation } from 'effect/ui/kit';
import { cn } from '#lib/cn';

type ScrollAreaParts = Component.Headless.Parts<typeof ScrollArea>;

// Each mask is one literal, so Tailwind's scanner sees the whole class.
const fades = {
  none: '',
  y: '[mask-image:linear-gradient(to_bottom,transparent,black_min(40px,var(--scroll-area-overflow-y-start,0px)),black_calc(100%_-_min(40px,var(--scroll-area-overflow-y-end,0px))),transparent)]',
  x: '[mask-image:linear-gradient(to_right,transparent,black_min(40px,var(--scroll-area-overflow-x-start,0px)),black_calc(100%_-_min(40px,var(--scroll-area-overflow-x-end,0px))),transparent)]',
} as const;

const visibilities = {
  hover: 'opacity-0 data-[hovering]:opacity-100 data-[scrolling]:opacity-100',
  always: 'opacity-100',
} as const;

export type ScrollAreaFade = keyof typeof fades;
export type ScrollAreaScrollbarVisibility = keyof typeof visibilities;

interface ClassOption {
  readonly class?: string | undefined;
}

/** The frame. Give it a size with `class`: `ScrollAreaRoot(h, scrollArea, { class: "h-64 w-56" })`. */
export const ScrollAreaRoot = <Msg>(
  h: Html.H<Msg>,
  scrollArea: ScrollAreaParts,
  options: ClassOption = {}
) =>
  scrollArea.root(
    h.div.class(
      cn('overflow-hidden rounded-md border bg-background', options.class)
    )
  );

/**
 * The element that scrolls. `fade` masks the edges the content overflows,
 * from the kit's `--scroll-area-overflow-*` variables, so an edge with nothing
 * beyond it stays sharp.
 */
export const ScrollAreaViewport = <Msg>(
  h: Html.H<Msg>,
  scrollArea: ScrollAreaParts,
  options: ClassOption & { readonly fade?: ScrollAreaFade | undefined } = {}
) =>
  scrollArea.viewport(
    h.div.class(
      cn(
        'size-full overscroll-contain rounded-[inherit] -outline-offset-2 [&::-webkit-scrollbar]:hidden',
        fades[options.fade ?? 'none'],
        options.class
      )
    )
  );

/** The content. Padding goes here, not on the viewport. */
export const ScrollAreaContent = <Msg>(
  h: Html.H<Msg>,
  scrollArea: ScrollAreaParts,
  options: ClassOption = {}
) => scrollArea.content(h.div.class(cn(options.class)));

/**
 * A scrollbar with its thumb. `undefined` while its axis doesn't overflow,
 * unless `keepMounted`. It shows on hover and while scrolling, or always.
 */
export const ScrollAreaScrollbar = <Msg>(
  h: Html.H<Msg>,
  scrollArea: ScrollAreaParts,
  options: ClassOption & {
    readonly orientation?: ScrollAreaOrientation | undefined;
    readonly keepMounted?: boolean | undefined;
    readonly visibility?: ScrollAreaScrollbarVisibility | undefined;
  } = {}
) =>
  scrollArea.scrollbar({
    orientation: options.orientation,
    keepMounted: options.keepMounted,
    element: h.div.class(
      cn(
        'z-10 flex touch-none p-0.5 transition-opacity duration-150 select-none ' +
          'data-[orientation=horizontal]:h-2.5 data-[orientation=horizontal]:flex-col ' +
          'data-[orientation=vertical]:w-2.5',
        visibilities[options.visibility ?? 'hover'],
        options.class
      )
    ),
    thumb: h.div.class(
      'flex-1 rounded-full bg-foreground/25 transition-colors duration-150 hover:bg-foreground/40 ' +
        'data-[scrolling]:bg-foreground/40'
    ),
  });

/** The square where two scrollbars meet. `undefined` unless both axes overflow. */
export const ScrollAreaCorner = <Msg>(
  h: Html.H<Msg>,
  scrollArea: ScrollAreaParts,
  options: ClassOption = {}
) => scrollArea.corner(h.div.class(cn('bg-transparent', options.class)));
