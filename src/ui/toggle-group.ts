import type { Component } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import type { ToggleGroup } from 'effect/ui/kit';
import { cn } from '#lib/cn';

type ToggleGroupParts = Component.Headless.Parts<typeof ToggleGroup>;

export type ToggleGroupVariant = 'default' | 'outline';
export type ToggleGroupSize = 'default' | 'sm' | 'lg';

/**
 * The group. `variant` and `size` are set once here, and the items follow
 * them: `outline` joins the items into one bordered control.
 */
export const ToggleGroupRoot = <Msg>(
  h: Html.H<Msg>,
  toggleGroup: ToggleGroupParts,
  options: {
    readonly variant?: ToggleGroupVariant | undefined;
    readonly size?: ToggleGroupSize | undefined;
    readonly class?: string | undefined;
  } = {}
) =>
  toggleGroup.root(
    h.div
      .class(
        cn(
          'group/toggle-group inline-flex items-center gap-0.5 rounded-md ' +
            'data-[orientation=vertical]:flex-col data-[orientation=vertical]:items-stretch ' +
            'data-[variant=outline]:gap-0 data-[variant=outline]:shadow-sm',
          options.class
        )
      )
      .attrs({
        'data-variant': options.variant ?? 'default',
        'data-size': options.size ?? 'default',
      })
  );

const item =
  'inline-flex h-8.5 min-w-8.5 shrink-0 items-center justify-center gap-1.5 rounded-md border border-transparent ' +
  'bg-transparent px-2 text-[13px] leading-none font-medium whitespace-nowrap text-foreground select-none ' +
  'transition-colors duration-150 hover:bg-muted hover:text-muted-foreground focus-visible:relative focus-visible:z-10 ' +
  'data-[pressed]:bg-brand-soft data-[pressed]:text-brand-soft-foreground ' +
  'data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50 [&_svg]:size-[15px] [&_svg]:shrink-0 ' +
  'group-data-[size=sm]/toggle-group:h-7 group-data-[size=sm]/toggle-group:min-w-7 ' +
  'group-data-[size=sm]/toggle-group:px-1.5 group-data-[size=sm]/toggle-group:text-xs ' +
  'group-data-[size=lg]/toggle-group:h-10 group-data-[size=lg]/toggle-group:min-w-10 ' +
  'group-data-[size=lg]/toggle-group:px-3 group-data-[size=lg]/toggle-group:text-sm ' +
  'group-data-[variant=outline]/toggle-group:rounded-none group-data-[variant=outline]/toggle-group:border-input';

const joined = {
  horizontal:
    'group-data-[variant=outline]/toggle-group:not-first:-ml-px ' +
    'group-data-[variant=outline]/toggle-group:first:rounded-l-md ' +
    'group-data-[variant=outline]/toggle-group:last:rounded-r-md',
  vertical:
    'justify-start group-data-[variant=outline]/toggle-group:not-first:-mt-px ' +
    'group-data-[variant=outline]/toggle-group:first:rounded-t-md ' +
    'group-data-[variant=outline]/toggle-group:last:rounded-b-md',
} as const;

/** One item, for the `value` of an entry in the group's `items` prop. Chain its label or icon as children. */
export const ToggleGroupItem = <Msg>(
  h: Html.H<Msg>,
  toggleGroup: ToggleGroupParts,
  options: { readonly value: string; readonly class?: string | undefined }
) =>
  toggleGroup.item({
    element: h.button.class(
      cn(item, joined[toggleGroup.orientation], options.class)
    ),
    value: options.value,
  });
