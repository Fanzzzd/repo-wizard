import { Effect, Schema } from 'effect';
import { Mount } from 'effect/ui';
import type { H } from '../types';

const parts = Schema.Literals(['explorer', 'composer', 'selection']);
type Part = typeof parts.Type;

// Keep drag frames local to the grid. Monaco already observes its container.
export const ResizePane = Mount.make(
  'ResizePane',
  { args: { part: parts } },
  (handle: HTMLElement, { part }) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const panel = handle.parentElement!;
        const css = '--' + part + '-size',
          key = 'repo-wizard.' + part;
        const vertical = part === 'selection',
          sign = part === 'explorer' ? 1 : -1;
        const size = () => (vertical ? panel.offsetHeight : panel.offsetWidth);
        const store = () => {
          try {
            localStorage.setItem(key, panel.style.getPropertyValue(css));
          } catch {
            /* Private browsing. */
          }
        };
        const apply = (value: number) => {
          panel.style.setProperty(css, Math.max(0, value) + 'px');
          // The CSS clamp accounts for the other panels and current window size.
          panel.style.setProperty(css, size() + 'px');
        };
        try {
          const saved = localStorage.getItem(key);
          if (saved && /^\d+px$/.test(saved))
            panel.style.setProperty(css, saved);
        } catch {
          /* Use responsive defaults. */
        }
        const pos = (e: PointerEvent) => (vertical ? e.clientY : e.clientX);
        let origin = 0;
        const down = (e: PointerEvent) => {
          if (e.button !== 0) return;
          origin = size() - sign * pos(e);
          handle.setPointerCapture(e.pointerId);
        };
        const move = (e: PointerEvent) => {
          if (handle.hasPointerCapture(e.pointerId))
            apply(origin + sign * pos(e));
        };
        const reset = () => {
          panel.style.removeProperty(css);
          store();
        };
        const press = (e: KeyboardEvent) => {
          const keys = vertical
            ? ['ArrowUp', 'ArrowDown']
            : ['ArrowLeft', 'ArrowRight'];
          if (e.key === 'Enter') reset();
          else if (keys.includes(e.key)) {
            apply(size() + sign * (keys[0] === e.key ? -16 : 16));
            store();
          } else return;
          e.preventDefault();
        };
        const observer = new ResizeObserver(() => {
          const total = vertical
            ? panel.parentElement!.offsetHeight
            : panel.parentElement!.offsetWidth;
          if (total)
            handle.setAttribute(
              'aria-valuenow',
              String(Math.round((size() * 100) / total))
            );
        });
        observer.observe(panel);
        handle.addEventListener('pointerdown', down);
        handle.addEventListener('pointermove', move);
        handle.addEventListener('lostpointercapture', store);
        handle.addEventListener('dblclick', reset);
        handle.addEventListener('keydown', press);
        return () => {
          observer.disconnect();
          handle.removeEventListener('pointerdown', down);
          handle.removeEventListener('pointermove', move);
          handle.removeEventListener('lostpointercapture', store);
          handle.removeEventListener('dblclick', reset);
          handle.removeEventListener('keydown', press);
        };
      }),
      dispose => Effect.sync(dispose)
    ).pipe(Effect.andThen(Effect.never))
);
export const splitter = (h: H, part: Part) =>
  h.div
    .class('rw-splitter')
    .attrs({
      role: 'separator',
      tabindex: '0',
      'aria-label': 'Resize ' + part,
      'aria-orientation': part === 'selection' ? 'horizontal' : 'vertical',
      title: 'Drag to resize · Double-click to reset',
    })
    .onMount(ResizePane({ part }));
