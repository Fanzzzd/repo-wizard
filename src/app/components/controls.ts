import type { View } from 'effect/ui';
import { Button, type ButtonVariant } from '#ui/button';
import { Kbd } from '#ui/kbd';
import { Icon } from '#lib/icons';
import type { IconNode } from 'lucide';
import { Check, ChevronDown, X } from 'lucide';
import { Popover } from 'effect/ui/kit';
import { PopoverPopup, PopoverPositioner } from '#ui/popover';
import { M, type AppMessage, type H, type AppModel } from '../types';

const isMac = () =>
  typeof navigator !== 'undefined' &&
  /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '');
export const modKey = (suffix: string) =>
  isMac() ? '⌘' + suffix : 'Ctrl+' + suffix;
export const icon = (h: H, node: IconNode, size = 16) =>
  Icon(h, node, { size, strokeWidth: 1.75 });
export const key = (h: H, label: string) => Kbd(h).children(label);
export const outlineHelp =
  'Outline sends signatures only, without function bodies.';
/** How one selected file reaches the agent. Only the other mode acts, so
 *  pressing the current one cannot flip it. */
export const sendMode = (h: H, path: string, outline: boolean) =>
  h.div
    .class('rw-segments rw-mode')
    .attrs({ role: 'group', 'aria-label': 'Sent to the agent as' })
    .children(
      ([false, true] as const).map(lite => {
        const segment = h.button.attrs({
          'aria-pressed': lite === outline ? 'true' : 'false',
          title: lite ? outlineHelp : 'Send the whole file.',
        });
        return (
          lite === outline
            ? segment
            : segment.on('click', M.ToggleSkeleton({ path }))
        ).children(lite ? 'Outline' : 'Full');
      })
    );
export const button = (
  h: H,
  label: string,
  onPress: AppMessage,
  node?: IconNode,
  variant: ButtonVariant = 'ghost',
  disabled = false,
  state: { pressed?: boolean; busy?: boolean } = {}
) =>
  Button(h, {
    variant,
    size: 'sm',
    onPress,
    props: { disabled },
    pressed: state.pressed,
    loading: state.busy,
  }).children(node && icon(h, node), label);
export const iconButton = (
  h: H,
  label: string,
  onPress: AppMessage,
  node: IconNode = X,
  disabledReason?: string
) =>
  Button(h, {
    variant: 'ghost',
    size: 'icon-sm',
    class: 'rw-icon-button',
    onPress,
    props: { disabled: !!disabledReason },
  })
    .attrs({
      'aria-label': label,
      title: disabledReason ?? label,
      'aria-description': disabledReason,
    })
    .children(icon(h, node));
export const toggleButton = (
  h: H,
  label: string,
  onPress: AppMessage,
  checked: boolean,
  node?: IconNode
) =>
  h.button
    .class('rw-option')
    .attrs({ 'aria-pressed': checked ? 'true' : 'false' })
    .on('click', onPress)
    .children(
      node && icon(h, node),
      h.span.class('grow').children(label),
      h.span.class('rw-switch').children(h.span())
    );
export const picker = (
  h: H,
  label: string,
  value: string,
  options: readonly { id: string; name: string }[],
  select: (value: string) => AppMessage,
  disabled = false,
  /** Why the choice is fixed, when it is. */
  reason = ''
) =>
  h.label.class('rw-select').children(
    h.select
      .attrs({
        'aria-label': label,
        title:
          (disabled && reason) ||
          (options.find(o => o.id === value)?.name ?? label),
      })
      .value(value)
      .disabled(disabled)
      .on('change', e => select(e.value))
      .children(
        options.map(o => h.option.attr('value', o.id).children(o.name))
      ),
    icon(h, ChevronDown, 13)
  );
export const valueField =
  (field: Extract<AppMessage, { _tag: 'SetField' }>['field']) =>
  ({ value }: { value: string }) =>
    M.SetField({ field, value });
export const input = (
  h: H,
  m: AppModel,
  field: Parameters<typeof valueField>[0],
  placeholder: string
) =>
  h.input
    .class('rw-field')
    .attrs({
      'aria-label': placeholder,
      placeholder,
      autocomplete: 'off',
      spellcheck: 'false',
    })
    .value(m[field] ?? '')
    .on('input', valueField(field));
export const row = (
  h: H,
  title: string,
  onPress: AppMessage,
  node: IconNode,
  checked?: boolean
) =>
  h.button
    .class('rw-option')
    .attr(
      'aria-pressed',
      checked === undefined ? undefined : checked ? 'true' : 'false'
    )
    .on('click', onPress)
    .children(
      icon(h, node),
      h.span.class('truncate grow').children(title),
      checked && icon(h, Check)
    );
export function popover(
  h: H,
  m: AppModel,
  menu: NonNullable<AppModel['menu']>,
  label: string,
  node: IconNode | null,
  body: () => View.Input<AppMessage>,
  options: { text?: string; align?: 'start' | 'end'; disabled?: boolean } = {}
) {
  return Popover(h, {
    key: menu,
    props: {
      open: m.menu === menu,
      side: 'bottom',
      align: options.align ?? 'end',
      sideOffset: 8,
    },
    onEmit: {
      RequestedOpen: () => M.Menu({ menu }),
      RequestedClose: () =>
        m.menu === menu ? M.Menu({ menu: null }) : undefined,
      Settled: () => undefined,
    },
    view: p =>
      h.div.class('flex').children(
        p
          .trigger({
            element: h.button
              .class('rw-menu-trigger')
              .attrs({ title: label, 'aria-label': label })
              .disabled(!!options.disabled),
          })
          .children(
            node && icon(h, node),
            options.text ?? ((menu === 'spells' || menu === 'actions') && label)
          ),
        p.portal(h.div)?.children(
          PopoverPositioner(h, p).children(
            PopoverPopup(h, p, {
              class: 'p-2 gap-1 rw-popup rw-popup-' + menu,
            }).children(p.title(h.h2.class('sr-only')).children(label), body())
          )
        )
      ),
  });
}
