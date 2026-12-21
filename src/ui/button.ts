import {
  Button as KitButton,
  type ButtonElement,
  type ButtonProps,
} from 'effect/ui/kit';
import { cn } from '#lib/cn';

const base =
  'inline-flex h-[max(var(--control-size),var(--control-floor))] min-h-[max(var(--control-size),var(--control-floor))] shrink-0 items-center justify-center gap-2 rounded-md border border-transparent px-3 ' +
  'text-sm leading-5 font-semibold whitespace-nowrap no-underline select-none ' +
  'transition-colors duration-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring ' +
  'data-[disabled]:cursor-not-allowed data-[disabled]:bg-muted data-[disabled]:text-disabled [&_svg]:size-4 [&_svg]:shrink-0 ' +
  'data-[loading]:before:size-3 data-[loading]:before:animate-spin data-[loading]:before:rounded-full ' +
  'data-[loading]:before:border-2 data-[loading]:before:border-current data-[loading]:before:border-r-transparent';

const solid =
  'bg-brand-soft text-brand-soft-foreground enabled:hover:bg-brand-hover enabled:active:bg-brand-pressed';
const variants = {
  default: solid,
  secondary: 'bg-secondary text-secondary-foreground enabled:hover:bg-muted',
  outline:
    'border-input bg-card text-foreground enabled:hover:bg-accent enabled:active:bg-muted',
  ghost: 'text-foreground enabled:hover:bg-accent enabled:active:bg-muted',
  brand: solid,
  destructive:
    'bg-destructive text-destructive-foreground enabled:hover:underline',
  link: 'px-0 text-brand underline underline-offset-4',
} as const;

const sizes = {
  default: '',
  sm: 'px-2',
  lg: 'h-11 px-5',
  icon: 'w-[max(var(--control-size),var(--control-floor))] px-0',
  'icon-sm': 'w-[max(var(--control-size),var(--control-floor))] px-0',
} as const;

export type ButtonVariant = keyof typeof variants;
type ButtonSize = keyof typeof sizes;

/** The button's classes, for an element that should look like one: a link, a kit trigger. */
export const buttonVariants = (
  options: {
    readonly variant?: ButtonVariant | undefined;
    readonly size?: ButtonSize | undefined;
    readonly class?: string | undefined;
  } = {}
): string =>
  cn(
    base,
    variants[options.variant ?? 'default'],
    sizes[options.size ?? 'default'],
    options.class
  );

/**
 * The kit's Button with a look. Pass the message for a press as `onPress`
 * and chain the label: `Button(h, { variant: "outline", onPress }).children("Save")`.
 * `loading` shows a spinner and keeps the button focusable while it's disabled.
 */
export const Button = <Msg, R = never>(
  h: { readonly button: ButtonElement<Msg> },
  options: {
    readonly variant?: ButtonVariant | undefined;
    readonly size?: ButtonSize | undefined;
    readonly class?: string | undefined;
    readonly pressed?: boolean | undefined;
    readonly loading?: boolean | undefined;
    readonly element?: ButtonElement<Msg, R> | undefined;
    readonly props?: ButtonProps | undefined;
    readonly onPress?: NoInfer<Msg> | undefined;
  } = {}
): ButtonElement<Msg, R> =>
  KitButton<Msg, R>(h, {
    element: options.element,
    onPress: options.onPress,
    props:
      options.loading === true
        ? { ...options.props, disabled: true, focusableWhenDisabled: true }
        : options.props,
  })
    .class(buttonVariants(options))
    .attr(
      'aria-pressed',
      options.pressed === undefined
        ? undefined
        : options.pressed
          ? 'true'
          : 'false'
    )
    .attr('aria-busy', options.loading ? 'true' : undefined)
    .attr('data-loading', options.loading === true ? '' : undefined);
