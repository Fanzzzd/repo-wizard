import type { Component } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import type { Tooltip } from 'effect/ui/kit';
import { cn } from '#lib/cn';

/** What a `Tooltip`'s `view` closure receives. */
export type TooltipParts = Component.Headless.Parts<typeof Tooltip>;

interface ClassOption {
  readonly class?: string | undefined;
}

const variants = {
  default:
    'bg-primary px-2.5 py-1.5 text-xs font-medium text-primary-foreground',
  rich: 'max-w-64 border bg-popover p-3 text-xs leading-relaxed text-foreground shadow-float',
} as const;

export type TooltipVariant = keyof typeof variants;

/**
 * The box the kit places next to the trigger. The tooltip's `sideOffset` is its padding.
 * It stays displayed for the length of the popup's exit transition.
 */
export const TooltipPositioner = <Msg>(
  h: Html.H<Msg>,
  tooltip: TooltipParts,
  options: ClassOption = {}
) =>
  tooltip.positioner(
    h.div.class(
      cn(
        'transition-[display,overlay] transition-discrete duration-150',
        options.class
      )
    )
  );

/** The bubble. `variant: "rich"` is a small card for more than a label. */
export const TooltipPopup = <Msg>(
  h: Html.H<Msg>,
  tooltip: TooltipParts,
  options: ClassOption & { readonly variant?: TooltipVariant | undefined } = {}
) =>
  tooltip.popup(
    h.div.class(
      cn(
        'relative flex origin-[var(--transform-origin)] items-center gap-2 rounded-sm whitespace-nowrap',
        'transition-[opacity,scale] duration-150 ease-out',
        'data-[closed]:scale-95 data-[closed]:opacity-0 starting:scale-95 starting:opacity-0',
        'data-[instant]:duration-0',
        variants[options.variant ?? 'default'],
        options.variant === 'rich' &&
          'flex-col items-stretch gap-1.5 rounded-lg whitespace-normal',
        options.class
      )
    )
  );

/** A small diamond on the popup's edge, in the default variant's colour. The kit points it at the trigger. */
export const TooltipArrow = <Msg>(
  h: Html.H<Msg>,
  tooltip: TooltipParts,
  options: ClassOption = {}
) =>
  tooltip.arrow(
    h.div.class(
      cn(
        'size-2 rotate-45 rounded-[1px] bg-primary',
        'data-[side=bottom]:-top-1 data-[side=left]:-right-1 data-[side=right]:-left-1 data-[side=top]:-bottom-1',
        options.class
      )
    )
  );

/** A keyboard shortcut inside a tooltip. */
export const TooltipShortcut = <Msg>(
  h: Html.H<Msg>,
  options: ClassOption = {}
) =>
  h.kbd.class(
    cn(
      'rounded-xs bg-primary-foreground/15 px-1 py-px font-mono text-[11px]',
      options.class
    )
  );
