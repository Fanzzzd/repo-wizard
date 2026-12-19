import type { Component } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import type { Menu, MenuTriggerOptions } from 'effect/ui/kit';
import { cn } from '#lib/cn';
import {
  type ButtonSize,
  type ButtonVariant,
  buttonVariants,
} from '#ui/button';

/** What a `Menu`'s `view` closure receives. A `ContextMenu`'s parts fit the item helpers too. */
export type MenuParts = Component.Headless.Parts<typeof Menu>;

interface ClassOption {
  readonly class?: string | undefined;
}

const popup =
  'max-h-[var(--available-height)] max-w-[min(320px,var(--available-width))] min-w-[200px] origin-[var(--transform-origin)] ' +
  'overflow-y-auto rounded-lg border bg-popover p-1 text-[13px] leading-snug text-foreground shadow-float outline-none ' +
  'transition-[opacity,scale] duration-150 ease-out data-[nested]:min-w-[150px] ' +
  'data-[starting-style]:scale-95 data-[starting-style]:opacity-0 ' +
  'data-[ending-style]:scale-95 data-[ending-style]:opacity-0 data-[ending-style]:duration-100 ' +
  'data-[instant]:transition-none';

const item =
  'relative flex min-h-[30px] cursor-default items-center gap-2 rounded-sm px-2 whitespace-nowrap text-foreground ' +
  'no-underline outline-none select-none data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground ' +
  'data-[popup-open]:bg-accent data-[disabled]:opacity-45 ' +
  '[&_svg]:size-[15px] [&_svg]:shrink-0 [&_svg]:text-muted-foreground';

const itemVariants = {
  default: '',
  destructive:
    'text-destructive data-[highlighted]:bg-destructive/10 data-[highlighted]:text-destructive [&_svg]:text-destructive',
} as const;

const inset = 'pl-[30px]';

const tick =
  'before:absolute before:top-1/2 before:left-[10px] before:h-[5px] before:w-[9px] before:-translate-y-[70%] ' +
  "before:-rotate-45 before:border-b-2 before:border-l-2 before:border-brand before:opacity-0 before:content-[''] " +
  'data-[checked]:before:opacity-100';

const dot =
  'before:absolute before:top-1/2 before:left-[12px] before:size-1.5 before:-translate-y-1/2 before:rounded-full ' +
  "before:bg-brand before:opacity-0 before:content-[''] data-[checked]:before:opacity-100";

const submenuArrow =
  'after:ml-auto after:size-1.5 after:-translate-x-0.5 after:rotate-45 after:border-t-[1.5px] after:border-r-[1.5px] ' +
  "after:border-muted-foreground after:content-['']";

export type MenuItemVariant = keyof typeof itemVariants;

/** The button that opens the menu. It looks like an outline `Button` unless `variant` says otherwise. */
export const MenuTrigger = <Msg>(
  h: Html.H<Msg>,
  menu: Pick<MenuParts, 'trigger'>,
  options: MenuTriggerOptions &
    ClassOption & {
      readonly variant?: ButtonVariant | undefined;
      readonly size?: ButtonSize | undefined;
    } = {}
) => {
  const { class: className, size, variant = 'outline', ...trigger } = options;
  return menu.trigger({
    ...trigger,
    element: h.button.class(
      buttonVariants({ variant, size, class: cn('group', className) })
    ),
  });
};

/** A chevron for inside a trigger. It turns while the trigger's popup is open. */
export const MenuChevron = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.span
    .attr('aria-hidden', 'true')
    .class(
      cn(
        'mr-0.5 ml-1 size-1.5 -translate-y-px rotate-45 border-r-[1.5px] border-b-[1.5px] border-current opacity-60',
        'transition-[rotate,translate] duration-150 group-data-[popup-open]:translate-y-0.5 group-data-[popup-open]:rotate-[225deg]',
        options.class
      )
    );

/** The popover the menu places next to its trigger. Put a `MenuPopup` inside. */
export const MenuPositioner = <Msg>(
  h: Html.H<Msg>,
  menu: Pick<MenuParts, 'positioner'>,
  options: ClassOption = {}
) => menu.positioner(h.div.class(cn('outline-none', options.class)));

/** The panel with the items. */
export const MenuPopup = <Msg>(
  h: Html.H<Msg>,
  menu: Pick<MenuParts, 'popup'>,
  options: ClassOption = {}
) => menu.popup(h.div.class(cn(popup, options.class)));

/** An action. `inset` lines its label up with checkbox and radio items. */
export const MenuItem = <Msg>(
  h: Html.H<Msg>,
  menu: Pick<MenuParts, 'item'>,
  options: ClassOption & {
    readonly value: string;
    readonly variant?: MenuItemVariant | undefined;
    readonly inset?: boolean | undefined;
    readonly closeOnClick?: boolean | undefined;
  }
) =>
  menu.item({
    element: h.div.class(
      cn(
        item,
        itemVariants[options.variant ?? 'default'],
        options.inset === true && inset,
        options.class
      )
    ),
    value: options.value,
    closeOnClick: options.closeOnClick,
  });

