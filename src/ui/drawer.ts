import type { Component } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import type { Drawer, DrawerProvider } from 'effect/ui/kit';
import { cn } from '#lib/cn';

/** What a `Drawer`'s `view` closure receives. */
export type DrawerParts = Component.Headless.Parts<typeof Drawer>;

/** What a `DrawerProvider`'s `view` closure receives. */
export type DrawerProviderParts = Component.Headless.Parts<
  typeof DrawerProvider
>;

interface ClassOption {
  readonly class?: string | undefined;
}

interface LayerOptions extends ClassOption {
  /** Fill the nearest positioned ancestor instead of the screen, for a drawer with `topLayer: false`. */
  readonly contained?: boolean | undefined;
}

// Where the viewport puts the popup, by the direction a swipe dismisses it in.
const viewports = {
  down: 'items-end justify-center',
  up: 'items-start justify-center',
  left: 'items-stretch justify-start',
  right: 'items-stretch justify-end',
} as const;

// The edge the popup sits on, where it slides in from, and a strip of its own
// colour past that edge, so a swipe the other way shows no gap.
const edges = {
  down:
    'w-full max-h-[calc(100%-3rem)] rounded-t-xl border-t ' +
    'data-[ending-style]:translate-y-full data-[starting-style]:translate-y-full ' +
    'after:inset-x-0 after:top-full after:h-[50vh] ' +
    'data-[nested-drawer-open]:translate-y-[calc(var(--nested-drawers)*-14px)]',
  up:
    'w-full max-h-[calc(100%-3rem)] rounded-b-xl border-b ' +
    'data-[ending-style]:-translate-y-full data-[starting-style]:-translate-y-full ' +
    'after:inset-x-0 after:bottom-full after:h-[50vh]',
  left:
    'h-full w-[min(24rem,85%)] border-r ' +
    'data-[ending-style]:-translate-x-full data-[starting-style]:-translate-x-full ' +
    'after:inset-y-0 after:right-full after:w-[50vw]',
  right:
    'h-full w-[min(24rem,85%)] border-l ' +
    'data-[ending-style]:translate-x-full data-[starting-style]:translate-x-full ' +
    'after:inset-y-0 after:left-full after:w-[50vw]',
} as const;

/** The layer that dims the page. It fades with a swipe, and with snap points shows only near full height. */
export const DrawerBackdrop = <Msg>(
  h: Html.H<Msg>,
  drawer: DrawerParts,
  options: LayerOptions = {}
) =>
  drawer.backdrop(
    h.div.class(
      cn(
        options.contained === true ? 'absolute' : 'fixed',
        'inset-0 bg-[color-mix(in_oklab,var(--shadow-color)_45%,transparent)]',
        'opacity-[calc(1-var(--drawer-swipe-progress))] transition-opacity duration-300',
        'data-[ending-style]:opacity-0 data-[starting-style]:opacity-0 data-[swiping]:duration-0',
        options.class
      )
    )
  );

/** Puts the popup on the drawer's edge. Presses pass through it to the backdrop or the page. */
export const DrawerViewport = <Msg>(
  h: Html.H<Msg>,
  drawer: DrawerParts,
  options: LayerOptions = {}
) =>
  drawer.viewport(
    h.div.class(
      cn(
        options.contained === true ? 'absolute' : 'fixed',
        'pointer-events-none inset-0 flex',
        viewports[drawer.swipeDirection],
        options.class
      )
    )
  );

/**
 * The drawer's panel, on the edge named by the drawer's `swipeDirection`.
 * `size: "full"` gives a bottom sheet its full height, which snap points need.
 */
export const DrawerPopup = <Msg>(
  h: Html.H<Msg>,
  drawer: DrawerParts,
  options: ClassOption & { readonly size?: 'auto' | 'full' | undefined } = {}
) =>
  drawer.popup(
    h.div.class(
      cn(
        'pointer-events-auto relative flex touch-none flex-col bg-popover text-sm text-foreground shadow-float outline-none',
        'translate-x-[var(--drawer-swipe-movement-x)]',
        'translate-y-[calc(var(--drawer-snap-point-offset)+var(--drawer-swipe-movement-y))]',
        'scale-[calc(1-0.04*var(--nested-drawers))] data-[nested-drawer-open]:brightness-95',
        'transition-[translate,scale,filter] duration-300 ease-[cubic-bezier(0.32,0.72,0,1)]',
        'data-[ending-style]:duration-[calc(var(--drawer-swipe-strength)*300ms)]',
        'after:pointer-events-none after:absolute after:bg-inherit',
        edges[drawer.swipeDirection],
        options.size === 'full' && 'h-[calc(100%-3rem)]',
        options.class
      )
    )
  );

