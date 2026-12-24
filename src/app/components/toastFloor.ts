import { Effect } from 'effect';
import { Mount } from 'effect/ui';

/**
 * Notifications float above whatever is pinned to the bottom of the center
 * pane. The prompt dock grows with its toolbar and rises with the terminal
 * panel, and the review footer stacks on narrow screens, so no fixed offset
 * clears them. Each publishes its measurement as a custom property of the
 * document, and the stylesheet places the notifications from those.
 */
const publish = (name: string, watch: Element[], read: () => number) =>
  Effect.gen(function* () {
    if (typeof ResizeObserver === 'undefined') return;
    const root = document.documentElement;
    const write = () =>
      root.style.setProperty(name, Math.max(0, Math.ceil(read())) + 'px');
    const observer = new ResizeObserver(write);
    for (const node of watch) observer.observe(node);
    window.addEventListener('resize', write);
    write();
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        observer.disconnect();
        window.removeEventListener('resize', write);
        root.style.removeProperty(name);
      })
    );
  });

/**
 * The distance from the bottom of the window to the top of the prompt dock.
 * The pane above the dock ends where the dock begins, so its size changes
 * whenever the dock moves.
 */
export const publishDockTop = (dock: HTMLElement) =>
  publish(
    '--rw-dock-top',
    [dock, dock.previousElementSibling].filter(
      (node): node is Element => !!node
    ),
    () => window.innerHeight - dock.getBoundingClientRect().top
  );

/** The height of the review footer, which sits directly above the dock. */
export const ReviewFoot = Mount.make('ReviewFoot', {}, (foot: HTMLElement) =>
  publish(
    '--rw-review-foot',
    [foot],
    () => foot.getBoundingClientRect().height
  ).pipe(Effect.andThen(Effect.never))
);
