import type { EventBus } from './bus.ts';
export function attachAudit(bus: EventBus, log: string[]) {
  bus.subscribe('system', event => log.push(event.topic));
}