/** The grab bar at the top of a bottom sheet. */
export const DrawerHandle = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.div.class(
    cn('mx-auto mt-3 h-1 w-10 shrink-0 rounded-full bg-border', options.class)
  );

/** The grab bar as a button that moves the sheet to its next snap point. Give it an `aria-label`. */
export const DrawerSnapHandle = <Msg>(
  h: Html.H<Msg>,
  drawer: DrawerParts,
  options: ClassOption = {}
) =>
  drawer.snapTrigger(
    h.button.class(
      cn(
        'mx-auto mt-1 flex h-7 w-16 shrink-0 items-center justify-center rounded-sm',
        'after:h-1 after:w-10 after:rounded-full after:bg-border after:transition-colors hover:after:bg-muted-foreground',
        options.class
      )
    )
  );

/** A live region that reads the current snap point to screen readers. It shows nothing. */
export const DrawerSnapStatus = <Msg>(h: Html.H<Msg>, drawer: DrawerParts) =>
  drawer.snapStatus(h.div.class('sr-only'));

/** The column inside the popup, kept to a readable width on a wide screen. */
export const DrawerContent = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.div.class(
    cn(
      'mx-auto flex min-h-0 w-full max-w-md flex-1 flex-col gap-4 p-5',
      options.class
    )
  );

export const DrawerHeader = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.div.class(cn('flex flex-col gap-1.5', options.class));

export const DrawerTitle = <Msg>(
  h: Html.H<Msg>,
  drawer: DrawerParts,
  options: ClassOption = {}
) =>
  drawer.title(
    h.h2.class(
      cn(
        'm-0 border-0 p-0 text-[16px] leading-snug font-semibold tracking-tight',
        options.class
      )
    )
  );

export const DrawerDescription = <Msg>(
  h: Html.H<Msg>,
  drawer: DrawerParts,
  options: ClassOption = {}
) =>
  drawer.description(
    h.p.class(
      cn('m-0 text-[13px] leading-normal text-muted-foreground', options.class)
    )
  );

/** A scrolling area in the popup. Inside it a mouse drag selects text and a touch scrolls, instead of swiping. */
export const DrawerScrollArea = <Msg>(
  h: Html.H<Msg>,
  drawer: DrawerParts,
  options: ClassOption = {}
) =>
  drawer.content(
    h.div.class(
      cn(
        '-mx-5 min-h-0 flex-1 touch-pan-y overflow-y-auto border-t px-5 py-3',
        options.class
      )
    )
  );

export const DrawerFooter = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.div.class(
    cn('mt-auto flex flex-wrap items-center justify-end gap-2', options.class)
  );

/** The page around the drawers of a `DrawerProvider`: it steps back while one is open, and follows a swipe. */
export const DrawerIndent = <Msg>(
  h: Html.H<Msg>,
  drawerProvider: DrawerProviderParts,
  options: ClassOption = {}
) =>
  drawerProvider.indent(
    h.div.class(
      cn(
        'relative h-full origin-top bg-background',
        'transition-[scale,translate,border-radius] duration-300 ease-[cubic-bezier(0.32,0.72,0,1)]',
        'data-[active]:translate-y-[calc(10px*(1-var(--drawer-swipe-progress)))]',
        'data-[active]:scale-[calc(0.94+0.06*var(--drawer-swipe-progress))] data-[active]:rounded-xl',
        options.class
      )
    )
  );

/** What shows around the indent while it has stepped back. */
export const DrawerIndentBackground = <Msg>(
  h: Html.H<Msg>,
  drawerProvider: DrawerProviderParts,
  options: ClassOption = {}
) =>
  drawerProvider.indentBackground(
    h.div.class(cn('absolute inset-0 bg-[var(--shadow-color)]', options.class))
  );
