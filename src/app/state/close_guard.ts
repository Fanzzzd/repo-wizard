import { Effect, Stream } from 'effect';
import { Subscription } from 'effect/ui';
import { getCurrentWindow } from '@tauri-apps/api/window';
import type { AppMessage } from '../types';
import { settleWrites } from '../../services/tauriApi';

interface CloseDeps {
  /** Waits for an Accept or Undo in flight. False keeps the window open. */
  settle(): Promise<boolean>;
  destroy(): Promise<void>;
}
/**
 * Handles a close request from the title bar. Without it the webview is
 * destroyed at once, in the middle of an Accept or Undo. The engine journals
 * both and would roll an interrupted one back on the next start, so nothing
 * is lost, but the window waits for the write to finish instead. A running
 * trial does not hold the window: the engine stops it when its window is
 * destroyed, and it never touched the folder. A second request while the
 * first is still settling joins it.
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
