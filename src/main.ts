import { Effect, Layer } from 'effect';
import { BrowserHost } from 'effect/ui/html';
import { App } from './app/App';

const root = document.getElementById('root')!;
const main = BrowserHost.mount(App, {}, root);
async function start() {
  if (
    import.meta.env.DEV &&
    new URLSearchParams(location.search).has('devtools')
  ) {
    const { DevTools } = await import('@effect/ui-devtools');
    return Effect.runFork(
      Layer.launch(
        main.pipe(Layer.provide(DevTools.layer({ position: 'BottomLeft' })))
      )
    );
  }
  return Effect.runFork(Layer.launch(main));
}
void start();
