import type { EventBus, Handler } from './bus.ts';
export function watch(
  bus: EventBus,
  topic: string,
  handler: Handler
): () => void {
  bus.subscribe(topic, handler);
  return () => bus.unsubscribe(topic, handler);
}