/** An item that is a real link. Chain `target` and `rel` on the result. */
export const MenuLinkItem = <Msg>(
  h: Html.H<Msg>,
  menu: Pick<MenuParts, 'linkItem'>,
  options: ClassOption & {
    readonly value: string;
    readonly href: string;
    readonly closeOnClick?: boolean | undefined;
  }
) =>
  menu.linkItem({
    element: h.a.class(cn(item, options.class)).attr('href', options.href),
    value: options.value,
    closeOnClick: options.closeOnClick,
  });

/**
 * An item with a tick while it is checked. The tick is drawn from `data-checked`;
 * the item is checked when its entry in the menu's `items` has `checked: true`.
 */
export const MenuCheckboxItem = <Msg>(
  h: Html.H<Msg>,
  menu: Pick<MenuParts, 'checkboxItem'>,
  options: ClassOption & {
    readonly value: string;
    readonly closeOnClick?: boolean | undefined;
  }
) =>
  menu.checkboxItem({
    element: h.div.class(cn(item, inset, tick, options.class)),
    value: options.value,
    closeOnClick: options.closeOnClick,
  });

/** The group around radio items. Mark the checked one with `checked: true` in the menu's `items`. */
export const MenuRadioGroup = <Msg>(
  h: Html.H<Msg>,
  menu: Pick<MenuParts, 'radioGroup'>,
  options: ClassOption & { readonly label?: string | undefined } = {}
) =>
  menu.radioGroup(
    h.div.class(cn(options.class)).attr('aria-label', options.label)
  );

/** An item with a dot while it is the checked one of its `MenuRadioGroup`. */
export const MenuRadioItem = <Msg>(
  h: Html.H<Msg>,
  menu: Pick<MenuParts, 'radioItem'>,
  options: ClassOption & {
    readonly value: string;
    readonly closeOnClick?: boolean | undefined;
  }
) =>
  menu.radioItem({
    element: h.div.class(cn(item, inset, dot, options.class)),
    value: options.value,
    closeOnClick: options.closeOnClick,
  });

/** The parent menu's item that opens `submenu`, a `Menu` with `parentItem` drawn inside the popup. */
export const MenuSubTrigger = <Msg>(
  h: Html.H<Msg>,
  menu: Pick<MenuParts, 'item'>,
  submenu: Pick<MenuParts, 'submenuTrigger'>,
  options: ClassOption & {
    readonly value: string;
    readonly inset?: boolean | undefined;
  }
) =>
  menu.item({
    element: submenu.submenuTrigger(
      h.div.class(
        cn(item, submenuArrow, options.inset === true && inset, options.class)
      )
    ),
    value: options.value,
  });

/** A group of items. Give its `MenuLabel` the same `group`. */
export const MenuGroup = <Msg>(
  h: Html.H<Msg>,
  menu: Pick<MenuParts, 'group'>,
  options: ClassOption & { readonly group: string }
) =>
  menu.group({ element: h.div.class(cn(options.class)), group: options.group });

/** The small heading of a group. */
export const MenuLabel = <Msg>(
  h: Html.H<Msg>,
  menu: Pick<MenuParts, 'groupLabel'>,
  options: ClassOption & { readonly group: string }
) =>
  menu.groupLabel({
    element: h.div.class(
      cn(
        'px-2 pt-1.5 pb-1 text-xs font-medium text-muted-foreground',
        options.class
      )
    ),
    group: options.group,
  });

/** A line between items. */
export const MenuSeparator = <Msg>(
  h: Html.H<Msg>,
  menu: Pick<MenuParts, 'separator'>,
  options: ClassOption = {}
) =>
  menu.separator(h.div.class(cn('-mx-1 my-1 h-px bg-border', options.class)));

/** A keyboard hint at the end of an item. */
export const MenuShortcut = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.span.class(
    cn(
      'ml-auto pl-5 text-xs tracking-wider text-muted-foreground',
      options.class
    )
  );

/** The filter's input, at the top of the popup. The menu needs a `query` prop to filter. */
export const MenuInput = <Msg>(
  h: Html.H<Msg>,
  menu: Pick<MenuParts, 'input'>,
  options: ClassOption & {
    readonly placeholder?: string | undefined;
    readonly label?: string | undefined;
  } = {}
) =>
  menu.input(
    h.input
      .class(
        cn(
          '-mx-1 -mt-1 mb-1 block h-[34px] w-[calc(100%+0.5rem)] border-b bg-transparent px-3 outline-none',
          'placeholder:text-muted-foreground',
          options.class
        )
      )
      .attrs({
        placeholder: options.placeholder,
        'aria-label': options.label ?? options.placeholder,
      })
  );

/** The element around the items of a filtering menu. */
export const MenuList = <Msg>(
  h: Html.H<Msg>,
  menu: Pick<MenuParts, 'list'>,
  options: ClassOption = {}
) => menu.list(h.div.class(cn('outline-none', options.class)));

/** Shown while the filter matches nothing, and `undefined` otherwise. */
export const MenuEmpty = <Msg>(
  h: Html.H<Msg>,
  menu: Pick<MenuParts, 'empty'>,
  options: ClassOption = {}
) =>
  menu.empty(
    h.div.class(
      cn('px-2 py-3.5 text-center text-muted-foreground', options.class)
    )
  );
