import type { Component } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import type { Popover } from 'effect/ui/kit';
import { cn } from '#lib/cn';

/** What a `Popover`'s `view` closure receives. */
type PopoverParts = Component.Headless.Parts<typeof Popover>;

interface ClassOption {
  readonly class?: string | undefined;
}

const sizes = {
  sm: 'w-56',
  default: 'w-72',
  auto: 'w-auto',
} as const;

type PopoverSize = keyof typeof sizes;

/** The box the kit places next to the trigger. The popover's `sideOffset` is its padding. */
export const PopoverPositioner = <Msg>(
  h: Html.H<Msg>,
  popover: PopoverParts,
  options: ClassOption = {}
) => popover.positioner(h.div.class(cn('z-50 outline-none', options.class)));

export const PopoverPopup = <Msg>(
  h: Html.H<Msg>,
  popover: PopoverParts,
  options: ClassOption & { readonly size?: PopoverSize | undefined } = {}
) =>
  popover.popup(
    h.div.class(
      cn(
        'relative flex origin-[var(--transform-origin)] flex-col gap-2 rounded-lg border bg-popover p-4 text-[13px]',
        'text-foreground shadow-float outline-none',
        'h-[var(--popup-height,auto)] transition-[opacity,scale,height] duration-150 ease-out',
        'data-[ending-style]:scale-95 data-[ending-style]:opacity-0',
        'data-[starting-style]:scale-95 data-[starting-style]:opacity-0',
        'data-[instant]:duration-0',
        sizes[options.size ?? 'default'],
        options.class
      )
    )
  );
