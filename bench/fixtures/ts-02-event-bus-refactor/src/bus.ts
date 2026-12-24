import { matches } from './router.ts';
export type Event = { topic: string; payload: unknown };
export type Handler = (event: Event) => void;
export class EventBus {
  private subscriptions = new Map<string, Set<Handler>>();
  subscribe(topic: string, handler: Handler): void {
    let list = this.subscriptions.get(topic);
    if (!list) {
      list = new Set();
      this.subscriptions.set(topic, list);
    }
    list.add(handler);
  }

  unsubscribe(topic: string, handler: Handler) {
    this.subscriptions.get(topic)?.delete(handler);
  }

  publish(event: Event) {
    for (const [topic, handlers] of this.subscriptions) {
      if (matches(topic, event.topic))
        for (const handler of handlers) handler(event);
    }
  }
}
