import { Effect, Stream } from 'effect';
import { Subscription } from 'effect/ui';
import { getCurrentWindow } from '@tauri-apps/api/window';
import type { AppMessage } from '../types';
import { settleWrites } from './review';

interface CloseDeps {
  /** Waits for file writes in flight. False when the folder was not put back. */
  settle(): Promise<boolean>;
  destroy(): Promise<void>;
}
/**
 * Handles a close request from the title bar. Without it the webview is
 * destroyed at once, and a trial check that had written the change into the
 * folder would never put the files back. The window is destroyed only after
 * every write has settled. If a trial could not restore the folder, the window
 * stays open so the result card can say so. A second request while the first
 * is still settling joins it.
 */
export function closeGuard({ settle, destroy }: CloseDeps) {
  let closing: Promise<void> | null = null;
  return (event: { preventDefault(): void }) => {
    // Tauri destroys the window after this handler unless it is prevented.
    event.preventDefault();
    return (closing ??= (async () => {
      let safe = true;
      try {
        safe = await settle();
      } catch {
        // A failed wait must not trap the window open.
      }
      if (safe) await destroy();
    })().finally(() => {
      closing = null;
    }));
  };
}

export const closeRequests = Subscription.make(
  'close-requests',
  Stream.callback<AppMessage>(
    Effect.fnUntraced(function* () {
      const current = getCurrentWindow();
      const unlisten = yield* Effect.tryPromise(() =>
        current.onCloseRequested(
          closeGuard({ settle: settleWrites, destroy: () => current.destroy() })
        )
      ).pipe(Effect.orElseSucceed(() => () => {}));
      yield* Effect.addFinalizer(() => Effect.sync(unlisten));
    })
  )
);
