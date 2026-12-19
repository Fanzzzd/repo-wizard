import type { Component } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import type { ButtonElement, Toolbar } from 'effect/ui/kit';
import { cn } from '#lib/cn';

type ToolbarParts = Component.Headless.Parts<typeof Toolbar>;

interface ClassOption {
  readonly class?: string | undefined;
}

const control =
  'inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-sm border-0 bg-transparent text-[13px] font-medium ' +
  'whitespace-nowrap text-foreground no-underline select-none transition-colors duration-150 ' +
  'hover:bg-accent hover:text-accent-foreground focus-visible:outline-offset-0 ' +
  '[&_svg]:size-4 [&_svg]:shrink-0';

const buttonSizes = {
  icon: 'w-8 px-0',
  text: 'px-2.5',
} as const;

export type ToolbarButtonSize = keyof typeof buttonSizes;

/** The bar. The kit sets `data-orientation`, and a vertical toolbar becomes a column. */
export const ToolbarRoot = <Msg>(
  h: Html.H<Msg>,
  toolbar: Pick<ToolbarParts, 'root'>,
  options: ClassOption & { readonly label: string }
) =>
  toolbar.root(
    h.div
      .class(
        cn(
          'group/toolbar inline-flex items-center gap-1 rounded-lg border bg-background p-1 shadow-sm',
          'data-[orientation=vertical]:flex-col',
          options.class
        )
      )
      .attr('aria-label', options.label)
  );

/**
 * One button of the toolbar. To stack it on another kit part, pass that part as
 * `element`: a toggle group's item, `toggleGroup.item({ element: h.button, value })`,
 * which fills with the brand colour while pressed, or a menu's trigger.
 */
export const ToolbarButton = <Msg>(
  h: Html.H<Msg>,
  toolbar: Pick<ToolbarParts, 'button'>,
  options: ClassOption & {
    readonly value: string;
    readonly size?: ToolbarButtonSize | undefined;
    readonly label?: string | undefined;
    readonly element?: ButtonElement<Msg> | undefined;
  }
) =>
  toolbar.button({
    element: (options.element ?? h.button)
      .class(
        cn(
          control,
          'group data-[disabled]:pointer-events-none data-[disabled]:opacity-45 data-[focusable]:pointer-events-auto',
          'data-[focusable]:data-[disabled]:cursor-not-allowed data-[focusable]:data-[disabled]:hover:bg-transparent',
          'data-[pressed]:bg-brand data-[pressed]:text-brand-foreground',
          'data-[popup-open]:bg-accent',
          buttonSizes[options.size ?? 'icon'],
          options.class
        )
      )
      .attr('aria-label', options.label),
    value: options.value,
  });

/** A link among the toolbar's items. Chain `target` and `rel` on the result. */
export const ToolbarLink = <Msg>(
  h: Html.H<Msg>,
  toolbar: Pick<ToolbarParts, 'link'>,
  options: ClassOption & { readonly value: string; readonly href: string }
) =>
  toolbar.link({
    element: h.a
      .class(
        cn(control, 'px-2.5 font-normal text-muted-foreground', options.class)
      )
      .attr('href', options.href),
    value: options.value,
  });

/** A text input, which goes last in a horizontal toolbar. Chain `.value(...)` and the `input` handler on the result. */
export const ToolbarInput = <Msg>(
  h: Html.H<Msg>,
  toolbar: Pick<ToolbarParts, 'input'>,
  options: ClassOption & {
    readonly value: string;
    readonly type?: string | undefined;
    readonly placeholder?: string | undefined;
    readonly label?: string | undefined;
  }
) =>
  toolbar.input({
    element: h.input
      .class(
        cn(
          'h-8 w-44 rounded-sm border border-input bg-background px-2.5 text-[13px] text-foreground outline-none',
          'transition-colors duration-150 placeholder:text-muted-foreground focus-visible:border-ring',
          'data-[disabled]:opacity-50',
          options.class
        )
      )
      .attrs({
        type: options.type ?? 'text',
        placeholder: options.placeholder,
        'aria-label': options.label ?? options.placeholder,
      }),
    value: options.value,
  });

/** A group of items that can be disabled together, by its entry in the `groups` prop. */
export const ToolbarGroup = <Msg>(
  h: Html.H<Msg>,
  toolbar: Pick<ToolbarParts, 'group'>,
  options: ClassOption & {
    readonly value: string;
    readonly label?: string | undefined;
  }
) =>
  toolbar.group({
    element: h.div
      .class(
        cn(
          'flex items-center gap-0.5 data-[orientation=vertical]:flex-col',
          options.class
        )
      )
      .attr('aria-label', options.label),
    value: options.value,
  });

/** A line between items, across the toolbar's direction. */
export const ToolbarSeparator = <Msg>(
  h: Html.H<Msg>,
  toolbar: Pick<ToolbarParts, 'separator'>,
  options: ClassOption = {}
) =>
  toolbar.separator(
    h.div.class(
      cn(
        'shrink-0 bg-border data-[orientation=horizontal]:my-0.5 data-[orientation=horizontal]:h-px',
        'data-[orientation=horizontal]:w-6 data-[orientation=vertical]:mx-0.5 data-[orientation=vertical]:h-5',
        'data-[orientation=vertical]:w-px',
        options.class
      )
    )
  );
